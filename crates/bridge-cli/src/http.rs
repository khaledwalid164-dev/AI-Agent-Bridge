use std::io::{self, Read};
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::time::Duration;
use ureq::config::Config;
use ureq::http::{Response, Uri, header};
use ureq::unversioned::resolver::{DefaultResolver, ResolvedSocketAddrs, Resolver};
use ureq::unversioned::transport::{DefaultConnector, NextTimeout};
use url::Url;

const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const USER_AGENT: &str = concat!("bridge-rs/", env!("CARGO_PKG_VERSION"));
const BLOCKED_HOST_SUFFIXES: &[&str] = &[
    ".localhost",
    ".local",
    ".internal",
    ".arpa",
    ".svc",
    ".corp",
    ".home",
    ".lan",
    ".intranet",
];
const REBIND_DOMAINS: &[&str] = &["nip.io", "sslip.io", "localtest.me", "lvh.me", "xip.io"];

/// Return true if `c` is a Unicode bidirectional control character.
pub(crate) fn is_bidi_control(c: char) -> bool {
    matches!(
        c,
        '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
    )
}

fn normalize_host(raw: &str) -> String {
    raw.trim()
        .to_ascii_lowercase()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_string()
}

fn is_loopback_host(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "::1")
}

fn has_userinfo(url: &Url) -> bool {
    !url.username().is_empty() || url.password().is_some()
}

fn is_blocked_ipv4(octets: [u8; 4]) -> bool {
    let [a, b, c, _] = octets;
    a == 0
        || a == 10
        || a == 127
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 100 && (64..=127).contains(&b))
        || a >= 224
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 192 && b == 88 && c == 99)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
}

fn is_blocked_ipv6(groups: [u16; 8]) -> bool {
    let embedded_v4_blocked = |high: u16, low: u16| {
        is_blocked_ipv4([
            (high >> 8) as u8,
            (high & 0xff) as u8,
            (low >> 8) as u8,
            (low & 0xff) as u8,
        ])
    };
    let zero_prefix =
        groups[0] == 0 && groups[1] == 0 && groups[2] == 0 && groups[3] == 0 && groups[4] == 0;
    if zero_prefix && groups[5] == 0 && groups[6] == 0 && groups[7] <= 1 {
        return true;
    }
    if zero_prefix && groups[5] == 0xffff {
        return embedded_v4_blocked(groups[6], groups[7]);
    }
    if zero_prefix && groups[5] == 0 {
        return embedded_v4_blocked(groups[6], groups[7]);
    }
    if groups[0] == 0x64
        && groups[1] == 0xff9b
        && groups[2] == 0
        && groups[3] == 0
        && groups[4] == 0
        && groups[5] == 0
    {
        return embedded_v4_blocked(groups[6], groups[7]);
    }
    if groups[0] == 0x64 && groups[1] == 0xff9b && groups[2] == 1 {
        return true;
    }
    if groups[0] == 0x0100 && groups[1] == 0 && groups[2] == 0 && groups[3] == 0 {
        return true;
    }
    if groups[0] == 0x2002 && embedded_v4_blocked(groups[1], groups[2]) {
        return true;
    }
    if groups[0] == 0
        && groups[1] == 0
        && groups[2] == 0
        && groups[3] == 0
        && groups[4] == 0xffff
        && groups[5] == 0
    {
        return embedded_v4_blocked(groups[6], groups[7]);
    }
    // ISATAP (RFC 5214): *::5efe:a.b.c.d embeds IPv4 in the final 32 bits.
    if groups[5] == 0x5efe && embedded_v4_blocked(groups[6], groups[7]) {
        return true;
    }
    (groups[0] & 0xfe00) == 0xfc00
        || (groups[0] & 0xffc0) == 0xfe80
        || (groups[0] & 0xffc0) == 0xfec0
        || (groups[0] & 0xff00) == 0xff00
        || (groups[0] == 0x2001
            && (groups[1] == 0
                || (groups[1] == 1 && groups[2] == 0)
                || groups[1] == 0x0db8
                || (groups[1] == 2 && groups[2] == 0)
                || (0x10..=0x3f).contains(&groups[1])))
        || groups[0] == 0x5f00
        || (groups[0] == 0x3fff && (groups[1] & 0xf000) == 0)
}

