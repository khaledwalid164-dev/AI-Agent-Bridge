use crate::http::{build_agent, get_json, join_endpoint, validate_base_url};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use p256::ecdsa::signature::Verifier as _;
use p256::ecdsa::{Signature, VerifyingKey};
use serde::Serialize;
use serde_json::Value;
use std::time::Instant;

#[derive(Debug, Serialize)]
pub struct EndpointCheck {
    pub path: String,
    pub ok: bool,
    pub detail: String,
}

#[derive(Debug, Serialize)]
pub struct VerifyA2aReport {
    pub ok: bool,
    pub base_url: String,
    pub endpoints: Vec<EndpointCheck>,
    pub signatures_verified: usize,
    pub verified_kids: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct StatusReport {
    pub ok: bool,
    pub base_url: String,
    pub latency_ms: u128,
    pub health: Option<Value>,
    pub version: Option<Value>,
    pub errors: Vec<String>,
}

use url::Url;

fn normalize_origin_host(host: &str) -> String {
    host.trim()
        .to_ascii_lowercase()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_string()
}

fn is_loopback_origin_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "::1")
}

/// Validate OAuth authorization-server `issuer` against target origin and HTTPS/loopback policy.
pub fn validate_oauth_issuer(issuer: &str, base: &Url) -> Result<(), String> {
    let trimmed = issuer.trim();
    if trimmed.is_empty() {
        return Err("issuer must not be empty".to_string());
    }
    let issuer_url = Url::parse(trimmed).map_err(|e| format!("invalid issuer URL: {e}"))?;
    if !issuer_url.username().is_empty() || issuer_url.password().is_some() {
        return Err("issuer must not contain embedded credentials".to_string());
    }

    let base_host = base
        .host_str()
        .map(normalize_origin_host)
        .ok_or_else(|| "target base URL is missing a host".to_string())?;
    let issuer_host = issuer_url
        .host_str()
        .map(normalize_origin_host)
        .ok_or_else(|| "issuer URL is missing a host".to_string())?;

    let scheme_ok = issuer_url.scheme() == "https"
        || (issuer_url.scheme() == "http"
            && base.scheme() == "http"
            && is_loopback_origin_host(&issuer_host)
            && is_loopback_origin_host(&base_host));
    if !scheme_ok {
        return Err(format!(
            "issuer scheme '{}' rejected (must be https:// or matching loopback http://)",
            issuer_url.scheme()
        ));
    }
    if issuer_url.scheme() != base.scheme()
        || issuer_host != base_host
        || issuer_url.port_or_known_default() != base.port_or_known_default()
    {
        return Err(format!(
            "issuer origin does not match target origin (got '{}')",
            trimmed
        ));
    }
    Ok(())
}

/// Canonicalize a JSON value according to RFC 8785 (JCS) key ordering and number rules.
pub fn canonical_jcs(value: &Value) -> Result<String, String> {
    match value {
        Value::Null | Value::Bool(_) | Value::String(_) => {
            serde_json::to_string(value).map_err(|e| format!("JCS serialize failed: {e}"))
        }
        Value::Number(num) => {
            if let Some(i) = num.as_i64() {
                return Ok(i.to_string());
            }
            if let Some(u) = num.as_u64() {
                return Ok(u.to_string());
            }
            let f = num
                .as_f64()
                .ok_or_else(|| "JCS number out of IEEE 754 range".to_string())?;
            if !f.is_finite() {
                return Err("JCS requires finite numbers".to_string());
            }
            if f == 0.0 {
                // Normalize both +0.0 and -0.0 to "0" per RFC 8785 §3.2.2.3.
                return Ok("0".to_string());
            }
            if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
                return Ok((f as i64).to_string());
            }
            serde_json::to_string(&f).map_err(|e| format!("JCS number serialize failed: {e}"))
        }
        Value::Array(items) => {
            let mut parts = Vec::with_capacity(items.len());
            for item in items {
                parts.push(canonical_jcs(item)?);
            }
            Ok(format!("[{}]", parts.join(",")))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            let mut parts = Vec::with_capacity(keys.len());
            for key in keys {
                let encoded_key = serde_json::to_string(key)
                    .map_err(|e| format!("JCS key serialize failed: {e}"))?;
                let encoded_val = canonical_jcs(&map[key])?;
                parts.push(format!("{encoded_key}:{encoded_val}"));
            }
            Ok(format!("{{{}}}", parts.join(",")))
        }
    }
}

