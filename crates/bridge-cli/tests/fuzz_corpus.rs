use std::net::{IpAddr, Ipv4Addr};

use bridge_cli::guard::{detect_false_success, redact_secrets};
use bridge_cli::http::{assert_public_url, validate_resolved_ip};

#[test]
fn guard_corpus_mutates_redaction_and_json_depth() {
    for index in 0..512 {
        let secret = format!("{}{:024x}", ["sk", "-"].concat(), index);
        let input = format!("context-{index} العربية {secret}\n");
        let (redacted, hits) = redact_secrets(&input);
        assert_eq!(hits, 1, "case {index}");
        assert_eq!(
            redacted,
            format!("context-{index} العربية [API_KEY_REDACTED]\n")
        );
        assert_eq!(redact_secrets(&redacted), (redacted, 0));

        let depth = index % 120;
        let payload = format!(
            "{}{{\"status\":\"succeeded\",\"failed\":true,\"case\":{index}}}{}",
            "[".repeat(depth),
            "]".repeat(depth),
        );
        let reasons = detect_false_success(&payload);
        let has_reason = |expected: &str| reasons.iter().any(|reason| reason == expected);
        assert_eq!(
            has_reason("json_max_depth_exceeded"),
            depth >= 64,
            "case {index}"
        );
        assert_eq!(
            has_reason("json_false_success_contradiction"),
            depth <= 64,
            "case {index}"
        );

        let malformed = format!("{payload}#");
        assert!(
            !detect_false_success(&malformed)
                .iter()
                .any(|reason| reason == "json_max_depth_exceeded")
        );
    }
}

#[test]
fn http_corpus_mutates_ip_families_and_bidi_controls() {
    let controls = [
        '\u{061c}', '\u{200e}', '\u{200f}', '\u{202a}', '\u{202b}', '\u{202c}', '\u{202d}',
        '\u{202e}', '\u{2066}', '\u{2067}', '\u{2068}', '\u{2069}',
    ];
    for host in 0..=u8::MAX {
        let public = Ipv4Addr::new(8, 8, 4, host);
        let private = Ipv4Addr::new(10, 1, 2, host);
        for (ip, blocked) in [(public, false), (private, true)] {
            assert_eq!(validate_resolved_ip(IpAddr::V4(ip)).is_err(), blocked);
            assert_eq!(
                assert_public_url(&format!("https://{ip}/case-{host}")).is_err(),
                blocked
            );
            let mapped = ip.to_ipv6_mapped();
            assert_eq!(validate_resolved_ip(IpAddr::V6(mapped)).is_err(), blocked);
            assert_eq!(
                assert_public_url(&format!("https://[{mapped}]/case-{host}")).is_err(),
                blocked
            );
        }
        let control = controls[usize::from(host) % controls.len()];
        assert!(assert_public_url(&format!("https://case-{host}{control}.example.com/")).is_err());
    }
}
