use regex::{Regex, RegexSet};
use serde::Serialize;
use serde_json::Value;
use std::sync::LazyLock;

#[derive(Debug, Serialize)]
pub struct GuardReport {
    pub ok: bool,
    pub false_success: bool,
    pub reasons: Vec<String>,
    pub redaction_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redacted_text: Option<String>,
}

static PEM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)",
    )
    .expect("valid PEM regex")
});

static BEARER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._\-+/=]{8,}").expect("valid Bearer regex")
});

static JWT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\b")
        .expect("valid JWT regex")
});

static AWS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b").expect("valid AWS key regex")
});

static GOOGLE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bAIza[A-Za-z0-9_-]{20,}").expect("valid Google key regex"));

static SK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:sk-(?:ant-|proj-|helicone-)?[A-Za-z0-9_-]{16,}|sk_(?:live|test|proj)_[A-Za-z0-9_-]{16,})")
        .expect("valid sk regex")
});

static PROVIDER_KEY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:gsk_|hf_|nvapi-|xai-|pplx-|csk-|tgp_v1_)[A-Za-z0-9_-]{16,}")
        .expect("valid provider key regex")
});

static TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|ntn_[A-Za-z0-9_-]{16,}|(?:cfut|cfat)_[A-Za-z0-9_-]{16,})",
    )
    .expect("valid token regex")
});

static FALSE_SUCCESS_SET: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new([
        r"(?im)(?:^|\b)(?:HTTP(?:/\d(?:\.\d)?)?|HTTP\s+error|status(?:_code|\s+code)?\s*[:=]?)\s*5\d\d\b",
        r"(?i)\b(?:QUOTA_EXHAUSTED|quota\s+exhausted|insufficient[_ -]?quota|no\s+credits\s+remaining)\b",
        r#"(?im)(?:\bPI_AI_ERROR\s*[:=]|"PI_AI_ERROR"|^\s*PI_AI_ERROR\s*$)"#,
        r#"(?i)"status"\s*:\s*"(?:succeeded|success|completed|ok)""#,
        r#"(?i)"(?:error|fatal)"\s*:\s*true|"(?:ok|success)"\s*:\s*false"#,
    ])
    .expect("valid false-success RegexSet")
});

static REDACT_RULES: &[(&LazyLock<Regex>, &str)] = &[
    (&PEM_RE, "[PRIVATE_KEY_REDACTED]"),
    (&BEARER_RE, "$1 [REDACTED]"),
    (&JWT_RE, "[JWT_REDACTED]"),
    (&AWS_RE, "[AWS_KEY_REDACTED]"),
    (&GOOGLE_RE, "[API_KEY_REDACTED]"),
    (&SK_RE, "[API_KEY_REDACTED]"),
    (&PROVIDER_KEY_RE, "[API_KEY_REDACTED]"),
    (&TOKEN_RE, "[TOKEN_REDACTED]"),
];

static REDACT_SET: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new([
        r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)",
        r"(?i)\b(?:Bearer|Basic)\s+[A-Za-z0-9._\-+/=]{8,}",
        r"\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\b",
        r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
        r"\bAIza[A-Za-z0-9_-]{20,}",
        r"\b(?:sk-(?:ant-|proj-|helicone-)?[A-Za-z0-9_-]{16,}|sk_(?:live|test|proj)_[A-Za-z0-9_-]{16,})",
        r"\b(?:gsk_|hf_|nvapi-|xai-|pplx-|csk-|tgp_v1_)[A-Za-z0-9_-]{16,}",
        r"\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|ntn_[A-Za-z0-9_-]{16,}|(?:cfut|cfat)_[A-Za-z0-9_-]{16,})",
    ])
    .expect("valid redact RegexSet")
});

/// Redact leaked credentials in strictly linear time O(n).
pub fn redact_secrets(input: &str) -> (String, usize) {
    let matches = REDACT_SET.matches(input);
    if !matches.matched_any() {
        return (input.to_string(), 0);
    }

    let mut current = input.to_string();
    let mut total_hits = 0usize;

    for idx in matches.iter() {
        let (lazy_re, replacement) = &REDACT_RULES[idx];
        let re: &Regex = lazy_re;
        let count = re.find_iter(&current).count();
        if count > 0 {
            total_hits += count;
            current = re.replace_all(&current, *replacement).into_owned();
        }
    }

    (current, total_hits)
}