/// Verify ES256 JWS `signatures` on an A2A Agent Card against a JWKS document.
/// Fails closed whenever `jwks.keys` is non-empty and `signatures` is missing.
pub fn verify_agent_card_signatures(card: &Value, jwks: &Value) -> Result<Vec<String>, String> {
    verify_agent_card_signatures_with_policy(card, jwks, false)
}

/// Verify ES256 JWS `signatures` on an A2A Agent Card with explicit signature-presence policy.
/// Fails closed if `require_signature` is true OR `jwks.keys` is non-empty and `signatures` is omitted.
pub fn verify_agent_card_signatures_with_policy(
    card: &Value,
    jwks: &Value,
    require_signature: bool,
) -> Result<Vec<String>, String> {
    let card_obj = card
        .as_object()
        .ok_or_else(|| "Agent Card must be a JSON object".to_string())?;
    let jwk_keys_opt = jwks.get("keys").and_then(Value::as_array);
    let has_active_jwks = jwk_keys_opt.is_some_and(|keys| !keys.is_empty());

    let sigs_val = match card_obj.get("signatures") {
        Some(v) => v,
        None if require_signature => {
            return Err("Agent Card missing required 'signatures' (fail closed)".to_string());
        }
        None if has_active_jwks => {
            return Err(
                "Agent Card missing 'signatures' while JWKS has active keys (fail closed)"
                    .to_string(),
            );
        }
        None => return Ok(Vec::new()),
    };
    let sigs = sigs_val
        .as_array()
        .ok_or_else(|| "Agent Card 'signatures' must be an array".to_string())?;
    if sigs.is_empty() {
        return Err("Agent Card 'signatures' array is empty (fail closed)".to_string());
    }

    let jwk_keys = jwk_keys_opt.ok_or_else(|| "JWKS missing 'keys' array".to_string())?;

    let mut unsigned = card_obj.clone();
    unsigned.remove("signatures");
    let canonical = canonical_jcs(&Value::Object(unsigned))?;
    let canonical_payload_b64 = URL_SAFE_NO_PAD.encode(canonical.as_bytes());

    let mut verified_kids = Vec::with_capacity(sigs.len());

    for (idx, sig_entry) in sigs.iter().enumerate() {
        let (protected_b64, payload_b64, signature_b64) = parse_signature_entry(sig_entry, idx)?;
        if let Some(explicit_payload) = payload_b64
            && explicit_payload != canonical_payload_b64
        {
            return Err(format!(
                "signature[{idx}] embedded payload does not match canonical Agent Card payload"
            ));
        }

        let protected_bytes = URL_SAFE_NO_PAD
            .decode(protected_b64.as_bytes())
            .map_err(|e| format!("signature[{idx}] invalid base64url protected header: {e}"))?;
        let protected_json: Value = serde_json::from_slice(&protected_bytes)
            .map_err(|e| format!("signature[{idx}] protected header is not valid JSON: {e}"))?;
        if !protected_json.is_object() {
            return Err(format!(
                "signature[{idx}] protected header must be a JSON object"
            ));
        }

        // RFC 7515 §4.1.11: reject any non-empty or malformed critical header parameter.
        if let Some(crit) = protected_json.get("crit") {
            match crit {
                Value::Array(arr) if arr.is_empty() => {}
                _ => {
                    return Err(format!(
                        "signature[{idx}] unsupported JWS critical header parameter 'crit'"
                    ));
                }
            }
        }
        // RFC 7797: reject detached unencoded payload ("b64": false) or non-boolean values.
        if let Some(b64) = protected_json.get("b64") {
            match b64 {
                Value::Bool(true) => {}
                Value::Bool(false) => {
                    return Err(format!(
                        "signature[{idx}] unencoded payload ('b64': false) is rejected"
                    ));
                }
                _ => {
                    return Err(format!(
                        "signature[{idx}] JWS header 'b64' must be a boolean"
                    ));
                }
            }
        }

        let alg = protected_json
            .get("alg")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("signature[{idx}] protected header missing 'alg'"))?;
        if alg != "ES256" {
            return Err(format!(
                "signature[{idx}] unsupported JWS alg '{alg}' (expected ES256)"
            ));
        }
        let kid = protected_json
            .get("kid")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("signature[{idx}] protected header missing 'kid'"))?;

        let jwk = find_p256_jwk(jwk_keys, kid)?;
        let verifying_key = verifying_key_from_jwk(jwk)?;

        let sig_bytes = URL_SAFE_NO_PAD
            .decode(signature_b64.as_bytes())
            .map_err(|e| format!("signature[{idx}] invalid base64url signature: {e}"))?;
        let signature = Signature::from_slice(&sig_bytes)
            .map_err(|e| format!("signature[{idx}] malformed ES256 signature bytes: {e}"))?;

        let signing_input = format!("{protected_b64}.{canonical_payload_b64}");
        verifying_key
            .verify(signing_input.as_bytes(), &signature)
            .map_err(|e| {
                format!("signature[{idx}] ES256 verification failed for kid '{kid}': {e}")
            })?;

        verified_kids.push(kid.to_string());
    }

    Ok(verified_kids)
}

