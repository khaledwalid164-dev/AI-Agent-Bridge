use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bridge_cli::a2a::canonical_jcs;
use p256::ecdsa::signature::Signer as _;
use p256::ecdsa::{Signature, SigningKey};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::process::{Command, Stdio};
use std::thread;

fn bin() -> Command {
    Command::new(env!("CARGO_BIN_EXE_bridge-rs"))
}

fn run_guard_stdin(input: &str) -> (i32, Value) {
    let mut child = bin()
        .args(["guard", "--redact", "--check-false-success"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn bridge-rs guard");
    child
        .stdin
        .as_mut()
        .expect("stdin")
        .write_all(input.as_bytes())
        .expect("write stdin");
    let output = child.wait_with_output().expect("wait guard");
    let code = output.status.code().unwrap_or(-1);
    let parsed: Value = serde_json::from_slice(&output.stdout).expect("guard JSON stdout");
    (code, parsed)
}

#[test]
fn version_reports_3_20_0() {
    let out = bin().arg("--version").output().expect("run --version");
    assert!(out.status.success());
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.contains("3.20.0"),
        "expected version 3.20.0 in '{stdout}'"
    );
}

#[test]
fn guard_cli_handles_contradiction_standalone_empty_error_arrays_and_url_creds() {
    let (code, rep) = run_guard_stdin(r#"{"status":"succeeded","error":true}"#);
    assert_eq!(code, 1);
    assert_eq!(rep["ok"], false);
    assert!(
        rep["reasons"]
            .as_array()
            .expect("reasons")
            .iter()
            .any(|r| r == "json_false_success_contradiction")
    );

    let (code, rep) = run_guard_stdin(r#"{"ok":false}"#);
    assert_eq!(code, 1);
    assert_eq!(rep["ok"], false);
    assert!(
        rep["reasons"]
            .as_array()
            .expect("reasons")
            .iter()
            .any(|r| r == "json_failure_flag")
    );

    let (code, rep) = run_guard_stdin(r#"{"error":""}"#);
    assert_eq!(code, 0);
    assert_eq!(rep["ok"], true);
    assert_eq!(rep["false_success"], false);

    let (code, rep) = run_guard_stdin(r#"[{"ok":true},{"approved":false}]"#);
    assert_eq!(code, 1);
    assert_eq!(rep["ok"], false);
    assert!(
        rep["reasons"]
            .as_array()
            .expect("reasons")
            .iter()
            .any(|r| r == "json_failure_flag")
    );

    let pw = ["top", "secret", "99"].concat();
    let sk = ["sk", "-", &"c3d4".repeat(6)].concat();
    let lin = ["lin", "_api_", &"7788".repeat(5)].concat();
    let payload = format!("db=https://alice:{pw}@db.example.com/app key={sk} linear={lin}");
    let (code, rep) = run_guard_stdin(&payload);
    assert_eq!(code, 0);
    let redacted = rep["redacted_text"].as_str().expect("redacted_text");
    assert!(!redacted.contains(&pw));
    assert!(!redacted.contains(&sk));
    assert!(!redacted.contains(&lin));
    assert!(redacted.contains("https://alice:[REDACTED]@db.example.com/app"));
    assert!(rep["redaction_count"].as_u64().unwrap_or(0) >= 3);
}

#[test]
fn verify_a2a_cli_rejects_invalid_http_userinfo_and_ssrf_urls() {
    for bad_url in [
        "not-a-url",
        "http://example.com",
        "ftp://example.com",
        "https://user:pass@example.com",
        "https://169.254.169.254",
        "https://127.0.0.1.nip.io",
        "https://example.com:8443",
    ] {
        let out = bin()
            .args(["verify-a2a", bad_url, "--json"])
            .output()
            .expect("run verify-a2a");
        assert!(
            !out.status.success(),
            "expected failure exit for verify-a2a {bad_url}"
        );
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            stderr.contains("verify-a2a error"),
            "expected error message for {bad_url}, got '{stderr}'"
        );
    }
}

#[test]
fn verify_a2a_cli_require_signature_and_signed_happy_path() {
    // Case 1: unsigned card + empty JWKS fails with --require-signature
    let listener1 = TcpListener::bind("127.0.0.1:0").expect("bind 1");
    let addr1 = listener1.local_addr().expect("addr 1");
    let unsigned_card = json!({
        "name": "AI-Agent-Bridge",
        "version": "3.20.0",
        "supportedInterfaces": [{ "url": "https://example.com/a2a" }]
    });
    let empty_jwks = json!({ "keys": [] });
    let t1 = spawn_mock_a2a(listener1, unsigned_card, empty_jwks);

    let out1 = bin()
        .args([
            "verify-a2a",
            &format!("http://{addr1}"),
            "--json",
            "--require-signature",
        ])
        .output()
        .expect("run verify-a2a require-signature");
    assert_eq!(out1.status.code(), Some(1));
    let report1: Value = serde_json::from_slice(&out1.stdout).expect("report1 JSON");
    assert_eq!(report1["ok"], false);
    let card_ep1 = report1["endpoints"]
        .as_array()
        .expect("endpoints")
        .iter()
        .find(|e| e["path"] == "/.well-known/agent-card.json")
        .expect("agent-card endpoint");
    assert_eq!(card_ep1["ok"], false);
    t1.join().expect("join 1");

    // Case 2: valid ES256 signed card + matching JWKS passes with --require-signature
    let listener2 = TcpListener::bind("127.0.0.1:0").expect("bind 2");
    let addr2 = listener2.local_addr().expect("addr 2");
    let base_card = json!({
        "name": "AI-Agent-Bridge",
        "version": "3.20.0",
        "supportedInterfaces": [{ "url": "https://example.com/a2a" }]
    });
    let signing_key = SigningKey::from_bytes(&[31u8; 32].into()).expect("key");
    let point = signing_key.verifying_key().to_sec1_point(false);
    let jwks = json!({
        "keys": [{
            "kty": "EC",
            "crv": "P-256",
            "x": URL_SAFE_NO_PAD.encode(point.x().expect("x")),
            "y": URL_SAFE_NO_PAD.encode(point.y().expect("y")),
            "kid": "cli-kid-1",
            "use": "sig",
            "alg": "ES256"
        }]
    });
    let protected_b64 = URL_SAFE_NO_PAD.encode(
        serde_json::to_string(&json!({ "alg": "ES256", "kid": "cli-kid-1", "typ": "JOSE" }))
            .expect("hdr")
            .as_bytes(),
    );
    let payload_b64 = URL_SAFE_NO_PAD.encode(canonical_jcs(&base_card).expect("jcs").as_bytes());
    let sig: Signature = signing_key.sign(format!("{protected_b64}.{payload_b64}").as_bytes());
    let mut signed_card = base_card;
    signed_card.as_object_mut().expect("obj").insert(
        "signatures".to_string(),
        json!([{
            "protected": protected_b64,
            "signature": URL_SAFE_NO_PAD.encode(sig.to_bytes())
        }]),
    );
    let t2 = spawn_mock_a2a(listener2, signed_card, jwks);

    let out2 = bin()
        .args([
            "verify-a2a",
            &format!("http://{addr2}"),
            "--json",
            "--require-signature",
        ])
        .output()
        .expect("run verify-a2a signed");
    assert_eq!(out2.status.code(), Some(0));
    let report2: Value = serde_json::from_slice(&out2.stdout).expect("report2 JSON");
    assert_eq!(report2["ok"], true);
    assert_eq!(report2["signatures_verified"], 1);
    t2.join().expect("join 2");
}

fn spawn_mock_a2a(listener: TcpListener, card: Value, jwks: Value) -> thread::JoinHandle<()> {
    let origin = format!("http://{}", listener.local_addr().expect("mock addr"));
    thread::spawn(move || {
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
                    serde_json::to_string(&card).expect("card")
                }
                "/.well-known/oauth-authorization-server" => json!({
                    "issuer": origin,
                    "authorization_endpoint": format!("{origin}/auth"),
                    "token_endpoint": format!("{origin}/token")
                })
                .to_string(),
                "/.well-known/oauth-protected-resource" => json!({
                    "resource": format!("{origin}/mcp"),
                    "authorization_servers": [origin]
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
    })
}