/// Strictly validate that a URL is a public HTTPS endpoint on port 443 without userinfo or SSRF targets.
pub fn assert_public_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).map_err(|_| "SSRF_BLOCKED: invalid URL".to_string())?;
    if parsed.scheme() != "https" {
        return Err(format!(
            "SSRF_BLOCKED: rejected non-HTTPS URL scheme '{}'",
            parsed.scheme()
        ));
    }
    if let Some(port) = parsed.port()
        && port != 443
    {
        return Err(format!(
            "SSRF_BLOCKED: rejected non-443 port {port} on remote HTTPS URL"
        ));
    }
    if has_userinfo(&parsed) {
        return Err("SSRF_BLOCKED: credentials in URL are not allowed".to_string());
    }
    let raw_host = parsed
        .host_str()
        .ok_or_else(|| "SSRF_BLOCKED: URL is missing a host".to_string())?;
    let host = normalize_host(raw_host);
    if host.is_empty()
        || (!host.contains('.') && !host.contains(':'))
        || host == "localhost"
        || BLOCKED_HOST_SUFFIXES.iter().any(|s| host.ends_with(s))
        || REBIND_DOMAINS
            .iter()
            .any(|d| host == *d || host.ends_with(&format!(".{d}")))
    {
        return Err(format!("SSRF_BLOCKED: private hostname '{host}'"));
    }

    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) if is_blocked_ipv4(v4.octets()) => {
            return Err(format!("SSRF_BLOCKED: private IPv4 '{host}'"));
        }
        Ok(IpAddr::V6(v6)) if is_blocked_ipv6(v6.segments()) => {
            return Err(format!("SSRF_BLOCKED: private IPv6 '{host}'"));
        }
        Err(_) if host.contains(':') => {
            return Err(format!("SSRF_BLOCKED: private or invalid IPv6 '{host}'"));
        }
        _ => {}
    }

    Ok(parsed)
}

/// Validate a public HTTPS URL whose normalized host exactly matches `allowed_hosts`.
pub fn validate_public_https_url(raw: &str, allowed_hosts: &[&str]) -> Result<Url, String> {
    let parsed = assert_public_url(raw)?;
    let host = parsed
        .host_str()
        .map(normalize_host)
        .ok_or_else(|| "SSRF_BLOCKED: URL is missing a host".to_string())?;
    let allowed = allowed_hosts.iter().any(|raw_entry| {
        let entry = normalize_host(raw_entry);
        if let Some(suffix) = entry.strip_prefix('.') {
            !suffix.is_empty() && host.ends_with(&format!(".{suffix}"))
        } else {
            entry == host
        }
    });
    if !allowed {
        return Err(format!("SSRF_BLOCKED: host '{host}' is not in allowlist"));
    }
    Ok(parsed)
}

/// Validate that a base URL uses HTTPS (public, port 443) or HTTP/HTTPS exclusively on loopback hosts for local testing.
pub fn validate_base_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).map_err(|e| format!("invalid URL '{trimmed}': {e}"))?;
    if has_userinfo(&parsed) {
        return Err("SSRF_BLOCKED: credentials in URL are not allowed".to_string());
    }
    let raw_host = parsed
        .host_str()
        .ok_or_else(|| format!("URL '{trimmed}' is missing a host"))?;
    let host = normalize_host(raw_host);

    if is_loopback_host(&host) {
        return match parsed.scheme() {
            "http" | "https" => Ok(parsed),
            scheme => Err(format!(
                "rejected unsupported URL scheme '{scheme}' for loopback host '{host}'"
            )),
        };
    }

    assert_public_url(trimmed)
}

/// Join a path onto a validated base URL without losing any base path prefix.
pub fn join_endpoint(base: &Url, path: &str) -> Result<Url, String> {
    let mut normalized = base.clone();
    let base_path = normalized.path().trim_end_matches('/').to_string();
    let suffix = path.trim_start_matches('/');
    if base_path.is_empty() {
        normalized.set_path(&format!("/{suffix}"));
    } else {
        normalized.set_path(&format!("{base_path}/{suffix}"));
    }
    normalized.set_query(None);
    normalized.set_fragment(None);
    Ok(normalized)
}

