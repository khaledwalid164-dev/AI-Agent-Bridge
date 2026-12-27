#![no_main]

use bridge_cli::guard::{detect_false_success, redact_secrets};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let input = String::from_utf8_lossy(data);
    let (redacted, hits) = redact_secrets(&input);
    if hits == 0 {
        assert_eq!(redacted, input);
    }
    let _ = detect_false_success(&input);

    if let Some(&depth) = data.first() {
        // Keep the JSON parseable so mutations can reach the guard's own depth cap.
        let depth = usize::from(depth % 120);
        let input = format!(
            "{}{{\"ok\":true,\"failed\":true}}{}",
            "[".repeat(depth),
            "]".repeat(depth)
        );
        let expected = if depth > 64 {
            "json_max_depth_exceeded"
        } else {
            "json_false_success_contradiction"
        };
        assert!(
            detect_false_success(&input)
                .iter()
                .any(|reason| reason == expected)
        );
    }
});