fn parse_signature_entry(
    entry: &Value,
    idx: usize,
) -> Result<(String, Option<String>, String), String> {
    if let Some(compact) = entry.as_str() {
        let parts: Vec<&str> = compact.split('.').collect();
        if parts.len() != 3 {
            return Err(format!(
                "signature[{idx}] compact JWS must have 3 dot-separated parts"
            ));
        }
        let payload = if parts[1].is_empty() {
            None
        } else {
            Some(parts[1].to_string())
        };
        return Ok((parts[0].to_string(), payload, parts[2].to_string()));
    }
    let obj = entry
        .as_object()
        .ok_or_else(|| format!("signature[{idx}] must be an object or compact JWS string"))?;
    let protected = obj
        .get("protected")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("signature[{idx}] missing 'protected' field"))?;
    let signature = obj
        .get("signature")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("signature[{idx}] missing 'signature' field"))?;
    let payload = obj
        .get("payload")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    Ok((protected.to_string(), payload, signature.to_string()))
}

fn find_p256_jwk<'a>(keys: &'a [Value], kid: &str) -> Result<&'a Value, String> {
    for key in keys {
        if key.get("kid").and_then(Value::as_str) != Some(kid) {
            continue;
        }
        if key.get("kty").and_then(Value::as_str) != Some("EC")
            || key.get("crv").and_then(Value::as_str) != Some("P-256")
        {
            return Err(format!("JWK for kid '{kid}' is not EC P-256"));
        }
        if let Some(alg) = key.get("alg").and_then(Value::as_str)
            && alg != "ES256"
        {
            return Err(format!("JWK for kid '{kid}' has incompatible alg '{alg}'"));
        }
        if let Some(use_val) = key.get("use")
            && use_val.as_str() != Some("sig")
        {
            return Err(format!(
                "JWK for kid '{kid}' has incompatible 'use' (expected 'sig')"
            ));
        }
        if let Some(key_ops) = key.get("key_ops") {
            let allows_verify = key_ops
                .as_array()
                .is_some_and(|ops| ops.iter().any(|op| op.as_str() == Some("verify")));
            if !allows_verify {
                return Err(format!(
                    "JWK for kid '{kid}' 'key_ops' does not permit 'verify'"
                ));
            }
        }
        return Ok(key);
    }
    Err(format!(
        "no matching JWK found in jwks.json for kid '{kid}'"
    ))
}

