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

/// Canonicalize a JSON value according to RFC 8785 (JCS) key ordering.
pub fn canonical_jcs(value: &Value) -> Result<String, String> {
    match value {
        Value::Null | Value::Bool(_) | Value::String(_) => {
            serde_json::to_string(value).map_err(|e| format!("JCS serialize failed: {e}"))
        }
        Value::Number(num) => {
            if let Some(f) = num.as_f64()
                && !f.is_finite()
            {
                return Err("JCS requires finite numbers".to_string());
            }
            serde_json::to_string(num).map_err(|e| format!("JCS number serialize failed: {e}"))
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
pub fn verify_agent_card_signatures(card: &Value, jwks: &Value) -> Result<Vec<String>, String> {
    let card_obj = card
        .as_object()
        .ok_or_else(|| "Agent Card must be a JSON object".to_string())?;
    let sigs_val = match card_obj.get("signatures") {
        Some(v) => v,
        None => return Ok(Vec::new()),
    };
    let sigs = sigs_val
        .as_array()
        .ok_or_else(|| "Agent Card 'signatures' must be an array".to_string())?;
    if sigs.is_empty() {
        return Err("Agent Card 'signatures' array is empty (fail closed)".to_string());
    }

    let jwk_keys = jwks
        .get("keys")
        .and_then(Value::as_array)
        .ok_or_else(|| "JWKS missing 'keys' array".to_string())?;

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
        return Ok(key);
    }
    Err(format!("no matching JWK found in jwks.json for kid '{kid}'"))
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
                errors.push(format!(
                    "/.well-known/oauth-authorization-server missing '{req}'"
                ));
            }
        }
    }

    if let Some(oauth_pr) = get_val("/.well-known/oauth-protected-resource") {
        if oauth_pr.get("resource").and_then(Value::as_str).is_none() {
            errors.push("/.well-known/oauth-protected-resource missing 'resource'".to_string());
        }
        if oauth_pr
            .get("authorization_servers")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
        {
            errors.push(
                "/.well-known/oauth-protected-resource missing 'authorization_servers'".to_string(),
            );
        }
    }

    if let Some(health) = get_val("/health")
        && health.get("ok").and_then(Value::as_bool) != Some(true)
    {
        errors.push("/health returned ok != true".to_string());
    }

    let mut verified_kids = Vec::new();
    let jwks = get_val("/.well-known/jwks.json");
    if let Some(jwks_doc) = jwks
        && jwks_doc
            .get("keys")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
    {
        errors.push("/.well-known/jwks.json has empty or missing 'keys'".to_string());
    }

    for card_path in ["/.well-known/agent-card.json", "/.well-known/agent.json"] {
        if let Some(card) = get_val(card_path)
            && card.get("signatures").is_some()
        {
            match jwks {
                Some(jwks_doc) => match verify_agent_card_signatures(card, jwks_doc) {
                    Ok(kids) => {
                        for k in kids {
                            if !verified_kids.contains(&k) {
                                verified_kids.push(k);
                            }
                        }
                    }
                    Err(e) => errors.push(format!("{card_path}: {e}")),
                },
                None => errors.push(format!(
                    "{card_path}: has signatures but /.well-known/jwks.json unavailable"
                )),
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

    fn sign_test_card(card: &Value, kid: &str, seed_byte: u8) -> (Value, Value) {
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
            serde_json::to_string(&json!({ "alg": "ES256", "kid": kid, "typ": "JOSE" }))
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

    #[test]
    fn verifies_valid_es256_jws_signature() {
        let card = json!({
            "name": "AI-Agent-Bridge",
            "version": "1.0.0",
            "capabilities": { "streaming": false, "extensions": [] }
        });
        let (signed, jwks) = sign_test_card(&card, "bridge-test-kid", 7);
        let kids = verify_agent_card_signatures(&signed, &jwks).expect("valid signature");
        assert_eq!(kids, vec!["bridge-test-kid".to_string()]);
    }

    #[test]
    fn rejects_tampered_payload() {
        let card = json!({ "name": "AI-Agent-Bridge", "version": "1.0.0" });
        let (mut signed, jwks) = sign_test_card(&card, "bridge-test-kid", 11);
        signed["version"] = json!("9.9.9");
        let err = verify_agent_card_signatures(&signed, &jwks).unwrap_err();
        assert!(err.contains("ES256 verification failed"));
    }

    #[test]
    fn rejects_wrong_kid() {
        let card = json!({ "name": "AI-Agent-Bridge", "version": "1.0.0" });
        let (signed, mut jwks) = sign_test_card(&card, "kid-a", 13);
        jwks["keys"][0]["kid"] = json!("kid-b");
        let err = verify_agent_card_signatures(&signed, &jwks).unwrap_err();
        assert!(err.contains("no matching JWK found"));
    }

    #[test]
    fn canonical_jcs_sorts_keys_recursively() {
        let v = json!({ "z": 1, "a": { "d": true, "b": [2, 1] } });
        let out = canonical_jcs(&v).expect("jcs");
        assert_eq!(out, r#"{"a":{"b":[2,1],"d":true},"z":1}"#);
    }
}