/// Reject private, loopback, link-local, documentation, multicast, or reserved IP addresses.
pub fn validate_resolved_ip(ip: IpAddr) -> Result<(), String> {
    match ip {
        IpAddr::V4(v4) if is_blocked_ipv4(v4.octets()) => {
            Err(format!("SSRF_BLOCKED: resolved private IPv4 '{v4}'"))
        }
        IpAddr::V6(v6) if is_blocked_ipv6(v6.segments()) => {
            Err(format!("SSRF_BLOCKED: resolved private IPv6 '{v6}'"))
        }
        _ => Ok(()),
    }
}

/// Custom `ureq` DNS resolver that validates every resolved IP against SSRF rules.
#[derive(Debug, Clone, Copy)]
pub struct SafePublicResolver {
    pub allow_loopback: bool,
}

impl SafePublicResolver {
    fn check_addrs(&self, host: &str, addrs: Vec<SocketAddr>) -> io::Result<Vec<SocketAddr>> {
        for addr in &addrs {
            let ip = addr.ip();
            if self.allow_loopback && is_loopback_host(host) && ip.is_loopback() {
                continue;
            }
            if let Err(reason) = validate_resolved_ip(ip) {
                return Err(io::Error::new(io::ErrorKind::PermissionDenied, reason));
            }
        }
        Ok(addrs)
    }
}

impl Resolver for SafePublicResolver {
    fn resolve(
        &self,
        uri: &Uri,
        _config: &Config,
        timeout: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, ureq::Error> {
        let (Some(scheme), Some(authority)) = (uri.scheme(), uri.authority()) else {
            return Err(ureq::Error::HostNotFound);
        };
        let netloc =
            DefaultResolver::host_and_port(scheme, authority).ok_or(ureq::Error::HostNotFound)?;
        let host = normalize_host(authority.host());
        let addrs = if timeout.after.is_not_happening() {
            netloc.to_socket_addrs()?
        } else {
            let (sender, receiver) = std::sync::mpsc::sync_channel(1);
            std::thread::Builder::new().spawn(move || {
                let _ = sender.send(netloc.to_socket_addrs());
            })?;
            match receiver.recv_timeout(*timeout.after) {
                Ok(addrs) => addrs?,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    return Err(ureq::Error::Timeout(timeout.reason));
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(ureq::Error::HostNotFound);
                }
            }
        };
        // The connector's bounded list must never truncate the DNS answer before validation.
        let addrs = self.check_addrs(&host, addrs.collect())?;
        let mut resolved = self.empty();
        for addr in addrs {
            if resolved.try_push(addr).is_err() {
                break;
            }
        }
        if resolved.is_empty() {
            return Err(ureq::Error::HostNotFound);
        }
        Ok(resolved)
    }
}

/// Build an audited pure-Rust `ureq` agent with bounded timeouts and SSRF-safe DNS resolution.
pub fn build_agent(redirects: u32) -> ureq::Agent {
    build_http_agent(
        Duration::from_secs(8),
        Duration::from_secs(15),
        Duration::from_secs(10),
        redirects,
        USER_AGENT,
    )
}

pub(crate) fn build_http_agent(
    connect: Duration,
    read: Duration,
    write: Duration,
    redirects: u32,
    user_agent: &str,
) -> ureq::Agent {
    let tls = ureq::tls::TlsConfig::builder()
        .unversioned_rustls_crypto_provider(
            #[allow(deprecated)]
            rustls::crypto::ring::default_provider().into(),
        )
        .build();
    let config = ureq::Agent::config_builder()
        // Environment-configured proxies can perform their own target DNS resolution.
        .proxy(None)
        .tls_config(tls)
        .timeout_connect(Some(connect))
        .timeout_per_read(Some(read))
        .timeout_per_write(Some(write))
        .max_redirects(redirects)
        .http_status_as_error(false)
        .user_agent(user_agent)
        .build();
    ureq::Agent::with_parts(
        config,
        DefaultConnector::default(),
        SafePublicResolver {
            allow_loopback: true,
        },
    )
}