fn verifying_key_from_jwk(jwk: &Value) -> Result<VerifyingKey, String> {
    let x_b64 = jwk
        .get("x")
        .and_then(Value::as_str)
        .ok_or_else(|| "JWK missing 'x' coordinate".to_string())?;
    let y_b64 = jwk
        .get("y")
        .and_then(Value::as_str)
        .ok_or_else(|| "JWK missing 'y' coordinate".to_string())?;

    let x_bytes = URL_SAFE_NO_PAD
        .decode(x_b64.as_bytes())
        .map_err(|e| format!("JWK invalid base64url 'x': {e}"))?;
    let y_bytes = URL_SAFE_NO_PAD
        .decode(y_b64.as_bytes())
        .map_err(|e| format!("JWK invalid base64url 'y': {e}"))?;

    let x_arr: [u8; 32] = x_bytes
        .try_into()
        .map_err(|_| "JWK 'x' coordinate must be 32 bytes for P-256".to_string())?;
    let y_arr: [u8; 32] = y_bytes
        .try_into()
        .map_err(|_| "JWK 'y' coordinate must be 32 bytes for P-256".to_string())?;

    let mut sec1 = [0u8; 65];
    sec1[0] = 0x04;
    sec1[1..33].copy_from_slice(&x_arr);
    sec1[33..65].copy_from_slice(&y_arr);
    VerifyingKey::from_sec1_bytes(&sec1)
        .map_err(|e| format!("invalid P-256 public key point in JWK: {e}"))
}

fn validate_agent_card_fields(card: &Value) -> Vec<String> {
    let mut issues = Vec::new();
    for field in ["name", "version"] {
        if card
            .get(field)
            .and_then(Value::as_str)
            .is_none_or(|s| s.trim().is_empty())
        {
            issues.push(format!("missing or empty '{field}'"));
        }
    }
    if card
        .get("supportedInterfaces")
        .and_then(Value::as_array)
        .is_none_or(Vec::is_empty)
    {
        issues.push("missing or empty 'supportedInterfaces'".to_string());
    }
    issues
}

fn mark_endpoint_failed(endpoints: &mut [EndpointCheck], path: &str, msg: &str) {
    if let Some(ep) = endpoints.iter_mut().find(|e| e.path == path) {
        ep.ok = false;
        if ep.detail == "HTTP 200 valid JSON" {
            ep.detail = msg.to_string();
        } else {
            ep.detail.push_str("; ");
            ep.detail.push_str(msg);
        }
    }
}

/// Probe `/health` and `/version` on the target AI-Agent-Bridge base URL.
pub fn probe_status(raw_base_url: &str) -> Result<StatusReport, String> {
    let base = validate_base_url(raw_base_url)?;
    let agent = build_agent(0);
    let started = Instant::now();
    let mut errors = Vec::new();

    let health_url = join_endpoint(&base, "/health")?;
    let version_url = join_endpoint(&base, "/version")?;

    let health = match get_json(&agent, health_url.as_str()) {
        Ok(val) => {
            if val.get("ok").and_then(Value::as_bool) != Some(true) {
                errors.push("/health returned ok != true".to_string());
            }
            Some(val)
        }
        Err(e) => {
            errors.push(format!("/health failed: {e}"));
            None
        }
    };

    let version = match get_json(&agent, version_url.as_str()) {
        Ok(val) => {
            if val.get("ok").and_then(Value::as_bool) != Some(true) {
                errors.push("/version returned ok != true".to_string());
            }
            Some(val)
        }
        Err(e) => {
            errors.push(format!("/version failed: {e}"));
            None
        }
    };

    Ok(StatusReport {
        ok: errors.is_empty(),
        base_url: base.as_str().trim_end_matches('/').to_string(),
        latency_ms: started.elapsed().as_millis(),
        health,
        version,
        errors,
    })
}

/// Fetch and verify all A2A, OAuth discovery, JWKS, and health endpoints.
pub fn verify_a2a(raw_base_url: &str) -> Result<VerifyA2aReport, String> {
    verify_a2a_with_options(raw_base_url, false)
}

