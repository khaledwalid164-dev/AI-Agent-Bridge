use std::io::Read;
use std::time::Duration;
use url::Url;

const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const USER_AGENT: &str = concat!("bridge-rs/", env!("CARGO_PKG_VERSION"));

/// Validate that a base URL uses HTTPS, or HTTP exclusively on loopback hosts for local testing.
pub fn validate_base_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).map_err(|e| format!("invalid URL '{trimmed}': {e}"))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| format!("URL '{trimmed}' is missing a host"))?;

    let is_loopback = matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]");
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" if is_loopback => Ok(parsed),
        scheme => Err(format!(
            "rejected non-HTTPS URL scheme '{scheme}' for host '{host}' (only localhost/127.0.0.1 allow http)"
        )),
    }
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

/// Build an audited pure-Rust `ureq` agent with bounded timeouts.
pub fn build_agent(redirects: u32) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(8))
        .timeout_read(Duration::from_secs(15))
        .timeout_write(Duration::from_secs(10))
        .redirects(redirects)
        .user_agent(USER_AGENT)
        .build()
}

/// Read an HTTP response body into a UTF-8 string with a strict byte ceiling.
pub fn read_text_bounded(response: ureq::Response, max_bytes: usize) -> Result<String, String> {
    let limit = max_bytes.min(MAX_RESPONSE_BYTES);
    let mut buf = Vec::with_capacity(4096);
    let mut reader = response.into_reader().take((limit + 1) as u64);
    reader
        .read_to_end(&mut buf)
        .map_err(|e| format!("failed reading HTTP body: {e}"))?;
    if buf.len() > limit {
        return Err(format!("HTTP response exceeded {limit} byte cap"));
    }
    String::from_utf8(buf).map_err(|e| format!("HTTP response is not valid UTF-8: {e}"))
}

/// Fetch a URL and return `(status_code, body_text)`.
pub fn get_text(agent: &ureq::Agent, url: &str) -> Result<(u16, String), String> {
    match agent.get(url).call() {
        Ok(resp) => {
            let status = resp.status();
            let text = read_text_bounded(resp, MAX_RESPONSE_BYTES)?;
            Ok((status, text))
        }
        Err(ureq::Error::Status(status, resp)) => {
            let text = read_text_bounded(resp, 64 * 1024).unwrap_or_default();
            Err(format!("HTTP {status} from {url}: {text}"))
        }
        Err(ureq::Error::Transport(err)) => Err(format!("transport error fetching {url}: {err}")),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_https_remote_urls() {
        assert!(validate_base_url("http://example.com").is_err());
        assert!(validate_base_url("ftp://example.com").is_err());
        assert!(validate_base_url("https://ai-agent-bridge.khaledwalid164.workers.dev").is_ok());
    }

    #[test]
    fn allows_http_for_loopback_testing() {
        assert!(validate_base_url("http://127.0.0.1:8787").is_ok());
        assert!(validate_base_url("http://localhost:3000/").is_ok());
    }
}
