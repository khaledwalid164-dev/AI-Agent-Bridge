use regex::{Captures, Regex, RegexSet};
use serde::Serialize;
use serde_json::Value;
use std::borrow::Cow;
use std::sync::LazyLock;

const MAX_JSON_DEPTH: usize = 64;

#[derive(Debug, Serialize)]
pub struct GuardReport {
    pub ok: bool,
    pub false_success: bool,
    pub reasons: Vec<String>,
    pub redaction_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redacted_text: Option<String>,
}

enum RedactAction {
    Replace(&'static str),
    AuthHeader,
    AuthJson,
    KvSecret,
}

/// Single source of truth for linear-time O(n) redaction patterns and actions.
const REDACT_RULES: &[(&str, RedactAction)] = &[
    (
        r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)",
        RedactAction::Replace("[PRIVATE_KEY_REDACTED]"),
    ),
    (
        r"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._\-+/=]{8,}",
        RedactAction::Replace("$1 [REDACTED]"),
    ),
    (
        r"(?i)\b(Authorization\s*:\s*)([^\r\n]+)",
        RedactAction::AuthHeader,
    ),
    (
        r#"(?i)(["']authorization["']\s*:\s*["'])([^"'\r\n]+)(["'])"#,
        RedactAction::AuthJson,
    ),
    (
        r"(?i)\b(Cookie|Set-Cookie)\s*:\s*[^\r\n]+",
        RedactAction::Replace("$1: [REDACTED]"),
    ),
    (
        r"\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\b",
        RedactAction::Replace("[JWT_REDACTED]"),
    ),
    (
        r"\b(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AIPA|ANPA|ANVA|AROA|ASCA)[0-9A-Z]{16}\b",
        RedactAction::Replace("[AWS_KEY_REDACTED]"),
    ),
    (
        r"\bAIza[A-Za-z0-9_-]{20,}",
        RedactAction::Replace("[API_KEY_REDACTED]"),
    ),
    (
        r"\b(?:sk-(?:ant-|proj-|helicone-)?[A-Za-z0-9_-]{16,}|sk_(?:live|test|proj)_[A-Za-z0-9_-]{16,})",
        RedactAction::Replace("[API_KEY_REDACTED]"),
    ),
    (
        r"\b(?:gsk_|hf_|nvapi-|xai-|pplx-|csk-|tgp_v1_|cpat_)[A-Za-z0-9_-]{16,}",
        RedactAction::Replace("[API_KEY_REDACTED]"),
    ),
    (
        r"\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_-]{16,}|(?:xapp|xoxe(?:\.xox[baprs])?|xox[baprs])-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|ntn_[A-Za-z0-9_-]{16,}|(?:cfut|cfat)_[A-Za-z0-9_-]{16,}|lin_api_[A-Za-z0-9_-]{16,}|re_[A-Za-z0-9_-]{16,}|sbp_[A-Za-z0-9_-]{16,}|sq0(?:atp|csp)-[A-Za-z0-9_-]{16,}|(?:shpat|shppa)_[A-Za-z0-9_-]{16,})",
        RedactAction::Replace("[TOKEN_REDACTED]"),
    ),
    (
        r#"(?i)\b((?:api[_-]?key|token|secret|password|passwd|client[_-]?secret|webhook[_-]?secret|x-api-key|x-auth-token)["']?\s*[:=]\s*)("(?:\\.|[^"\\\r\n])+"|'(?:\\.|[^'\\\r\n])+'|[^\s,;}"']+)"#,
        RedactAction::KvSecret,
    ),
];

static REDACT_SET: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new(REDACT_RULES.iter().map(|(pat, _)| *pat)).expect("valid redact RegexSet")
});

static REDACT_REGEXES: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    REDACT_RULES
        .iter()
        .map(|(pat, _)| Regex::new(pat).expect("valid redact regex"))
        .collect()
});

static FALSE_SUCCESS_SET: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new([
        r"(?im)(?:^|\b)(?:HTTP(?:/\d(?:\.\d)?)?|HTTP\s+error|status(?:_code|\s+code)?\s*[:=]?)\s*5\d\d\b",
        r"(?i)\b(?:QUOTA_EXHAUSTED|quota\s+exhausted|insufficient[_ -]?quota|no\s+credits\s+remaining)\b",
        r#"(?im)(?:\bPI_AI_ERROR\s*[:=]|"PI_AI_ERROR"|^\s*PI_AI_ERROR\s*$)"#,
        r#"(?i)"status"\s*:\s*"(?:succeeded|success|completed|ok)""#,
        r#"(?i)"(?:error|fatal|failed)"\s*:\s*true|"(?:ok|success|approved|passed)"\s*:\s*false|"status"\s*:\s*"(?:failed|error|rejected|cancelled|aborted|timeout)""#,
    ])
    .expect("valid false-success RegexSet")
});