/// Read an HTTP response body into a UTF-8 string with a strict byte ceiling and `Content-Length` pre-check.
pub fn read_text_bounded(
    response: Response<ureq::Body>,
    max_bytes: usize,
) -> Result<String, String> {
    let limit = max_bytes.min(MAX_RESPONSE_BYTES);
    if let Some(cl) = response.headers().get(header::CONTENT_LENGTH)
        && let Ok(cl) = cl.to_str()
        && let Ok(declared) = cl.trim().parse::<u64>()
        && declared > limit as u64
    {
        return Err(format!(
            "HTTP response Content-Length {declared} exceeds {limit} byte cap"
        ));
    }
    let mut buf = Vec::with_capacity(4096.min(limit));
    let mut reader = response.into_body().into_reader().take((limit + 1) as u64);
    reader
        .read_to_end(&mut buf)
        .map_err(|e| format!("failed reading HTTP body: {e}"))?;
    if buf.len() > limit {
        return Err(format!("HTTP response exceeded {limit} byte cap"));
    }
    String::from_utf8(buf).map_err(|e| format!("HTTP response is not valid UTF-8: {e}"))
}

fn sanitize_http_error_text(raw: &str) -> String {
    let (redacted, _) = crate::guard::redact_secrets(raw);
    redacted
        .chars()
        .filter(|&c| !c.is_control() && !is_bidi_control(c))
        .take(240)
        .collect()
}

fn is_redirect_status(status: u16) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308)
}

fn resolve_redirect_hop(
    current: &Url,
    location: &str,
    allowed_hosts: &[&str],
) -> Result<Url, String> {
    let trimmed = location.trim();
    if trimmed.is_empty() {
        return Err("redirect missing Location header value".to_string());
    }
    let next = current
        .join(trimmed)
        .map_err(|e| format!("invalid redirect Location: {e}"))?;
    validate_public_https_url(next.as_str(), allowed_hosts)
}

/// Fetch a URL and return `(status_code, body_text)`.
pub fn get_text(agent: &ureq::Agent, url: &str) -> Result<(u16, String), String> {
    let resp = agent
        .get(url)
        .config()
        .http_status_as_error(false)
        .build()
        .call()
        .map_err(|err| transport_error(url, err))?;
    read_text_response(resp, url)
}

fn transport_error(url: &str, err: ureq::Error) -> String {
    let clean = sanitize_http_error_text(&err.to_string());
    format!("transport error fetching {url}: {clean}")
}

fn read_text_response(resp: Response<ureq::Body>, url: &str) -> Result<(u16, String), String> {
    let status = resp.status().as_u16();
    if status >= 400 {
        let text = read_text_bounded(resp, 64 * 1024).unwrap_or_default();
        let clean = sanitize_http_error_text(&text);
        return Err(format!("HTTP {status} from {url}: {clean}"));
    }
    let text = read_text_bounded(resp, MAX_RESPONSE_BYTES)?;
    Ok((status, text))
}

/// Fetch a public HTTPS URL with manual, allowlist-validated redirect following.
/// Pair with `build_agent(0)` for SSRF-safe DNS resolution.
pub fn get_text_safe(
    agent: &ureq::Agent,
    url: &str,
    allowed_hosts: &[&str],
    max_redirects: usize,
) -> Result<(u16, String), String> {
    let mut current = validate_public_https_url(url, allowed_hosts)?;
    let mut hops = 0usize;

    loop {
        let resp = agent
            .get(current.as_str())
            .config()
            .max_redirects(0)
            .proxy(None)
            .http_status_as_error(false)
            .build()
            .call()
            .map_err(|err| transport_error(current.as_str(), err))?;
        let status = resp.status().as_u16();
        if !is_redirect_status(status) {
            return read_text_response(resp, current.as_str());
        }
        if hops >= max_redirects {
            return Err(format!(
                "exceeded max redirects ({max_redirects}) fetching {current}"
            ));
        }
        let location = resp
            .headers()
            .get(header::LOCATION)
            .and_then(|value| value.to_str().ok())
            .ok_or_else(|| {
                format!("HTTP {status} redirect from {current} missing Location header")
            })?;
        current = resolve_redirect_hop(&current, location, allowed_hosts)?;
        hops += 1;
    }
}

