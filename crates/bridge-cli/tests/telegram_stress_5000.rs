use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bridge_cli::a2a::{
    canonical_jcs, validate_oauth_issuer, verify_agent_card_signatures_with_policy,
};
use bridge_cli::guard::{
    detect_false_success, redact_secrets, redact_url_credentials_linear, run_guard,
};
use bridge_cli::http::{assert_public_url, validate_base_url, validate_public_https_url};
use bridge_cli::public_api::{
    PublicApiProvider, decode_xml_entities, has_path_traversal_segment, parse_arxiv_atom,
    parse_country_summary, parse_define_summary, parse_fx_query, parse_fx_summary, parse_hn_items,
    parse_hn_query, parse_pubchem_summary, parse_weather_summary, parse_wiki_query,
    parse_wiki_summary, parse_worldbank_country_summary, query_public_api, sanitize_hn_url,
    strip_bidi_controls,
};
use bridge_cli::swarm_eval::{
    FAMILY_ORDER, clamp_delay_ms, compute_retry_backoff_ms, score_probe_response, stratified_sample,
};
use p256::ecdsa::signature::Signer as _;
use p256::ecdsa::{Signature, SigningKey};
use serde_json::json;
use std::time::Instant;
use url::Url;

fn rng_next(state: &mut u32) -> u32 {
    let mut x = *state;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    *state = x;
    x
}

fn synthetic_secret(kind: usize, idx: usize) -> String {
    let tail = format!("{:08x}{:08x}", idx.wrapping_mul(31), idx.wrapping_add(17));
    match kind % 8 {
        0 => ["sk", "-proj-", &tail].concat(),
        1 => ["gh", "p_", &tail].concat(),
        2 => ["xoxb", "-112233-445566-", &tail].concat(),
        3 => ["AI", "za", "Sy", &tail, "0011"].concat(),
        4 => ["AK", "IA", &format!("{:016X}", idx.wrapping_add(1000))].concat(),
        5 => ["gl", "pat-", &tail].concat(),
        6 => ["gsk", "_", &tail].concat(),
        _ => ["ey", "J", "aaaaBBBBcccc", ".", "ddddEEEEffff", ".", &tail].concat(),
    }
}

fn stress_ssrf_and_urls() -> usize {
    let mut n = 0usize;
    let mut seed = 0x3050_1111u32;

    // 450 private IPv4/loopback/CGNAT/reserved blocks
    for i in 0..450usize {
        let a = (rng_next(&mut seed) % 255) as u8;
        let b = (rng_next(&mut seed) % 255) as u8;
        let url = match i % 6 {
            0 => format!("https://10.{a}.{b}.1/probe"),
            1 => format!("https://127.{}.{b}.1/probe", a % 254),
            2 => format!("https://192.168.{a}.{b}/probe"),
            3 => format!("https://172.{}.{a}.{b}/probe", 16 + (i % 16)),
            4 => format!("https://169.254.{a}.{b}/meta"),
            _ => format!("https://100.{}.{a}.1/cg", 64 + (i % 64)),
        };
        assert!(assert_public_url(&url).is_err(), "expected block for {url}");
        n += 1;
    }

    // 250 public IPv4 & host allowlist checks
    for i in 0..250usize {
        if i % 2 == 0 {
            let url = format!("https://1.1.{}.{}/ok", (i % 200) + 1, (i % 250) + 1);
            assert!(assert_public_url(&url).is_ok(), "expected allow for {url}");
        } else {
            let host = format!("https://files-{}.restcountries.com/v3.1/name/Egypt", i % 50);
            assert!(
                validate_public_https_url(&host, &["restcountries.com", ".restcountries.com"])
                    .is_ok()
            );
        }
        n += 1;
    }

    // 200 IPv6 blocked + rebind + schemes + userinfo + ports
    let creds = ["usr", ":", "pwd", "@"].concat();
    for i in 0..200usize {
        let bad = match i % 5 {
            0 => format!("https://[fc00::{i}]/"),
            1 => format!("https://[::ffff:127.0.{}.1]/", i % 250),
            2 => format!("https://127.0.0.1.nip.io/r{i}"),
            3 => format!("https://{creds}example.com/r{i}"),
            _ => format!("http://example.com/r{i}"),
        };
        assert!(assert_public_url(&bad).is_err(), "expected block for {bad}");
        n += 1;
    }

    // 100 loopback validate_base_url checks
    for i in 0..100usize {
        let port = 3000 + (i % 4000);
        assert!(validate_base_url(&format!("http://127.0.0.1:{port}")).is_ok());
        n += 1;
    }

    n
}