fn is_scheme_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.')
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// Linear-time URL credential redactor (`scheme://user:pass@host` -> `scheme://user:[REDACTED]@host`).
pub fn redact_url_credentials_linear(text: &str) -> (String, usize) {
    let bytes = text.as_bytes();
    let mut out = String::new();
    let mut pos = 0usize;
    let mut search_from = 0usize;
    let mut hits = 0usize;

    while search_from < bytes.len() {
        let Some(rel) = text[search_from..].find("://") else {
            break;
        };
        let sep = search_from + rel;
        let mut scheme_start = sep;
        while scheme_start > pos && is_scheme_byte(bytes[scheme_start - 1]) {
            scheme_start -= 1;
        }
        if scheme_start == sep || !bytes[scheme_start].is_ascii_alphabetic() {
            search_from = sep + 3;
            continue;
        }
        if scheme_start > 0 && is_word_byte(bytes[scheme_start - 1]) {
            search_from = sep + 3;
            continue;
        }

        let mut i = sep + 3;
        let mut colon_idx: Option<usize> = None;
        let mut at_idx: Option<usize> = None;
        while i < bytes.len() {
            match bytes[i] {
                b' ' | b'\t' | b'\n' | b'\r' | 0x0c | 0x0b | b'/' | b'?' | b'#' => break,
                b'@' => at_idx = Some(i),
                b':' if colon_idx.is_none() => colon_idx = Some(i),
                _ => {}
            }
            i += 1;
        }

        if let (Some(colon), Some(at)) = (colon_idx, at_idx)
            && at > colon + 1
        {
            out.push_str(&text[pos..colon + 1]);
            out.push_str("[REDACTED]@");
            pos = at + 1;
            search_from = pos;
            hits += 1;
        } else if i == bytes.len() {
            break;
        } else {
            search_from = sep + 3;
        }
    }

    if hits == 0 {
        (text.to_string(), 0)
    } else {
        out.push_str(&text[pos..]);
        (out, hits)
    }
}

fn is_already_redacted_auth(val: &str) -> bool {
    let trimmed = val.trim();
    if is_redacted_placeholder(trimmed) {
        return true;
    }
    if let Some((scheme, rest)) = trimmed.split_once(char::is_whitespace) {
        return (scheme.eq_ignore_ascii_case("bearer") || scheme.eq_ignore_ascii_case("basic"))
            && rest.trim() == "[REDACTED]";
    }
    false
}

fn is_redacted_placeholder(val: &str) -> bool {
    matches!(
        val.trim(),
        "[REDACTED]"
            | "[API_KEY_REDACTED]"
            | "[TOKEN_REDACTED]"
            | "[JWT_REDACTED]"
            | "[AWS_KEY_REDACTED]"
            | "[PRIVATE_KEY_REDACTED]"
    )
}

