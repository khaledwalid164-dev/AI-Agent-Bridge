#![no_main]

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use bridge_cli::http::{assert_public_url, validate_resolved_ip};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let input = String::from_utf8_lossy(data);
    if let Ok(url) = assert_public_url(&input) {
        assert_eq!(url.scheme(), "https");
        assert_eq!(url.port_or_known_default(), Some(443));
        assert!(url.username().is_empty());
        assert!(url.password().is_none());
        assert_eq!(assert_public_url(url.as_str()), Ok(url));
    }

    if let [a, b, c, d, ..] = *data {
        let v4 = Ipv4Addr::new(a, b, c, d);
        let blocked = validate_resolved_ip(IpAddr::V4(v4)).is_err();
        assert_eq!(
            assert_public_url(&format!("https://{v4}/")).is_err(),
            blocked
        );
        let mapped = v4.to_ipv6_mapped();
        assert_eq!(
            assert_public_url(&format!("https://[{mapped}]/")).is_err(),
            blocked
        );
    }
    if let Some(octets) = data.first_chunk::<16>() {
        let ip = Ipv6Addr::from(*octets);
        assert_eq!(
            assert_public_url(&format!("https://[{ip}]/")).is_err(),
            validate_resolved_ip(IpAddr::V6(ip)).is_err(),
        );
    }
    if let Some(&selector) = data.first() {
        let controls = [
            '\u{061c}', '\u{200e}', '\u{200f}', '\u{202e}', '\u{2066}', '\u{2069}',
        ];
        let control = controls[usize::from(selector) % controls.len()];
        assert!(assert_public_url(&format!("https://ex{control}ample.com/")).is_err());
    }
});