/// Fetch a URL and parse its body as JSON.
pub fn get_json(agent: &ureq::Agent, url: &str) -> Result<serde_json::Value, String> {
    let (status, text) = get_text(agent, url)?;
    if !(200..300).contains(&status) {
        return Err(format!("unexpected HTTP {status} from {url}"));
    }
    serde_json::from_str(&text).map_err(|e| format!("invalid JSON from {url}: {e}"))
}

/// Fetch a public HTTPS URL with validated redirects and parse its body as JSON.
pub fn get_json_safe(
    agent: &ureq::Agent,
    url: &str,
    allowed_hosts: &[&str],
    max_redirects: usize,
) -> Result<serde_json::Value, String> {
    let (status, text) = get_text_safe(agent, url, allowed_hosts, max_redirects)?;
    if !(200..300).contains(&status) {
        return Err(format!("unexpected HTTP {status} from {url}"));
    }
    serde_json::from_str(&text).map_err(|e| format!("invalid JSON from {url}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::thread;

    fn resolve_for_test(
        resolver: SafePublicResolver,
        target: &str,
    ) -> io::Result<ResolvedSocketAddrs> {
        let uri = format!("https://{target}").parse().expect("test URI");
        resolver
            .resolve(&uri, &Config::default(), NextTimeout::default())
            .map_err(|err| match err {
                ureq::Error::Io(err) => err,
                err => io::Error::other(err),
            })
    }

    #[test]
    fn rejects_non_https_remote_and_userinfo_urls() {
        assert!(validate_base_url("http://example.com").is_err());
        assert!(validate_base_url("ftp://example.com").is_err());
        let creds = ["user", ":", "pass", "@"].concat();
        assert!(validate_base_url(&format!("https://{creds}example.com")).is_err());
        assert!(validate_base_url("https://user@example.com").is_err());
        assert!(validate_base_url(&format!("http://{creds}127.0.0.1:8787")).is_err());
        assert!(validate_base_url("https://example.com:8443").is_err());
        assert!(validate_base_url("https://ai-agent-bridge.khaledwalid164.workers.dev").is_ok());
        assert!(validate_base_url("https://example.com:443/path").is_ok());
    }

    #[test]
    fn allows_loopback_http_and_https_for_local_testing() {
        assert!(validate_base_url("http://127.0.0.1:8787").is_ok());
        assert!(validate_base_url("http://localhost:3000/").is_ok());
        assert!(validate_base_url("http://[::1]:9000").is_ok());
        assert!(validate_base_url("https://localhost:8443").is_ok());
        assert!(validate_base_url("https://127.0.0.1:8443").is_ok());
        assert!(validate_base_url("https://[::1]:8443").is_ok());
    }

    #[test]
    fn blocks_ssrf_hostnames_and_private_ipv4_ipv6() {
        let blocked = [
            "https://localhost",
            "https://sub.localhost",
            "https://printer.local",
            "https://metadata.internal",
            "https://1.1.1.1.in-addr.arpa",
            "https://api.svc",
            "https://intranet.corp",
            "https://router.home",
            "https://nas.lan",
            "https://wiki.intranet",
            "https://127.0.0.1.nip.io",
            "https://nip.io",
            "https://127-0-0-1.sslip.io",
            "https://localtest.me",
            "https://app.lvh.me",
            "https://10.0.0.1.xip.io",
            "https://intranet-only",
            "https://0.0.0.0",
            "https://10.0.0.1",
            "https://127.0.0.1",
            "https://169.254.169.254",
            "https://172.16.0.1",
            "https://192.168.1.1",
            "https://100.64.0.1",
            "https://224.0.0.1",
            "https://240.0.0.1",
            "https://192.0.0.1",
            "https://192.0.2.1",
            "https://192.88.99.1",
            "https://198.18.0.1",
            "https://198.51.100.1",
            "https://203.0.113.1",
            "https://[::]",
            "https://[::1]",
            "https://[::ffff:127.0.0.1]",
            "https://[::ffff:169.254.169.254]",
            "https://[::127.0.0.1]",
            "https://[64:ff9b::127.0.0.1]",
            "https://[64:ff9b:1::1]",
            "https://[100::1]",
            "https://[2002:7f00:0001::]",
            "https://[0:0:0:0:0:ffff:0:0]",
            "https://[::ffff:0:127.0.0.1]",
            "https://[fe80::5efe:127.0.0.1]",
            "https://[fc00::1]",
            "https://[fd00::1]",
            "https://[fe80::1]",
            "https://[fec0::1]",
            "https://[ff02::1]",
            "https://[2001:0::1]",
            "https://[2001:1::1]",
            "https://[2001:2::1]",
            "https://[2001:10::1]",
            "https://[2001:20::1]",
            "https://[2001:30::1]",
            "https://[2001:db8::1]",
            "https://[5f00::1]",
            "https://[3fff::1]",
        ];
        for url in blocked {
            assert!(
                assert_public_url(url).is_err(),
                "expected SSRF block for {url}"
            );
        }
        assert!(assert_public_url("https://[2606:4700:4700::1111]/").is_ok());
        assert!(assert_public_url("https://mynip.io/ok").is_ok());
    }

    #[test]
    fn enforces_host_allowlist_and_redirect_hop_validation() {
        let allowed = &["api.open-meteo.com", "export.arxiv.org", "arxiv.org"];
        assert!(
            validate_public_https_url("https://API.OPEN-METEO.COM./v1/forecast", allowed).is_ok()
        );
        assert!(validate_public_https_url("https://evil.example.com/", allowed).is_err());

        let rest_allowed = &["restcountries.com", ".restcountries.com"];
        assert!(
            validate_public_https_url(
                "https://files-03.restcountries.com/v3.1/name/Egypt",
                rest_allowed
            )
            .is_ok()
        );
        assert!(validate_public_https_url("https://evilrestcountries.com/", rest_allowed).is_err());
        assert!(
            validate_public_https_url("https://restcountries.com.evil.com/", rest_allowed).is_err()
        );

        let base = Url::parse("https://export.arxiv.org/api/query").expect("base");
        assert!(resolve_redirect_hop(&base, "/abs/2501.00001", allowed).is_ok());
        assert!(resolve_redirect_hop(&base, "https://arxiv.org/abs/2501.00001", allowed).is_ok());
        assert!(resolve_redirect_hop(&base, "http://arxiv.org/abs/2501.00001", allowed).is_err());
        assert!(resolve_redirect_hop(&base, "https://evil.example.com/steal", allowed).is_err());
        let creds = ["user", ":", "pw", "@"].concat();
        assert!(
            resolve_redirect_hop(&base, &format!("https://{creds}arxiv.org/abs/1"), allowed)
                .is_err()
        );
        assert!(resolve_redirect_hop(&base, "https://arxiv.org:8443/abs/1", allowed).is_err());
    }

    #[test]
    fn read_text_bounded_prechecks_content_length_and_sanitizes_errors() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let secret = ["sk", "-", &"z9y8".repeat(6)].concat();
        let body_secret = secret.clone();
        let server = thread::spawn(move || {
            for idx in 0..4 {
                let (mut stream, _) = listener.accept().expect("accept");
                let headers: Vec<_> = BufReader::new(&mut stream)
                    .lines()
                    .map(|line| line.expect("request header"))
                    .take_while(|line| !line.is_empty())
                    .collect();
                assert!(headers.iter().any(|line| {
                    line.split_once(':').is_some_and(|(name, value)| {
                        name.eq_ignore_ascii_case("user-agent") && value.trim() == USER_AGENT
                    })
                }));
                let response: String = match idx {
                    0 => "HTTP/1.1 200 OK\r\nContent-Length: 99999999\r\nConnection: close\r\n\r\nhi".into(),
                    1 => {
                        let payload = format!("fail\u{202e}\x07 {body_secret} {}", "أ".repeat(300));
                        format!(
                            "HTTP/1.1 500 Internal Server Error\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                            payload.len()
                        )
                    }
                    2 => "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n0\r\n\r\n".into(),
                    _ => "HTTP/1.1 302 Found\r\nLocation: /never-follow\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into(),
                };
                stream.write_all(response.as_bytes()).expect("response");
            }
        });

        let agent = build_agent(0);
        let url = format!("http://{addr}/test");
        let resp = agent.get(&url).call().expect("ok response");
        let err_cl = read_text_bounded(resp, 1024).unwrap_err();
        assert!(err_cl.contains("Content-Length 99999999 exceeds 1024"));

        let err_500 = get_text(&agent, &url).unwrap_err();
        assert!(err_500.contains("HTTP 500"));
        assert!(!err_500.contains(&secret));
        assert!(!err_500.contains('\u{202e}'));
        assert!(!err_500.contains('\x07'));
        assert!(err_500.contains("[API_KEY_REDACTED]"));
        let msg_part = err_500.split_once(": ").expect("prefix").1;
        assert!(msg_part.chars().count() <= 240);

        let response = agent.get(&url).call().expect("chunked response");
        assert_eq!(
            read_text_bounded(response, 4),
            Err("HTTP response exceeded 4 byte cap".into())
        );
        assert_eq!(get_text(&agent, &url), Ok((302, String::new())));

        server.join().expect("join");
    }

    #[test]
    fn validate_resolved_ip_and_safe_resolver_block_private_and_rebinding() {
        for blocked in [
            "127.0.0.1",
            "10.0.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "192.168.1.1",
            "::1",
            "fe80::1",
            "::ffff:127.0.0.1",
        ] {
            let ip: IpAddr = blocked.parse().expect("ip");
            assert!(
                validate_resolved_ip(ip).is_err(),
                "expected validate_resolved_ip to reject {blocked}"
            );
        }
        assert!(validate_resolved_ip("1.1.1.1".parse().expect("ip")).is_ok());
        assert!(validate_resolved_ip("2606:4700:4700::1111".parse().expect("ip")).is_ok());

        let strict = SafePublicResolver {
            allow_loopback: false,
        };
        for target in [
            "127.0.0.1:443",
            "[::1]:443",
            "169.254.169.254:80",
            "10.0.0.1:443",
        ] {
            let err = resolve_for_test(strict, target).unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
            assert!(err.to_string().contains("SSRF_BLOCKED"));
        }

        let dev = SafePublicResolver {
            allow_loopback: true,
        };
        assert!(resolve_for_test(dev, "127.0.0.1:443").is_ok());
        assert!(resolve_for_test(dev, "[::1]:443").is_ok());
        assert_eq!(
            resolve_for_test(dev, "169.254.169.254:80")
                .unwrap_err()
                .kind(),
            io::ErrorKind::PermissionDenied
        );
        // DNS rebinding: non-loopback hostname resolving to loopback or mixed private IP must fail.
        let rebind_err = dev
            .check_addrs(
                "evil.example.com",
                vec!["127.0.0.1:443".parse().expect("addr")],
            )
            .unwrap_err();
        assert_eq!(rebind_err.kind(), io::ErrorKind::PermissionDenied);
        assert!(rebind_err.to_string().contains("SSRF_BLOCKED"));

        let mixed_err = dev
            .check_addrs(
                "api.example.com",
                vec![
                    "1.1.1.1:443".parse().expect("addr"),
                    "10.0.0.1:443".parse().expect("addr"),
                ],
            )
            .unwrap_err();
        assert_eq!(mixed_err.kind(), io::ErrorKind::PermissionDenied);

        let hosts_tamper_err = dev
            .check_addrs(
                "localhost",
                vec!["169.254.169.254:80".parse().expect("addr")],
            )
            .unwrap_err();
        assert_eq!(hosts_tamper_err.kind(), io::ErrorKind::PermissionDenied);
    }

    #[test]
    fn checks_dns_answers_beyond_ureq_capacity() {
        let resolver = SafePublicResolver {
            allow_loopback: false,
        };
        let mut answers = vec!["1.1.1.1:443".parse().expect("public address"); 20];
        answers.push("[::1]:443".parse().expect("private address"));
        let err = resolver
            .check_addrs("api.example.com", answers)
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
    }

    #[test]
    fn agent_blocks_unapproved_loopback_on_each_request() {
        let agent = build_agent(0);
        for _ in 0..2 {
            let err = get_text(&agent, "http://127.0.0.2:80").unwrap_err();
            assert!(err.contains("SSRF_BLOCKED: resolved private IPv4 '127.0.0.2'"));
        }
    }
}