/// Redact leaked credentials in strictly linear time O(n), consolidating quoted/unquoted
/// key-value redaction and skipping already-redacted placeholders to avoid 2-pass artifacts.
pub fn redact_secrets(input: &str) -> (String, usize) {
    let (mut current, mut total_hits) = redact_url_credentials_linear(input);

    let matches = REDACT_SET.matches(&current);
    if !matches.matched_any() {
        return (current, total_hits);
    }

    for idx in matches.iter() {
        let re = &REDACT_REGEXES[idx];
        let mut rule_hits = 0usize;
        let replaced = match REDACT_RULES[idx].1 {
            RedactAction::Replace(replacement) => {
                re.replace_all(&current, |caps: &Captures<'_>| {
                    rule_hits += 1;
                    let mut dst = String::new();
                    caps.expand(replacement, &mut dst);
                    dst
                })
            }
            RedactAction::AuthHeader => re.replace_all(&current, |caps: &Captures<'_>| {
                if is_already_redacted_auth(&caps[2]) {
                    Cow::Owned(caps[0].to_string())
                } else {
                    rule_hits += 1;
                    Cow::Owned(format!("{}[REDACTED]", &caps[1]))
                }
            }),
            RedactAction::AuthJson => re.replace_all(&current, |caps: &Captures<'_>| {
                if is_already_redacted_auth(&caps[2]) {
                    Cow::Owned(caps[0].to_string())
                } else {
                    rule_hits += 1;
                    Cow::Owned(format!("{}[REDACTED]{}", &caps[1], &caps[3]))
                }
            }),
            RedactAction::KvSecret => re.replace_all(&current, |caps: &Captures<'_>| {
                let raw_val = &caps[2];
                let (quote, inner) = if raw_val.len() >= 2
                    && raw_val.starts_with('"')
                    && raw_val.ends_with('"')
                {
                    ("\"", &raw_val[1..raw_val.len() - 1])
                } else if raw_val.len() >= 2 && raw_val.starts_with('\'') && raw_val.ends_with('\'')
                {
                    ("'", &raw_val[1..raw_val.len() - 1])
                } else {
                    ("", raw_val)
                };
                if is_redacted_placeholder(inner) {
                    Cow::Owned(caps[0].to_string())
                } else {
                    rule_hits += 1;
                    Cow::Owned(format!("{}{quote}[REDACTED]{quote}", &caps[1]))
                }
            }),
        };
        if rule_hits > 0 {
            total_hits += rule_hits;
            current = replaced.into_owned();
        }
    }

    (current, total_hits)
}

/// Detect false-success outputs and standalone JSON failure payloads in linear time O(n).
pub fn detect_false_success(input: &str) -> Vec<String> {
    let mut reasons = Vec::new();
    let matches = FALSE_SUCCESS_SET.matches(input);

    if matches.matched(0) {
        reasons.push("http_5xx".to_string());
    }
    if matches.matched(1) {
        reasons.push("quota_exhausted".to_string());
    }
    if matches.matched(2) {
        reasons.push("pi_ai_error".to_string());
    }
    if has_unclosed_think_tag(input) {
        reasons.push("unclosed_think_cot".to_string());
    }

    let trimmed = input.trim().trim_start_matches('\u{feff}');
    if (trimmed.starts_with('{') || trimmed.starts_with('['))
        && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
    {
        let (contradiction, standalone_failure, depth_exceeded) =
            inspect_json_false_success(&parsed, 0);
        if depth_exceeded {
            reasons.push("json_max_depth_exceeded".to_string());
        }
        if contradiction {
            reasons.push("json_false_success_contradiction".to_string());
        } else if standalone_failure {
            reasons.push("json_failure_flag".to_string());
        }
    } else if matches.matched(3) && matches.matched(4) {
        reasons.push("json_false_success_contradiction".to_string());
    } else if matches.matched(4) {
        reasons.push("json_failure_flag".to_string());
    }

    reasons
}

fn has_unclosed_think_tag(input: &str) -> bool {
    let bytes = input.as_bytes();
    let mut open_depth = 0usize;
    let mut pos = 0usize;

    while let Some(rel) = input[pos..].find('<') {
        let idx = pos + rel;
        let rest = &bytes[idx + 1..];
        if rest.len() >= 6
            && rest[0] == b'/'
            && rest[1..6].eq_ignore_ascii_case(b"think")
            && rest
                .get(6)
                .is_some_and(|b| *b == b'>' || b.is_ascii_whitespace())
        {
            open_depth = open_depth.saturating_sub(1);
            pos = idx + 7;
        } else if rest.len() >= 5
            && rest[..5].eq_ignore_ascii_case(b"think")
            && rest
                .get(5)
                .is_some_and(|b| *b == b'>' || b.is_ascii_whitespace())
        {
            open_depth += 1;
            pos = idx + 6;
        } else {
            pos = idx + 1;
        }
    }

    open_depth > 0
}