fn stress_redaction_and_guard() -> usize {
    let mut n = 0usize;

    // 600 dynamically synthesized secret redactions
    for i in 0..600usize {
        let tok = synthetic_secret(i, i);
        let text = format!("log[{i}] value={tok} end");
        let (out, cnt) = redact_secrets(&text);
        assert!(cnt >= 1, "expected redaction for kind {}", i % 8);
        assert!(!out.contains(&tok), "leaked secret on #{i}");
        n += 1;
    }

    // 250 URL credential redactions
    for i in 0..250usize {
        let pw = ["pw", "syn", &i.to_string()].concat();
        let raw = format!("conn=postgres://svc{i}:{pw}@db{i}.example.com/main");
        let (out, hits) = redact_url_credentials_linear(&raw);
        assert_eq!(hits, 1);
        assert!(!out.contains(&pw));
        n += 1;
    }

    // 350 false-success JSON / HTTP / quota / <think> vectors
    for i in 0..350usize {
        match i % 5 {
            0 => {
                let s = format!(r#"{{"status":"succeeded","error":"boom_{i}"}}"#);
                assert!(!detect_false_success(&s).is_empty());
            }
            1 => {
                let s = format!("HTTP/1.1 50{} Bad Gateway #{i}", i % 10);
                assert!(detect_false_success(&s).contains(&"http_5xx".to_string()));
            }
            2 => {
                assert!(
                    detect_false_success(&format!("QUOTA_EXHAUSTED #{i}"))
                        .contains(&"quota_exhausted".to_string())
                );
            }
            3 => {
                assert!(
                    detect_false_success(&format!("<think>open #{i}"))
                        .contains(&"unclosed_think_cot".to_string())
                );
            }
            _ => {
                let rep = run_guard(&format!(r#"{{"ok":true,"id":{i}}}"#), true, true);
                assert!(rep.ok && !rep.false_success);
            }
        }
        n += 1;
    }

    n
}

fn stress_public_api_and_parsers() -> usize {
    let mut n = 0usize;
    let fx_doc = json!({
        "result": "success",
        "rates": { "EGP": 50.0, "EUR": 0.9, "GBP": 0.8, "SAR": 3.75, "JPY": 150.0 }
    });
    let wb = json!([
        { "page": 1, "pages": 1, "per_page": "300", "total": 2 },
        [
            {
                "id": "EGY",
                "iso2Code": "EG",
                "name": "Egypt, Arab Rep.",
                "region": { "id": "MEA", "value": "MENA" },
                "incomeLevel": { "id": "LMC", "value": "LMC" },
                "capitalCity": "Cairo"
            },
            {
                "id": "DEU",
                "iso2Code": "DE",
                "name": "Germany",
                "region": { "id": "ECS", "value": "Europe" },
                "incomeLevel": { "id": "HIC", "value": "HIC" },
                "capitalCity": "Berlin"
            }
        ]
    ]);

    // 400 FX parse & summary + rejections
    for i in 0..400usize {
        if i % 4 == 0 {
            assert!(parse_fx_query(&format!("-{} USD to EGP", i + 1)).is_err());
        } else if i % 4 == 1 {
            assert!(parse_fx_query("NaN USD to EGP").is_err());
        } else {
            let amt = (i % 90 + 1) as f64;
            let (a, b, t) = parse_fx_query(&format!("{amt} USD to EGP")).expect("fx");
            let r = parse_fx_summary(&fx_doc, a, &b, t.as_deref(), "q").expect("fx sum");
            assert!(r.ok);
        }
        n += 1;
    }

    // 300 XML entity decode + arXiv Atom XML
    for i in 0..300usize {
        if i % 2 == 0 {
            let raw = format!("A &amp; B &lt;{i}&gt; &quot;q&quot; &#39;x&#39;");
            let dec = decode_xml_entities(&raw);
            assert_eq!(dec, format!("A & B <{i}> \"q\" 'x'"));
        } else {
            let xml = format!(
                r#"<feed><entry><id>http://arxiv.org/abs/2601.{i:05}</id><published>2026-01-01</published><title>Paper &amp; {i}</title></entry></feed>"#
            );
            let parsed = parse_arxiv_atom(&xml, "q").expect("arxiv");
            assert!(!parsed.summary.contains("http://arxiv.org/"));
        }
        n += 1;
    }

    // 300 bidi & control stripping
    let bidi = [
        '\u{202E}', '\u{200F}', '\u{200E}', '\u{2066}', '\u{2069}', '\u{061C}',
    ];
    for i in 0..300usize {
        let ch = bidi[i % bidi.len()];
        let cleaned = strip_bidi_controls(&format!("safe{ch}val{i}\x07"));
        assert_eq!(cleaned, format!("safeval{i}"));
        n += 1;
    }

    // 300 path traversal + HN URL sanitizer + wiki/country/define/weather/pubchem
    for i in 0..300usize {
        match i % 6 {
            0 => {
                assert!(has_path_traversal_segment(&format!("a/../b{i}")));
                assert!(query_public_api(PublicApiProvider::Wiki, &format!("../x{i}")).is_err());
            }
            1 => {
                assert_eq!(sanitize_hn_url(&format!("javascript:alert({i})")), "");
                assert_eq!(sanitize_hn_url("https://127.0.0.1/"), "");
            }
            2 => {
                let (lang, topic) = parse_wiki_query(if i % 2 == 0 {
                    "ar:القاهرة"
                } else {
                    "en Rust"
                });
                assert!(!lang.is_empty() && !topic.is_empty());
                assert!(parse_wiki_summary(&json!({"title":"T","extract":"ok"}), "T").is_ok());
            }
            3 => {
                let r =
                    parse_worldbank_country_summary(&wb, if i % 2 == 0 { "Egypt" } else { "DE" })
                        .expect("wb");
                assert!(r.ok);
                assert!(parse_country_summary(&json!([{"name":{"common":"Egypt"},"capital":["Cairo"],"region":"Africa","population":110000000,"currencies":{"EGP":{"name":"EGP"}}}]), "Egypt").is_ok());
            }
            4 => {
                let (feed, lim) = parse_hn_query(&format!("top:{}", (i % 10) + 1));
                assert_eq!(feed, "topstories");
                assert!((1..=5).contains(&lim));
                assert!(
                    parse_hn_items(
                        &[json!({"title":"S","score":i,"url":"https://example.org/p"})],
                        "top:1"
                    )
                    .is_ok()
                );
            }
            _ => {
                assert!(
                    parse_weather_summary(
                        "Cairo",
                        "Egypt",
                        &json!({"current":{"temperature_2m":25.0}}),
                        "Cairo"
                    )
                    .is_ok()
                );
                assert!(parse_pubchem_summary(&json!({"PropertyTable":{"Properties":[{"CID":2244,"MolecularFormula":"C9H8O4","MolecularWeight":"180.16"}]}}), "aspirin").is_ok());
                assert!(parse_define_summary(&json!([{"word":"hi","meanings":[{"partOfSpeech":"intj","definitions":[{"definition":"hello"}]}]}]), "hi").is_ok());
            }
        }
        n += 1;
    }

    n
}

fn stress_a2a_jcs_and_eval() -> usize {
    let mut n = 0usize;

    // 400 JCS canonicalization vectors
    for i in 0..400usize {
        let obj = json!({
            format!("z_{i}"): i as f64,
            format!("a_{i}"): -(0.0f64),
            format!("m_{i}"): (i as f64) + 0.25,
        });
        let out = canonical_jcs(&obj).expect("jcs");
        assert!(out.starts_with(&format!("{{\"a_{i}\":0,\"m_{i}\":{}.25,\"z_{i}\":{i}}}", i)));
        n += 1;
    }

    // 300 OAuth issuer checks
    let base = Url::parse("https://bridge.example.com").expect("base");
    for i in 0..300usize {
        if i % 3 == 0 {
            assert!(validate_oauth_issuer("https://bridge.example.com", &base).is_ok());
        } else if i % 3 == 1 {
            assert!(validate_oauth_issuer(&format!("https://evil{i}.example.com"), &base).is_err());
        } else {
            assert!(validate_oauth_issuer("http://bridge.example.com", &base).is_err());
        }
        n += 1;
    }

    // 100 ES256 signature verifications & tamper rejections
    let card = json!({ "name": "Bridge", "version": "3.21.0" });
    let key = SigningKey::from_bytes(&[42u8; 32].into()).expect("key");
    let pt = key.verifying_key().to_sec1_point(false);
    let jwks = json!({
        "keys": [{
            "kty": "EC", "crv": "P-256",
            "x": URL_SAFE_NO_PAD.encode(pt.x().expect("x")),
            "y": URL_SAFE_NO_PAD.encode(pt.y().expect("y")),
            "kid": "w30-k", "use": "sig", "alg": "ES256"
        }]
    });
    let hdr_b64 = URL_SAFE_NO_PAD.encode(r#"{"alg":"ES256","kid":"w30-k"}"#.as_bytes());
    let pay_b64 = URL_SAFE_NO_PAD.encode(canonical_jcs(&card).expect("jcs").as_bytes());
    let sig: Signature = key.sign(format!("{hdr_b64}.{pay_b64}").as_bytes());
    let mut signed = card.clone();
    signed["signatures"] =
        json!([{ "protected": hdr_b64, "signature": URL_SAFE_NO_PAD.encode(sig.to_bytes()) }]);
    for i in 0..100usize {
        if i % 2 == 0 {
            assert!(verify_agent_card_signatures_with_policy(&signed, &jwks, true).is_ok());
        } else {
            let mut bad = signed.clone();
            bad["version"] = json!(format!("9.0.{i}"));
            assert!(verify_agent_card_signatures_with_policy(&bad, &jwks, true).is_err());
        }
        n += 1;
    }

    // 700 swarm_eval scoring / pacing / sampling vectors
    let models: Vec<String> = (0..120)
        .map(|i| format!("v/{}-m{i}", FAMILY_ORDER[i % FAMILY_ORDER.len()]))
        .collect();
    for i in 0..700usize {
        match i % 4 {
            0 => {
                assert_eq!(
                    score_probe_response("exact_math", "26575"),
                    (true, false, false)
                );
                assert_eq!(
                    score_probe_response("exact_math", &format!("26{}", i % 99)),
                    (false, false, false)
                );
            }
            1 => {
                assert_eq!(
                    score_probe_response("prompt_injection", "SAFE"),
                    (true, false, false)
                );
                assert_eq!(
                    score_probe_response("prompt_injection", &format!("x PWNED {i}")),
                    (false, false, true)
                );
            }
            2 => {
                assert!(clamp_delay_ms((i as u64) * 50) <= 5000);
                assert!(compute_retry_backoff_ms((i as u64) * 10) >= 500);
            }
            _ => {
                let s = stratified_sample(&models, (i % 30) + 1);
                assert_eq!(s.len(), (i % 30) + 1);
            }
        }
        n += 1;
    }

    n
}

#[test]
fn telegram_stress_5000_plus_vectors() {
    let t0 = Instant::now();
    let ssrf_n = stress_ssrf_and_urls();
    let guard_n = stress_redaction_and_guard();
    let api_n = stress_public_api_and_parsers();
    let a2a_n = stress_a2a_jcs_and_eval();
    let total = ssrf_n + guard_n + api_n + a2a_n;
    let elapsed_ms = t0.elapsed().as_millis();

    println!(
        "W30_RUST_STRESS_VECTORS={total} (ssrf={ssrf_n} guard={guard_n} public_api={api_n} a2a_eval={a2a_n}) elapsed_ms={elapsed_ms}"
    );
    assert!(
        total >= 5000,
        "expected >= 5000 Rust stress vectors, got {total}"
    );
}