/// Fetch and verify all A2A, OAuth discovery, JWKS, and health endpoints with optional required signature enforcement.
pub fn verify_a2a_with_options(
    raw_base_url: &str,
    require_signature: bool,
) -> Result<VerifyA2aReport, String> {
    let base = validate_base_url(raw_base_url)?;
    let agent = build_agent(0);

    let paths = [
        "/.well-known/agent-card.json",
        "/.well-known/agent.json",
        "/.well-known/oauth-authorization-server",
        "/.well-known/oauth-protected-resource",
        "/.well-known/jwks.json",
        "/health",
    ];

    let mut endpoints = Vec::with_capacity(paths.len());
    let mut errors = Vec::new();
    let mut fetched: Vec<(&str, Option<Value>)> = Vec::with_capacity(paths.len());

    for path in paths {
        let target = join_endpoint(&base, path)?;
        match get_json(&agent, target.as_str()) {
            Ok(val) => {
                endpoints.push(EndpointCheck {
                    path: path.to_string(),
                    ok: true,
                    detail: "HTTP 200 valid JSON".to_string(),
                });
                fetched.push((path, Some(val)));
            }
            Err(err) => {
                endpoints.push(EndpointCheck {
                    path: path.to_string(),
                    ok: false,
                    detail: err.clone(),
                });
                errors.push(format!("{path}: {err}"));
                fetched.push((path, None));
            }
        }
    }

    let get_val = |needle: &str| -> Option<&Value> {
        fetched
            .iter()
            .find(|(p, _)| *p == needle)
            .and_then(|(_, v)| v.as_ref())
    };

    if let Some(oauth_as) = get_val("/.well-known/oauth-authorization-server") {
        for req in ["issuer", "authorization_endpoint", "token_endpoint"] {
            if oauth_as.get(req).and_then(Value::as_str).is_none() {
                let msg = format!("missing '{req}'");
                errors.push(format!("/.well-known/oauth-authorization-server {msg}"));
                mark_endpoint_failed(
                    &mut endpoints,
                    "/.well-known/oauth-authorization-server",
                    &msg,
                );
            }
        }
        if let Some(issuer) = oauth_as.get("issuer").and_then(Value::as_str)
            && let Err(e) = validate_oauth_issuer(issuer, &base)
        {
            errors.push(format!("/.well-known/oauth-authorization-server: {e}"));
            mark_endpoint_failed(
                &mut endpoints,
                "/.well-known/oauth-authorization-server",
                &e,
            );
        }
    }

    if let Some(oauth_pr) = get_val("/.well-known/oauth-protected-resource") {
        if oauth_pr.get("resource").and_then(Value::as_str).is_none() {
            let msg = "missing 'resource'";
            errors.push(format!("/.well-known/oauth-protected-resource {msg}"));
            mark_endpoint_failed(&mut endpoints, "/.well-known/oauth-protected-resource", msg);
        }
        if oauth_pr
            .get("authorization_servers")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
        {
            let msg = "missing 'authorization_servers'";
            errors.push(format!("/.well-known/oauth-protected-resource {msg}"));
            mark_endpoint_failed(&mut endpoints, "/.well-known/oauth-protected-resource", msg);
        }
    }

    if let Some(health) = get_val("/health")
        && health.get("ok").and_then(Value::as_bool) != Some(true)
    {
        let msg = "returned ok != true";
        errors.push(format!("/health {msg}"));
        mark_endpoint_failed(&mut endpoints, "/health", msg);
    }

    let mut verified_kids = Vec::new();
    let jwks = get_val("/.well-known/jwks.json");
    if let Some(jwks_doc) = jwks
        && jwks_doc
            .get("keys")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
    {
        let msg = "has empty or missing 'keys'";
        errors.push(format!("/.well-known/jwks.json {msg}"));
        mark_endpoint_failed(&mut endpoints, "/.well-known/jwks.json", msg);
    }

    for card_path in ["/.well-known/agent-card.json", "/.well-known/agent.json"] {
        if let Some(card) = get_val(card_path) {
            for issue in validate_agent_card_fields(card) {
                errors.push(format!("{card_path}: {issue}"));
                mark_endpoint_failed(&mut endpoints, card_path, &issue);
            }

            match jwks {
                Some(jwks_doc) => {
                    match verify_agent_card_signatures_with_policy(
                        card,
                        jwks_doc,
                        require_signature,
                    ) {
                        Ok(kids) => {
                            for k in kids {
                                if !verified_kids.contains(&k) {
                                    verified_kids.push(k);
                                }
                            }
                        }
                        Err(e) => {
                            errors.push(format!("{card_path}: {e}"));
                            mark_endpoint_failed(&mut endpoints, card_path, &e);
                        }
                    }
                }
                None if card.get("signatures").is_some() || require_signature => {
                    let msg =
                        "cannot verify signatures because /.well-known/jwks.json is unavailable";
                    errors.push(format!("{card_path}: {msg}"));
                    mark_endpoint_failed(&mut endpoints, card_path, msg);
                }
                None => {}
            }
        }
    }

    Ok(VerifyA2aReport {
        ok: errors.is_empty(),
        base_url: base.as_str().trim_end_matches('/').to_string(),
        endpoints,
        signatures_verified: verified_kids.len(),
        verified_kids,
        errors,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::SigningKey;
    use p256::ecdsa::signature::Signer as _;
    use serde_json::json;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn sign_test_card_with_header(
        card: &Value,
        kid: &str,
        seed_byte: u8,
        header: Value,
    ) -> (Value, Value) {
        let secret_bytes = [seed_byte; 32];
        let signing_key = SigningKey::from_bytes(&secret_bytes.into()).expect("valid test scalar");
        let verify_key = signing_key.verifying_key();
        let point = verify_key.to_sec1_point(false);
        let x_b64 = URL_SAFE_NO_PAD.encode(point.x().expect("x"));
        let y_b64 = URL_SAFE_NO_PAD.encode(point.y().expect("y"));

        let jwks = json!({
            "keys": [{
                "kty": "EC",
                "crv": "P-256",
                "x": x_b64,
                "y": y_b64,
                "kid": kid,
                "use": "sig",
                "alg": "ES256"
            }]
        });

        let protected_b64 = URL_SAFE_NO_PAD.encode(
            serde_json::to_string(&header)
                .expect("header json")
                .as_bytes(),
        );
        let canonical = canonical_jcs(card).expect("canonical jcs");
        let payload_b64 = URL_SAFE_NO_PAD.encode(canonical.as_bytes());
        let signing_input = format!("{protected_b64}.{payload_b64}");
        let sig: Signature = signing_key.sign(signing_input.as_bytes());
        let sig_b64 = URL_SAFE_NO_PAD.encode(sig.to_bytes());

        let mut signed_card = card.clone();
        signed_card.as_object_mut().expect("obj").insert(
            "signatures".to_string(),
            json!([{ "protected": protected_b64, "signature": sig_b64 }]),
        );
        (signed_card, jwks)
    }

    fn sign_test_card(card: &Value, kid: &str, seed_byte: u8) -> (Value, Value) {
        sign_test_card_with_header(
            card,
            kid,
            seed_byte,
            json!({ "alg": "ES256", "kid": kid, "typ": "JOSE" }),
        )
    }

    #[test]
    fn verifies_valid_es256_jws_signature() {
        let card = json!({
            "name": "AI-Agent-Bridge",
            "version": "3.20.0",
            "supportedInterfaces": [{ "url": "https://example.com/a2a" }],
            "capabilities": { "streaming": false, "extensions": [] }
        });
        let (signed, jwks) = sign_test_card(&card, "bridge-test-kid", 7);
        let kids = verify_agent_card_signatures(&signed, &jwks).expect("valid signature");
        assert_eq!(kids, vec!["bridge-test-kid".to_string()]);
    }

    #[test]
    fn rejects_signature_stripping_downgrade_and_policy_requirements() {
        let unsigned_card = json!({
            "name": "AI-Agent-Bridge",
            "version": "3.20.0",
            "supportedInterfaces": [{ "url": "https://example.com/a2a" }]
        });
        let (_, jwks) = sign_test_card(&unsigned_card, "bridge-test-kid", 9);

        let err_active_jwks = verify_agent_card_signatures(&unsigned_card, &jwks).unwrap_err();
        assert!(err_active_jwks.contains("active keys"));

        let empty_jwks = json!({ "keys": [] });
        let err_required =
            verify_agent_card_signatures_with_policy(&unsigned_card, &empty_jwks, true)
                .unwrap_err();
        assert!(err_required.contains("required"));

        assert!(
            verify_agent_card_signatures_with_policy(&unsigned_card, &empty_jwks, false)
                .expect("unsigned allowed when jwks empty and not required")
                .is_empty()
        );
    }

    #[test]
    fn rejects_crit_b64_false_and_bad_jwk_use_or_key_ops() {
        let card = json!({
            "name": "AI-Agent-Bridge",
            "version": "3.20.0",
            "supportedInterfaces": [{ "url": "https://example.com/a2a" }]
        });

        let (crit_card, jwks) = sign_test_card_with_header(
            &card,
            "kid-crit",
            15,
            json!({ "alg": "ES256", "kid": "kid-crit", "crit": ["exp"] }),
        );
        let err_crit = verify_agent_card_signatures(&crit_card, &jwks).unwrap_err();
        assert!(err_crit.contains("crit"));

        let (b64_card, jwks) = sign_test_card_with_header(
            &card,
            "kid-b64",
            17,
            json!({ "alg": "ES256", "kid": "kid-b64", "b64": false }),
        );
        let err_b64 = verify_agent_card_signatures(&b64_card, &jwks).unwrap_err();
        assert!(err_b64.contains("b64"));

        let (b64_str_card, jwks) = sign_test_card_with_header(
            &card,
            "kid-b64-str",
            18,
            json!({ "alg": "ES256", "kid": "kid-b64-str", "b64": "true" }),
        );
        let err_b64_str = verify_agent_card_signatures(&b64_str_card, &jwks).unwrap_err();
        assert!(err_b64_str.contains("boolean"));

        let (signed, mut bad_use_jwks) = sign_test_card(&card, "kid-use", 19);
        bad_use_jwks["keys"][0]["use"] = json!("enc");
        let err_use = verify_agent_card_signatures(&signed, &bad_use_jwks).unwrap_err();
        assert!(err_use.contains("use"));

        let (signed, mut bad_ops_jwks) = sign_test_card(&card, "kid-ops", 21);
        bad_ops_jwks["keys"][0]["key_ops"] = json!(["sign"]);
        let err_ops = verify_agent_card_signatures(&signed, &bad_ops_jwks).unwrap_err();
        assert!(err_ops.contains("key_ops"));

        let (signed, mut good_ops_jwks) = sign_test_card(&card, "kid-good-ops", 23);
        good_ops_jwks["keys"][0]["key_ops"] = json!(["verify"]);
        assert_eq!(
            verify_agent_card_signatures(&signed, &good_ops_jwks).expect("verify op allowed"),
            vec!["kid-good-ops".to_string()]
        );
    }

    #[test]
    fn rejects_tampered_payload_and_wrong_kid() {
        let card = json!({ "name": "AI-Agent-Bridge", "version": "3.20.0" });
        let (mut signed, jwks) = sign_test_card(&card, "bridge-test-kid", 11);
        signed["version"] = json!("9.9.9");
        let err = verify_agent_card_signatures(&signed, &jwks).unwrap_err();
        assert!(err.contains("ES256 verification failed"));

        let (signed, mut jwks) = sign_test_card(&card, "kid-a", 13);
        jwks["keys"][0]["kid"] = json!("kid-b");
        let err = verify_agent_card_signatures(&signed, &jwks).unwrap_err();
        assert!(err.contains("no matching JWK found"));
    }

    #[test]
    fn canonical_jcs_sorts_keys_and_normalizes_numbers() {
        let v = json!({ "z": 1, "a": { "d": true, "b": [2, 1] } });
        let out = canonical_jcs(&v).expect("jcs");
        assert_eq!(out, r#"{"a":{"b":[2,1],"d":true},"z":1}"#);

        let nums = json!({ "neg_zero": -0.0, "int_float": 1.0, "frac": 1.5 });
        let n_out = canonical_jcs(&nums).expect("jcs numbers");
        assert_eq!(n_out, r#"{"frac":1.5,"int_float":1,"neg_zero":0}"#);
    }

    #[test]
    fn verify_a2a_marks_endpoint_ok_false_on_missing_fields_or_stripped_signatures() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let unsigned_incomplete = json!({
            "name": "AI-Agent-Bridge",
            "version": "3.20.0"
        });
        let (_, jwks) = sign_test_card(&unsigned_incomplete, "live-kid", 29);

        let server = thread::spawn(move || {
            for _ in 0..6 {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).expect("read");
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("/");
                let body = match path {
                    "/.well-known/agent-card.json" | "/.well-known/agent.json" => {
                        serde_json::to_string(&unsigned_incomplete).expect("card")
                    }
                    "/.well-known/oauth-authorization-server" => json!({
                        "issuer": "https://example.com",
                        "authorization_endpoint": "https://example.com/auth",
                        "token_endpoint": "https://example.com/token"
                    })
                    .to_string(),
                    "/.well-known/oauth-protected-resource" => json!({
                        "resource": "https://example.com/mcp",
                        "authorization_servers": ["https://example.com"]
                    })
                    .to_string(),
                    "/.well-known/jwks.json" => serde_json::to_string(&jwks).expect("jwks"),
                    "/health" => json!({ "ok": true }).to_string(),
                    _ => json!({}).to_string(),
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let report = verify_a2a_with_options(&format!("http://{addr}"), true).expect("report");
        assert!(!report.ok);
        let card_ep = report
            .endpoints
            .iter()
            .find(|e| e.path == "/.well-known/agent-card.json")
            .expect("agent-card endpoint");
        assert!(!card_ep.ok);
        assert!(card_ep.detail.contains("supportedInterfaces"));
        assert!(card_ep.detail.contains("signatures"));
        let oauth_ep = report
            .endpoints
            .iter()
            .find(|e| e.path == "/.well-known/oauth-authorization-server")
            .expect("oauth-as endpoint");
        assert!(!oauth_ep.ok);

        server.join().expect("join");
    }

    #[test]
    fn validates_oauth_issuer_scheme_and_origin() {
        let https_base = Url::parse("https://bridge.example.com").expect("https base");
        assert!(validate_oauth_issuer("https://bridge.example.com", &https_base).is_ok());
        assert!(validate_oauth_issuer("https://bridge.example.com/", &https_base).is_ok());
        assert!(validate_oauth_issuer("https://bridge.example.com:443", &https_base).is_ok());
        assert!(validate_oauth_issuer("http://bridge.example.com", &https_base).is_err());
        assert!(validate_oauth_issuer("https://evil.example.com", &https_base).is_err());
        assert!(validate_oauth_issuer("https://bridge.example.com:8443", &https_base).is_err());
        let creds = ["user", ":", "pass", "@"].concat();
        assert!(
            validate_oauth_issuer(&format!("https://{creds}bridge.example.com"), &https_base)
                .is_err()
        );

        let local_base = Url::parse("http://127.0.0.1:8787").expect("local base");
        assert!(validate_oauth_issuer("http://127.0.0.1:8787", &local_base).is_ok());
        assert!(validate_oauth_issuer("http://127.0.0.1:9999", &local_base).is_err());
        assert!(validate_oauth_issuer("http://localhost:8787", &local_base).is_err());
        assert!(validate_oauth_issuer("https://127.0.0.1:8787", &local_base).is_err());

        let localhost_base = Url::parse("http://localhost:3000").expect("localhost base");
        assert!(validate_oauth_issuer("http://localhost:3000", &localhost_base).is_ok());

        let ipv6_base = Url::parse("http://[::1]:9000").expect("ipv6 base");
        assert!(validate_oauth_issuer("http://[::1]:9000", &ipv6_base).is_ok());
        assert!(validate_oauth_issuer("http://127.0.0.1:9000", &ipv6_base).is_err());

        let https_local = Url::parse("https://127.0.0.1:8443").expect("https local");
        assert!(validate_oauth_issuer("http://127.0.0.1:8443", &https_local).is_err());
        assert!(validate_oauth_issuer("https://127.0.0.1:8443", &https_local).is_ok());
    }
}