fn inspect_json_false_success(value: &Value, depth: usize) -> (bool, bool, bool) {
    if depth > MAX_JSON_DEPTH {
        return (false, false, true);
    }

    match value {
        Value::Array(items) => {
            let mut contradiction = false;
            let mut standalone = false;
            let mut depth_exceeded = false;
            for item in items {
                let (c, s, d) = inspect_json_false_success(item, depth + 1);
                contradiction |= c;
                standalone |= s;
                depth_exceeded |= d;
                if contradiction && standalone && depth_exceeded {
                    break;
                }
            }
            (contradiction, standalone, depth_exceeded)
        }
        Value::Object(obj) => {
            let claims_success = obj.get("status").and_then(Value::as_str).is_some_and(|s| {
                matches!(
                    s.to_ascii_lowercase().as_str(),
                    "succeeded" | "success" | "completed" | "ok"
                )
            }) || obj.get("ok").and_then(Value::as_bool) == Some(true)
                || obj.get("success").and_then(Value::as_bool) == Some(true);

            let has_failure_status = obj.get("status").and_then(Value::as_str).is_some_and(|s| {
                matches!(
                    s.to_ascii_lowercase().as_str(),
                    "failed" | "error" | "rejected" | "cancelled" | "aborted" | "timeout"
                )
            });

            let has_failure_flag = obj.get("error").and_then(Value::as_bool) == Some(true)
                || obj.get("fatal").and_then(Value::as_bool) == Some(true)
                || obj.get("failed").and_then(Value::as_bool) == Some(true)
                || obj.get("ok").and_then(Value::as_bool) == Some(false)
                || obj.get("success").and_then(Value::as_bool) == Some(false)
                || obj.get("approved").and_then(Value::as_bool) == Some(false)
                || obj.get("passed").and_then(Value::as_bool) == Some(false)
                || has_failure_status
                || obj
                    .get("error")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty());

            let mut contradiction = claims_success && has_failure_flag;
            let mut standalone = has_failure_flag;
            let mut depth_exceeded = false;

            for child in obj.values() {
                let (c, s, d) = inspect_json_false_success(child, depth + 1);
                contradiction |= c;
                standalone |= s;
                depth_exceeded |= d;
                if contradiction && standalone && depth_exceeded {
                    break;
                }
            }
            (contradiction, standalone, depth_exceeded)
        }
        _ => (false, false, false),
    }
}