/// Detect false-success outputs in linear time O(n).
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
    let mut json_contradiction = false;
    if (trimmed.starts_with('{') || trimmed.starts_with('['))
        && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
    {
        json_contradiction = inspect_json_false_success(&parsed);
    } else if matches.matched(3) && matches.matched(4) {
        json_contradiction = true;
    } else if matches.matched(4) {
        reasons.push("json_failure_flag".to_string());
    }

    if json_contradiction {
        reasons.push("json_false_success_contradiction".to_string());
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

fn inspect_json_false_success(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };

    let claims_success = obj
        .get("status")
        .and_then(Value::as_str)
        .is_some_and(|s| matches!(s.to_ascii_lowercase().as_str(), "succeeded" | "success" | "completed" | "ok"))
        || obj.get("ok").and_then(Value::as_bool) == Some(true)
        || obj.get("success").and_then(Value::as_bool) == Some(true);

    let has_failure_flag = obj.get("error").and_then(Value::as_bool) == Some(true)
        || obj.get("fatal").and_then(Value::as_bool) == Some(true)
        || obj.get("ok").and_then(Value::as_bool) == Some(false)
        || obj.get("success").and_then(Value::as_bool) == Some(false)
        || obj.get("failed").and_then(Value::as_bool) == Some(true)
        || obj
            .get("error")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());

    if claims_success && has_failure_flag {
        return true;
    }

    obj.values().any(inspect_json_false_success)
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

        let sample = format!(
            "sk={sk}\nghp={ghp}\ngsk={gsk}\nhf={hf}\naws={aws}\ngoogle={google}\njwt={jwt}\npem={pem}\nauth={bearer}"
        );

        let (redacted, count) = redact_secrets(&sample);
        assert!(count >= 9, "expected >= 9 redactions, got {count}");
        for secret in [&sk, &ghp, &gsk, &hf, &aws, &google, &jwt, &bearer] {
            assert!(!redacted.contains(secret), "secret leaked: {secret}");
        }
        assert!(!redacted.contains("PRIVATE KEY-----"));
        assert!(redacted.contains("[PRIVATE_KEY_REDACTED]"));
        assert!(redacted.contains("Bearer [REDACTED]"));
        assert!(redacted.contains("[JWT_REDACTED]"));
        assert!(redacted.contains("[AWS_KEY_REDACTED]"));
    }

    #[test]
    fn detects_false_success_and_accepts_clean_success() {
        let fake_json = r#"{"status":"succeeded","error":true,"detail":"upstream crash"}"#;
        assert!(!detect_false_success(fake_json).is_empty());

        let fake_fatal = r#"{"status":"succeeded","fatal":true}"#;
        assert!(!detect_false_success(fake_fatal).is_empty());

        let fake_ok_false = r#"{"status":"succeeded","ok":false}"#;
        assert!(!detect_false_success(fake_ok_false).is_empty());

        assert!(detect_false_success("HTTP/1.1 503 Service Unavailable").contains(&"http_5xx".to_string()));
        assert!(detect_false_success("QUOTA_EXHAUSTED for free slot").contains(&"quota_exhausted".to_string()));
        assert!(detect_false_success("<think>internal chain of thought").contains(&"unclosed_think_cot".to_string()));
        assert!(detect_false_success("PI_AI_ERROR: model timed out").contains(&"pi_ai_error".to_string()));

        let clean = r#"{"status":"succeeded","ok":true,"result":"all checks passed"}"#;
        assert!(detect_false_success(clean).is_empty());

        let clean_think = "<think>done</think>Final verified answer.";
        assert!(detect_false_success(clean_think).is_empty());
    }

    #[test]
    fn linear_time_redos_immunity_50kb_under_20ms() {
        // Warm compiled DFAs before measuring O(n) execution latency.
        let _ = run_guard("warmup", true, true);

        let mut adversarial = String::with_capacity(55_000);
        adversarial.push_str(&"Bearer ".repeat(4000));
        adversarial.push_str(&"<think>".repeat(2000));
        adversarial.push_str(&"</think>".repeat(2000));
        adversarial.push_str(&"\"status\":\"succeeded\" ".repeat(500));

        let start = Instant::now();
        let report = run_guard(&adversarial, true, true);
        let elapsed = start.elapsed();

        assert!(
            elapsed.as_millis() < 20,
            "guard took {:?} on {} bytes (expected < 20ms)",
            elapsed,
            adversarial.len()
        );
        assert!(!report.false_success);
    }
}