/// Run the guard pipeline (false-success detection and optional secret redaction).
pub fn run_guard(input: &str, redact: bool, check_false_success: bool) -> GuardReport {
    let reasons = detect_false_success(input);
    let false_success = !reasons.is_empty();
    let (redacted, redaction_count) = redact_secrets(input);
    let ok = !(check_false_success && false_success);

    GuardReport {
        ok,
        false_success,
        reasons,
        redaction_count,
        redacted_text: if redact { Some(redacted) } else { None },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn redacts_secrets_with_zero_literal_leaks() {
        // Low-entropy split fixtures so gitleaks stays at 0 leaks.
        let sk = ["sk", "-", &"a1b2".repeat(6)].concat();
        let ghp = ["gh", "p_", &"1234".repeat(6)].concat();
        let gsk = ["gs", "k_", &"abcd".repeat(6)].concat();
        let hf = ["hf", "_", &"wxyz".repeat(6)].concat();
        let cpat = ["cp", "at_", &"09ab".repeat(6)].concat();
        let xapp = ["xa", "pp-", &"1-A0-".repeat(3)].concat();
        let xoxe = ["xo", "xe.xoxp-", &"2233".repeat(4)].concat();
        let lin = ["lin", "_api_", &"5566".repeat(5)].concat();
        let res = ["re", "_", &"7788".repeat(5)].concat();
        let sbp = ["sb", "p_", &"99aa".repeat(5)].concat();
        let sq = ["sq0", "atp-", &"bbcc".repeat(5)].concat();
        let shp = ["shp", "at_", &"ddee".repeat(5)].concat();
        let aws = ["AK", "IA", &"0000".repeat(4)].concat();
        let google = ["AI", "za", &"0123".repeat(6)].concat();
        let jwt = [
            "ey",
            "J",
            &"aaaa".repeat(3),
            ".",
            &"bbbb".repeat(3),
            ".",
            &"cccc".repeat(3),
        ]
        .concat();
        let pem = [
            "-----BE",
            "GIN PRIVATE KEY-----\n",
            &"AAAA".repeat(8),
            "\n-----EN",
            "D PRIVATE KEY-----",
        ]
        .concat();
        let bearer = ["Bea", "rer ", &"token".repeat(4)].concat();
        let auth_other = ["To", "ken ", &"myopaqueval".repeat(2)].concat();
        let cookie_val = ["sid", "=", &"cookieval".repeat(2)].concat();
        let url_pw = ["my", "pass", "123"].concat();
        let url_cred = format!("https://alice:{url_pw}@db.example.com/main");
        let kv_pw = ["super", "secret", "val"].concat();
        let kv_hdr = ["hdr", "key", "value"].concat();

        let sample = format!(
            "sk={sk}\nghp={ghp}\ngsk={gsk}\nhf={hf}\ncpat={cpat}\nxapp={xapp}\nxoxe={xoxe}\nlin={lin}\nres={res}\nsbp={sbp}\nsq={sq}\nshp={shp}\naws={aws}\ngoogle={google}\njwt={jwt}\npem={pem}\nAuthorization: {bearer}\nAuthorization: {auth_other}\nSet-Cookie: {cookie_val}\nurl={url_cred}\nclient_secret=\"{kv_pw}\"\nx-api-key: {kv_hdr}\n{{\"password\":\"{kv_pw}\",\"authorization\":\"Custom {kv_hdr}\"}}"
        );

        let (redacted, count) = redact_secrets(&sample);
        assert!(count >= 20, "expected >= 20 redactions, got {count}");
        for secret in [
            &sk,
            &ghp,
            &gsk,
            &hf,
            &cpat,
            &xapp,
            &xoxe,
            &lin,
            &res,
            &sbp,
            &sq,
            &shp,
            &aws,
            &google,
            &jwt,
            &auth_other,
            &cookie_val,
            &url_pw,
            &kv_pw,
            &kv_hdr,
        ] {
            assert!(!redacted.contains(secret), "secret leaked: {secret}");
        }
        assert!(!redacted.contains("PRIVATE KEY-----"));
        assert!(redacted.contains("[PRIVATE_KEY_REDACTED]"));
        assert!(redacted.contains("Authorization: Bearer [REDACTED]"));
        assert!(redacted.contains("Authorization: [REDACTED]"));
        assert!(redacted.contains("Set-Cookie: [REDACTED]"));
        assert!(redacted.contains("https://alice:[REDACTED]@db.example.com/main"));
        assert!(redacted.contains("[JWT_REDACTED]"));
        assert!(redacted.contains("[AWS_KEY_REDACTED]"));
    }

    #[test]
    fn detects_false_success_standalone_failures_and_array_recursion() {
        let fake_json = r#"{"status":"succeeded","error":true,"detail":"upstream crash"}"#;
        assert!(
            detect_false_success(fake_json)
                .contains(&"json_false_success_contradiction".to_string())
        );

        for standalone in [
            r#"{"ok":false}"#,
            r#"{"success":false}"#,
            r#"{"approved":false}"#,
            r#"{"passed":false}"#,
            r#"{"error":true}"#,
            r#"{"fatal":true}"#,
            r#"{"failed":true}"#,
            r#"{"status":"failed"}"#,
            r#"{"status":"error"}"#,
            r#"{"status":"rejected"}"#,
            r#"{"status":"cancelled"}"#,
            r#"{"status":"aborted"}"#,
            r#"{"status":"timeout"}"#,
            r#"{"error":"boom"}"#,
            r#"[{"ok":true},{"ok":false}]"#,
        ] {
            assert!(
                detect_false_success(standalone).contains(&"json_failure_flag".to_string()),
                "expected json_failure_flag for {standalone}"
            );
        }

        // Preserve N131 empty-error clean payload.
        assert!(detect_false_success(r#"{"error":""}"#).is_empty());
        assert!(detect_false_success(r#"{"ok":true,"error":""}"#).is_empty());

        assert!(
            detect_false_success("HTTP/1.1 503 Service Unavailable")
                .contains(&"http_5xx".to_string())
        );
        assert!(
            detect_false_success("QUOTA_EXHAUSTED for free slot")
                .contains(&"quota_exhausted".to_string())
        );
        assert!(
            detect_false_success("<think>internal chain of thought")
                .contains(&"unclosed_think_cot".to_string())
        );
        assert!(
            detect_false_success("PI_AI_ERROR: model timed out")
                .contains(&"pi_ai_error".to_string())
        );

        let clean = r#"{"status":"succeeded","ok":true,"result":"all checks passed"}"#;
        assert!(detect_false_success(clean).is_empty());
        assert!(detect_false_success("<think>done</think>Final verified answer.").is_empty());
    }

    #[test]
    fn redacts_short_bearer_and_basic_tokens() {
        let short_hdr = "Authorization: Bearer abc1234";
        let (redacted_hdr, count_hdr) = redact_secrets(short_hdr);
        assert_eq!(redacted_hdr, "Authorization: [REDACTED]");
        assert_eq!(count_hdr, 1);

        let short_json = r#"{"authorization":"Basic xyz"}"#;
        let (redacted_json, count_json) = redact_secrets(short_json);
        assert_eq!(redacted_json, r#"{"authorization":"[REDACTED]"}"#);
        assert_eq!(count_json, 1);

        let trailing_secret = "Authorization: Bearer [REDACTED] extra123";
        let (redacted_trailing, count_trailing) = redact_secrets(trailing_secret);
        assert_eq!(redacted_trailing, "Authorization: [REDACTED]");
        assert_eq!(count_trailing, 1);

        let already_bearer = "Authorization: Bearer [REDACTED]";
        assert_eq!(
            redact_secrets(already_bearer),
            (already_bearer.to_string(), 0)
        );

        let already_basic = r#"{"authorization":"basic [REDACTED]"}"#;
        assert_eq!(
            redact_secrets(already_basic),
            (already_basic.to_string(), 0)
        );
    }

    #[test]
    fn json_depth_cap_fails_closed_on_excessive_nesting() {
        let mut val = serde_json::json!({"ok": false});
        for _ in 0..70 {
            val = serde_json::Value::Array(vec![val]);
        }
        let (contradiction, standalone, depth_exceeded) = inspect_json_false_success(&val, 0);
        assert!(!contradiction);
        assert!(!standalone);
        assert!(depth_exceeded);

        let deep_json = serde_json::to_string(&val).expect("serialize deep json");
        let reasons = detect_false_success(&deep_json);
        assert!(
            reasons.contains(&"json_max_depth_exceeded".to_string()),
            "expected json_max_depth_exceeded in {reasons:?}"
        );

        let report = run_guard(&deep_json, false, true);
        assert!(!report.ok);
        assert!(report.false_success);

        // Depth 65 (exceeds MAX_JSON_DEPTH = 64) on a clean leaf must also fail closed.
        let mut clean_deep = serde_json::json!({"ok": true});
        for _ in 0..65 {
            clean_deep = serde_json::Value::Array(vec![clean_deep]);
        }
        let clean_deep_json = serde_json::to_string(&clean_deep).expect("serialize depth 65");
        assert!(
            detect_false_success(&clean_deep_json).contains(&"json_max_depth_exceeded".to_string())
        );
    }

    #[test]
    fn linear_time_redos_immunity_50kb_under_20ms() {
        // Warm compiled DFAs before measuring O(n) execution latency.
        let _ = run_guard("warmup", true, true);

        let mut adversarial = String::with_capacity(55_000);
        adversarial.push_str(&"Bearer ".repeat(4000));
        adversarial.push_str(&"https://a:b".repeat(500));
        adversarial.push_str(&"<think>".repeat(2000));
        adversarial.push_str(&"</think>".repeat(2000));
        adversarial.push_str(&"\"status\":\"succeeded\" ".repeat(500));

        let start = Instant::now();
        let report = run_guard(&adversarial, true, true);
        let elapsed = start.elapsed();

        #[cfg(not(debug_assertions))]
        const LIMIT_MS: u128 = 20;
        #[cfg(debug_assertions)]
        const LIMIT_MS: u128 = 100;

        assert!(
            elapsed.as_millis() < LIMIT_MS,
            "guard took {:?} on {} bytes (expected < {}ms)",
            elapsed,
            adversarial.len(),
            LIMIT_MS
        );
        assert!(!report.false_success);
    }

    #[test]
    fn avoids_redundant_two_pass_artifact_on_typed_kv_secrets() {
        let sk = ["sk", "-", &"c3d4".repeat(6)].concat();
        let line = format!("api_key=\"{sk}\"");
        let (redacted, count) = redact_secrets(&line);
        assert_eq!(redacted, r#"api_key="[API_KEY_REDACTED]""#);
        assert_eq!(count, 1);

        let mixed = format!("api_key=\"prefixval {sk}\"");
        let (redacted_mixed, _) = redact_secrets(&mixed);
        assert_eq!(redacted_mixed, r#"api_key="[REDACTED]""#);
        assert!(!redacted_mixed.contains("prefixval"));
        assert!(!redacted_mixed.contains(&sk));

        let single_q = "secret='mysecretval'";
        let (redacted_sq, count_sq) = redact_secrets(single_q);
        assert_eq!(redacted_sq, "secret='[REDACTED]'");
        assert_eq!(count_sq, 1);

        let escaped = r#"password="abc\"def_secret_tail""#;
        let (redacted_esc, count_esc) = redact_secrets(escaped);
        assert_eq!(redacted_esc, r#"password="[REDACTED]""#);
        assert!(!redacted_esc.contains("def_secret_tail"));
        assert_eq!(count_esc, 1);
    }
}
