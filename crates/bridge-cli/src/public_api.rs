use crate::http::{assert_public_url, build_agent, get_json_safe, get_text_safe, is_bidi_control};
use clap::ValueEnum;
use serde::Serialize;
use serde_json::Value;
use url::Url;

const MAX_PUBLIC_API_REDIRECTS: usize = 3;

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum PublicApiProvider {
    Weather,
    Fx,
    Pubchem,
    Arxiv,
    Wiki,
    Hn,
    Openalex,
    Crossref,
    Define,
    Country,
}

#[derive(Debug, Serialize)]
pub struct PublicApiResponse {
    pub ok: bool,
    pub provider: String,
    pub query: String,
    pub summary: String,
    pub data: Value,
}

/// Strip Unicode bidi controls and unsafe control characters (preserving `\n` and `\t`).
pub fn strip_bidi_controls(input: &str) -> String {
    input
        .chars()
        .filter(|&c| !is_bidi_control(c) && (!c.is_control() || c == '\n' || c == '\t'))
        .collect()
}

/// Decode common XML character entities and numeric references in a single linear pass O(n).
pub fn decode_xml_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut pos = 0usize;
    while let Some(rel) = input[pos..].find('&') {
        let amp = pos + rel;
        out.push_str(&input[pos..amp]);
        let after_amp = amp + 1;
        let mut max_scan = (after_amp + 16).min(input.len());
        while max_scan > after_amp && !input.is_char_boundary(max_scan) {
            max_scan -= 1;
        }
        if let Some(semi_rel) = input[after_amp..max_scan].find(';') {
            let entity = &input[after_amp..after_amp + semi_rel];
            let decoded = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    u32::from_str_radix(&entity[2..], 16)
                        .ok()
                        .and_then(char::from_u32)
                }
                _ if entity.starts_with('#') => {
                    entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                }
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                pos = after_amp + semi_rel + 1;
                continue;
            }
        }
        out.push('&');
        pos = after_amp;
    }
    out.push_str(&input[pos..]);
    out
}

fn collapse_whitespace(input: &str) -> String {
    input.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn upgrade_arxiv_https(url: &str) -> String {
    let trimmed = url.trim();
    if trimmed.len() >= 17 && trimmed[..17].eq_ignore_ascii_case("http://arxiv.org/") {
        format!("https://arxiv.org/{}", &trimmed[17..])
    } else {
        trimmed.to_string()
    }
}

/// Return true if `raw` contains `.` / `..` path traversal segments or percent-encoded separators/dots.
pub fn has_path_traversal_segment(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") {
        return true;
    }
    raw.split(['/', '\\']).any(|seg| {
        let trimmed = seg.trim();
        trimmed == "." || trimmed == ".."
    })
}

fn reject_path_traversal(raw: &str, label: &str) -> Result<(), String> {
    if has_path_traversal_segment(raw) {
        return Err(format!(
            "invalid {label}: path traversal segments are rejected"
        ));
    }
    Ok(())
}

fn reject_single_segment_query(raw: &str, label: &str) -> Result<(), String> {
    reject_path_traversal(raw, label)?;
    if raw.contains('/')
        || raw.contains('\\')
        || raw.contains('?')
        || raw.contains('#')
        || raw.chars().any(char::is_control)
    {
        return Err(format!(
            "invalid {label}: slashes, query/fragment delimiters, and control chars are rejected"
        ));
    }
    Ok(())
}

/// Sanitize a Hacker News item URL to public HTTPS only (dropping `http:`, `javascript:`, userinfo, and private targets).
pub fn sanitize_hn_url(raw: &str) -> String {
    let cleaned = strip_bidi_controls(raw.trim());
    if cleaned.is_empty() {
        return String::new();
    }
    if assert_public_url(&cleaned).is_ok() {
        cleaned
    } else {
        String::new()
    }
}

/// Dispatch a `$0` keyless public API query using validated HTTPS allowlists and manual redirects.
pub fn query_public_api(
    provider: PublicApiProvider,
    query: &str,
) -> Result<PublicApiResponse, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err("query must not be empty".to_string());
    }
    reject_path_traversal(trimmed, "query")?;
    let agent = build_agent(0);

    match provider {
        PublicApiProvider::Weather => fetch_weather(&agent, trimmed),
        PublicApiProvider::Fx => fetch_fx(&agent, trimmed),
        PublicApiProvider::Pubchem => fetch_pubchem(&agent, trimmed),
        PublicApiProvider::Arxiv => fetch_arxiv(&agent, trimmed),
        PublicApiProvider::Wiki => fetch_wiki(&agent, trimmed),
        PublicApiProvider::Hn => fetch_hn(&agent, trimmed),
        PublicApiProvider::Openalex => fetch_openalex(&agent, trimmed),
        PublicApiProvider::Crossref => fetch_crossref(&agent, trimmed),
        PublicApiProvider::Define => fetch_define(&agent, trimmed),
        PublicApiProvider::Country => fetch_country(&agent, trimmed),
    }
}

fn fetch_weather(agent: &ureq::Agent, city: &str) -> Result<PublicApiResponse, String> {
    let mut geo_url =
        Url::parse("https://geocoding-api.open-meteo.com/v1/search").map_err(|e| e.to_string())?;
    geo_url
        .query_pairs_mut()
        .append_pair("name", city)
        .append_pair("count", "1")
        .append_pair("language", "en")
        .append_pair("format", "json");

    let geo_json = get_json_safe(
        agent,
        geo_url.as_str(),
        &["geocoding-api.open-meteo.com"],
        MAX_PUBLIC_API_REDIRECTS,
    )?;
    let first = geo_json
        .get("results")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .ok_or_else(|| format!("no location found for '{}'", strip_bidi_controls(city)))?;

    let lat = first
        .get("latitude")
        .and_then(Value::as_f64)
        .ok_or_else(|| "geocoding missing latitude".to_string())?;
    let lon = first
        .get("longitude")
        .and_then(Value::as_f64)
        .ok_or_else(|| "geocoding missing longitude".to_string())?;
    let name = first.get("name").and_then(Value::as_str).unwrap_or(city);
    let country = first.get("country").and_then(Value::as_str).unwrap_or("");

    let mut wx_url =
        Url::parse("https://api.open-meteo.com/v1/forecast").map_err(|e| e.to_string())?;
    wx_url
        .query_pairs_mut()
        .append_pair("latitude", &lat.to_string())
        .append_pair("longitude", &lon.to_string())
        .append_pair(
            "current",
            "temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code",
        )
        .append_pair("daily", "temperature_2m_max,temperature_2m_min")
        .append_pair("timezone", "auto")
        .append_pair("forecast_days", "1");

    let wx_json = get_json_safe(
        agent,
        wx_url.as_str(),
        &["api.open-meteo.com"],
        MAX_PUBLIC_API_REDIRECTS,
    )?;
    parse_weather_summary(name, country, &wx_json, city)
}

pub fn parse_weather_summary(
    name: &str,
    country: &str,
    wx: &Value,
    query: &str,
) -> Result<PublicApiResponse, String> {
    let current = wx
        .get("current")
        .ok_or_else(|| "weather response missing 'current'".to_string())?;
    let temp = current
        .get("temperature_2m")
        .and_then(Value::as_f64)
        .ok_or_else(|| "weather missing temperature_2m".to_string())?;
    let humidity = current
        .get("relative_humidity_2m")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let wind = current
        .get("wind_speed_10m")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);

    let clean_name = strip_bidi_controls(name);
    let clean_country = strip_bidi_controls(country);
    let loc = if clean_country.is_empty() {
        clean_name
    } else {
        format!("{clean_name}, {clean_country}")
    };
    let summary = strip_bidi_controls(&format!(
        "{loc}: {temp:.1}°C, humidity {humidity:.0}%, wind {wind:.1} km/h"
    ));

    Ok(PublicApiResponse {
        ok: true,
        provider: "weather".to_string(),
        query: strip_bidi_controls(query),
        summary,
        data: wx.clone(),
    })
}

/// Parse an FX conversion query, rejecting negative, zero, non-finite, or malformed amounts.
pub fn parse_fx_query(query: &str) -> Result<(f64, String, Option<String>), String> {
    let cleaned = query.replace("->", " ").replace('/', " ");
    let mut amount: Option<f64> = None;
    let mut currencies: Vec<String> = Vec::new();

    for tok in cleaned.split_whitespace() {
        if tok.eq_ignore_ascii_case("to") || tok.eq_ignore_ascii_case("in") {
            continue;
        }
        if matches!(
            tok.to_ascii_lowercase().as_str(),
            "nan" | "inf" | "infinity" | "-inf" | "+inf" | "-infinity" | "+infinity"
        ) {
            return Err(format!("invalid FX amount '{tok}'"));
        }
        if tok.len() == 3 && tok.chars().all(|c| c.is_ascii_alphabetic()) {
            currencies.push(tok.to_ascii_uppercase());
            continue;
        }
        if let Some((left, right)) = tok.split_once('-')
            && left.len() == 3
            && right.len() == 3
            && left.chars().all(|c| c.is_ascii_alphabetic())
            && right.chars().all(|c| c.is_ascii_alphabetic())
        {
            currencies.push(left.to_ascii_uppercase());
            currencies.push(right.to_ascii_uppercase());
            continue;
        }
        if let Ok(n) = tok.parse::<f64>() {
            if !n.is_finite() || n <= 0.0 {
                return Err(format!(
                    "FX amount must be a finite positive number, got '{tok}'"
                ));
            }
            if amount.is_some() {
                return Err("multiple FX amounts specified".to_string());
            }
            amount = Some(n);
            continue;
        }
        if tok
            .chars()
            .any(|c| c.is_ascii_digit() || matches!(c, '.' | '-' | '+'))
        {
            return Err(format!("invalid FX amount '{tok}'"));
        }
    }

    let base = currencies
        .first()
        .cloned()
        .unwrap_or_else(|| "USD".to_string());
    let target = currencies.get(1).cloned();
    Ok((amount.unwrap_or(1.0), base, target))
}

fn fetch_fx(agent: &ureq::Agent, query: &str) -> Result<PublicApiResponse, String> {
    let (amount, base, target) = parse_fx_query(query)?;
    let url = format!("https://open.er-api.com/v6/latest/{base}");
    let json = get_json_safe(agent, &url, &["open.er-api.com"], MAX_PUBLIC_API_REDIRECTS)?;
    parse_fx_summary(&json, amount, &base, target.as_deref(), query)
}

pub fn parse_fx_summary(
    json: &Value,
    amount: f64,
    base: &str,
    target: Option<&str>,
    query: &str,
) -> Result<PublicApiResponse, String> {
    if !amount.is_finite() || amount <= 0.0 {
        return Err("FX amount must be a finite positive number".to_string());
    }
    if json.get("result").and_then(Value::as_str) != Some("success") {
        return Err(format!("open.er-api.com returned non-success for {base}"));
    }
    let rates = json
        .get("rates")
        .and_then(Value::as_object)
        .ok_or_else(|| "FX response missing 'rates'".to_string())?;

    let clean_base = strip_bidi_controls(base);
    let summary = if let Some(tgt) = target {
        let clean_tgt = strip_bidi_controls(tgt);
        let rate = if clean_tgt.eq_ignore_ascii_case(&clean_base) {
            1.0
        } else {
            rates
                .get(tgt)
                .and_then(Value::as_f64)
                .ok_or_else(|| format!("target currency '{clean_tgt}' not found in rates"))?
        };
        if !rate.is_finite() || rate <= 0.0 {
            return Err(format!(
                "FX rate for '{clean_tgt}' must be finite and positive"
            ));
        }
        let converted = amount * rate;
        if !converted.is_finite() {
            return Err("FX conversion overflowed to a non-finite number".to_string());
        }
        format!("{amount:.2} {clean_base} = {converted:.4} {clean_tgt} (rate {rate:.4})")
    } else {
        let defaults = ["EGP", "EUR", "GBP", "SAR", "AED", "JPY"];
        let pairs: Vec<String> = defaults
            .iter()
            .filter(|c| **c != base)
            .filter_map(|c| {
                rates
                    .get(*c)
                    .and_then(Value::as_f64)
                    .filter(|r| r.is_finite() && *r > 0.0)
                    .map(|r| format!("{c}={r:.4}"))
            })
            .collect();
        format!("1 {clean_base}: {}", pairs.join(", "))
    };

    Ok(PublicApiResponse {
        ok: true,
        provider: "fx".to_string(),
        query: strip_bidi_controls(query),
        summary: strip_bidi_controls(&summary),
        data: json.clone(),
    })
}

fn fetch_pubchem(agent: &ureq::Agent, compound: &str) -> Result<PublicApiResponse, String> {
    let mut url = Url::parse("https://pubchem.ncbi.nlm.nih.gov/").map_err(|e| e.to_string())?;
    {
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| "cannot modify PubChem URL path".to_string())?;
        segs.extend([
            "rest",
            "pug",
            "compound",
            "name",
            compound,
            "property",
            "MolecularFormula,MolecularWeight,IUPACName,CanonicalSMILES",
            "JSON",
        ]);
    }
    let json = get_json_safe(
        agent,
        url.as_str(),
        &["pubchem.ncbi.nlm.nih.gov"],
        MAX_PUBLIC_API_REDIRECTS,
    )?;
    parse_pubchem_summary(&json, compound)
}

pub fn parse_pubchem_summary(json: &Value, query: &str) -> Result<PublicApiResponse, String> {
    let prop = json
        .get("PropertyTable")
        .and_then(|pt| pt.get("Properties"))
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .ok_or_else(|| {
            format!(
                "PubChem returned no properties for '{}'",
                strip_bidi_controls(query)
            )
        })?;

    let cid = prop.get("CID").and_then(Value::as_u64).unwrap_or(0);
    let formula = strip_bidi_controls(
        prop.get("MolecularFormula")
            .and_then(Value::as_str)
            .unwrap_or("?"),
    );
    let weight = strip_bidi_controls(
        &prop
            .get("MolecularWeight")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .or_else(|| {
                prop.get("MolecularWeight")
                    .and_then(Value::as_f64)
                    .map(|w| format!("{w:.2}"))
            })
            .unwrap_or_else(|| "?".to_string()),
    );
    let iupac = strip_bidi_controls(prop.get("IUPACName").and_then(Value::as_str).unwrap_or(""));

    let summary = format!("CID {cid} | {formula} | MW {weight} g/mol | {iupac}");
    Ok(PublicApiResponse {
        ok: true,
        provider: "pubchem".to_string(),
        query: strip_bidi_controls(query),
        summary,
        data: prop.clone(),
    })
}

fn fetch_arxiv(agent: &ureq::Agent, query: &str) -> Result<PublicApiResponse, String> {
    let mut url = Url::parse("https://export.arxiv.org/api/query").map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("search_query", &format!("all:{query}"))
        .append_pair("start", "0")
        .append_pair("max_results", "5");

    let (status, xml) = get_text_safe(
        agent,
        url.as_str(),
        &["export.arxiv.org", "arxiv.org"],
        MAX_PUBLIC_API_REDIRECTS,
    )?;
    if !(200..300).contains(&status) {
        return Err(format!("arXiv returned HTTP {status}"));
    }
    parse_arxiv_atom(&xml, query)
}

/// Parse arXiv Atom XML entries in linear time O(n), supporting tag attributes, entity decoding, and HTTPS upgrades.
pub fn parse_arxiv_atom(xml: &str, query: &str) -> Result<PublicApiResponse, String> {
    let mut entries = Vec::new();
    let mut cursor = 0usize;
    let bytes = xml.as_bytes();

    while let Some(rel_start) = xml[cursor..].find("<entry") {
        let open_pos = cursor + rel_start;
        let after_name = open_pos + "<entry".len();
        if !matches!(
            bytes.get(after_name).copied(),
            Some(b'>' | b' ' | b'\t' | b'\n' | b'\r')
        ) {
            cursor = after_name;
            continue;
        }
        let Some(open_end_rel) = find_xml_tag_close(&xml[after_name..]) else {
            break;
        };
        let entry_start = after_name + open_end_rel + 1;
        let Some(rel_end) = xml[entry_start..].find("</entry>") else {
            break;
        };
        let block = &xml[entry_start..entry_start + rel_end];
        let title = strip_bidi_controls(&collapse_whitespace(
            &extract_xml_tag(block, "title").unwrap_or_default(),
        ));
        let id_raw = strip_bidi_controls(extract_xml_tag(block, "id").unwrap_or_default().trim());
        let id = upgrade_arxiv_https(&id_raw);
        let published = strip_bidi_controls(
            extract_xml_tag(block, "published")
                .unwrap_or_default()
                .trim(),
        );

        entries.push(serde_json::json!({
            "title": title,
            "id": id,
            "published": published,
        }));
        cursor = entry_start + rel_end + "</entry>".len();
        if entries.len() >= 5 {
            break;
        }
    }

    let clean_query = strip_bidi_controls(query);
    let summary = if entries.is_empty() {
        format!("No arXiv papers found for '{clean_query}'")
    } else {
        entries
            .iter()
            .enumerate()
            .map(|(i, e)| {
                let title = e.get("title").and_then(Value::as_str).unwrap_or("");
                let id = e.get("id").and_then(Value::as_str).unwrap_or("");
                format!("{}. {} ({})", i + 1, title, id)
            })
            .collect::<Vec<_>>()
            .join("\n")
    };

    Ok(PublicApiResponse {
        ok: true,
        provider: "arxiv".to_string(),
        query: clean_query,
        summary,
        data: Value::Array(entries),
    })
}

fn find_xml_tag_close(s: &str) -> Option<usize> {
    let mut quote: Option<u8> = None;
    for (idx, b) in s.bytes().enumerate() {
        match quote {
            Some(q) if b == q => quote = None,
            Some(_) => {}
            None if b == b'"' || b == b'\'' => quote = Some(b),
            None if b == b'>' => return Some(idx),
            None => {}
        }
    }
    None
}

fn extract_xml_tag(xml: &str, tag: &str) -> Option<String> {
    let open_prefix = format!("<{tag}");
    let close = format!("</{tag}>");
    let bytes = xml.as_bytes();
    let mut cursor = 0usize;

    while let Some(rel) = xml[cursor..].find(&open_prefix) {
        let start = cursor + rel;
        let after_name = start + open_prefix.len();
        if matches!(
            bytes.get(after_name).copied(),
            Some(b'>' | b' ' | b'\t' | b'\n' | b'\r' | b'/')
        ) {
            let tag_close_rel = find_xml_tag_close(&xml[after_name..])?;
            let content_start = after_name + tag_close_rel + 1;
            let raw_attrs = &xml[after_name..after_name + tag_close_rel];
            if raw_attrs.trim_end().ends_with('/') {
                cursor = content_start;
                continue;
            }
            let content_end = xml[content_start..].find(&close)?;
            return Some(decode_xml_entities(
                &xml[content_start..content_start + content_end],
            ));
        }
        cursor = after_name;
    }

    None
}

/// Parse Wikipedia language/topic query, supporting `ar:Topic`, `en:Topic`, `ar Topic`, and `en Topic`.
pub fn parse_wiki_query(query: &str) -> (&'static str, String) {
    let trimmed = query.trim();
    if let Some((prefix, rest)) = trimmed.split_once(':') {
        let p = prefix.trim();
        let topic = collapse_whitespace(rest);
        if (p.eq_ignore_ascii_case("ar") || p.eq_ignore_ascii_case("en")) && !topic.is_empty() {
            return (
                if p.eq_ignore_ascii_case("ar") {
                    "ar"
                } else {
                    "en"
                },
                topic,
            );
        }
    }
    if let Some((prefix, rest)) = trimmed.split_once(char::is_whitespace) {
        let topic = collapse_whitespace(rest);
        if (prefix.eq_ignore_ascii_case("ar") || prefix.eq_ignore_ascii_case("en"))
            && !topic.is_empty()
        {
            return (
                if prefix.eq_ignore_ascii_case("ar") {
                    "ar"
                } else {
                    "en"
                },
                topic,
            );
        }
    }
    ("en", collapse_whitespace(trimmed))
}

fn fetch_wiki(agent: &ureq::Agent, query: &str) -> Result<PublicApiResponse, String> {
    let (lang, topic) = parse_wiki_query(query);
    let slug = topic.replace(' ', "_");
    let host = if lang == "ar" {
        "ar.wikipedia.org"
    } else {
        "en.wikipedia.org"
    };
    let mut url = Url::parse(&format!("https://{host}/")).map_err(|e| e.to_string())?;
    {
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| "cannot build Wikipedia URL".to_string())?;
        segs.extend(["api", "rest_v1", "page", "summary", &slug]);
    }

    let json = get_json_safe(agent, url.as_str(), &[host], MAX_PUBLIC_API_REDIRECTS)?;
    parse_wiki_summary(&json, query)
}

pub fn parse_wiki_summary(json: &Value, query: &str) -> Result<PublicApiResponse, String> {
    let clean_query = strip_bidi_controls(query);
    let title = strip_bidi_controls(json.get("title").and_then(Value::as_str).unwrap_or(query));
    let extract = strip_bidi_controls(
        json.get("extract")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("Wikipedia summary missing 'extract' for '{clean_query}'"))?,
    );
    let summary = format!("{title}: {extract}");
    Ok(PublicApiResponse {
        ok: true,
        provider: "wiki".to_string(),
        query: clean_query,
        summary,
        data: json.clone(),
    })
}

/// Parse Hacker News feed and count query, capped at `1..=5` to match JS subrequest limits.
pub fn parse_hn_query(query: &str) -> (&'static str, usize) {
    let mut feed = "topstories";
    let mut limit = 5usize;
    for part in query.split([':', ' ']).filter(|s| !s.is_empty()) {
        if part.eq_ignore_ascii_case("new") {
            feed = "newstories";
        } else if part.eq_ignore_ascii_case("best") {
            feed = "beststories";
        } else if part.eq_ignore_ascii_case("top") {
            feed = "topstories";
        } else if let Ok(n) = part.parse::<usize>() {
            limit = n.clamp(1, 5);
        }
    }
    (feed, limit)
}

fn fetch_hn(agent: &ureq::Agent, query: &str) -> Result<PublicApiResponse, String> {
    let (feed, limit) = parse_hn_query(query);
    let ids_url = format!("https://hacker-news.firebaseio.com/v0/{feed}.json");
    let ids_json = get_json_safe(
        agent,
        &ids_url,
        &["hacker-news.firebaseio.com"],
        MAX_PUBLIC_API_REDIRECTS,
    )?;
    let ids = ids_json
        .as_array()
        .ok_or_else(|| "HN feed did not return an ID array".to_string())?;

    let mut items = Vec::new();
    for id_val in ids.iter().take(limit) {
        let Some(id) = id_val.as_u64() else { continue };
        let item_url = format!("https://hacker-news.firebaseio.com/v0/item/{id}.json");
        if let Ok(item) = get_json_safe(
            agent,
            &item_url,
            &["hacker-news.firebaseio.com"],
            MAX_PUBLIC_API_REDIRECTS,
        ) {
            items.push(item);
        }
    }

    parse_hn_items(&items, query)
}

pub fn parse_hn_items(items: &[Value], query: &str) -> Result<PublicApiResponse, String> {
    let summary = items
        .iter()
        .enumerate()
        .map(|(i, item)| {
            let title = strip_bidi_controls(
                item.get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("(no title)"),
            );
            let score = item.get("score").and_then(Value::as_u64).unwrap_or(0);
            let url = sanitize_hn_url(item.get("url").and_then(Value::as_str).unwrap_or(""));
            if url.is_empty() {
                format!("{}. [{} pts] {}", i + 1, score, title)
            } else {
                format!("{}. [{} pts] {} {}", i + 1, score, title, url)
            }
        })
        .collect::<Vec<_>>()
        .join("\n");

    Ok(PublicApiResponse {
        ok: true,
        provider: "hn".to_string(),
        query: strip_bidi_controls(query),
        summary,
        data: Value::Array(items.to_vec()),
    })
}

fn fetch_openalex(agent: &ureq::Agent, query: &str) -> Result<PublicApiResponse, String> {
    let mut url = Url::parse("https://api.openalex.org/works").map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("search", query)
        .append_pair("per-page", "3");
    let json = get_json_safe(
        agent,
        url.as_str(),
        &["api.openalex.org"],
        MAX_PUBLIC_API_REDIRECTS,
    )?;
    parse_openalex_summary(&json, query)
}

pub fn parse_openalex_summary(json: &Value, query: &str) -> Result<PublicApiResponse, String> {
    let results = json
        .get("results")
        .and_then(Value::as_array)
        .ok_or_else(|| "OpenAlex response missing 'results' array".to_string())?;

    let mut items = Vec::new();
    for work in results.iter().take(3) {
        let title = strip_bidi_controls(&collapse_whitespace(
            work.get("title")
                .and_then(Value::as_str)
                .unwrap_or("Untitled"),
        ));
        let year = work.get("publication_year").and_then(Value::as_i64);
        let citations = work
            .get("cited_by_count")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let doi_or_id = work
            .get("doi")
            .and_then(Value::as_str)
            .or_else(|| work.get("id").and_then(Value::as_str))
            .map(sanitize_hn_url)
            .unwrap_or_default();

        items.push(serde_json::json!({
            "title": title,
            "publication_year": year,
            "cited_by_count": citations,
            "doi": doi_or_id,
        }));
    }

    let clean_query = strip_bidi_controls(query);
    let summary = if items.is_empty() {
        format!("No OpenAlex papers found for '{clean_query}'")
    } else {
        items
            .iter()
            .enumerate()
            .map(|(i, item)| {
                let title = item
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("Untitled");
                let year = item
                    .get("publication_year")
                    .and_then(Value::as_i64)
                    .map(|y| y.to_string())
                    .unwrap_or_else(|| "n/a".to_string());
                let citations = item
                    .get("cited_by_count")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let doi = item.get("doi").and_then(Value::as_str).unwrap_or("");
                if doi.is_empty() {
                    format!("{}. {title} ({year}, {citations} citations)", i + 1)
                } else {
                    format!("{}. {title} ({year}, {citations} citations) — {doi}", i + 1)
                }
            })
            .collect::<Vec<_>>()
            .join("\n")
    };

    Ok(PublicApiResponse {
        ok: true,
        provider: "openalex".to_string(),
        query: clean_query,
        summary,
        data: Value::Array(items),
    })
}

fn fetch_crossref(agent: &ureq::Agent, query: &str) -> Result<PublicApiResponse, String> {
    let mut url = Url::parse("https://api.crossref.org/works").map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("query", query)
        .append_pair("rows", "3");
    let json = get_json_safe(
        agent,
        url.as_str(),
        &["api.crossref.org"],
        MAX_PUBLIC_API_REDIRECTS,
    )?;
    parse_crossref_summary(&json, query)
}

fn extract_crossref_year(item: &Value) -> Option<i64> {
    for key in [
        "issued",
        "published",
        "published-print",
        "published-online",
        "created",
    ] {
        if let Some(year) = item
            .get(key)
            .and_then(|v| v.get("date-parts"))
            .and_then(Value::as_array)
            .and_then(|parts| parts.first())
            .and_then(Value::as_array)
            .and_then(|row| row.first())
            .and_then(Value::as_i64)
        {
            return Some(year);
        }
    }
    None
}

fn extract_crossref_author(item: &Value) -> String {
    let Some(first) = item
        .get("author")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
    else {
        return String::new();
    };
    let given = first
        .get("given")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let family = first
        .get("family")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let name = first
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let combined = match (!given.is_empty(), !family.is_empty()) {
        (true, true) => format!("{given} {family}"),
        (false, true) => family.to_string(),
        (true, false) => given.to_string(),
        (false, false) => name.to_string(),
    };
    strip_bidi_controls(&collapse_whitespace(&combined))
}

pub fn parse_crossref_summary(json: &Value, query: &str) -> Result<PublicApiResponse, String> {
    let raw_items = json
        .get("message")
        .and_then(|m| m.get("items"))
        .and_then(Value::as_array)
        .ok_or_else(|| "Crossref response missing 'message.items' array".to_string())?;

    let mut items = Vec::new();
    for entry in raw_items.iter().take(3) {
        let title_raw = entry
            .get("title")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(Value::as_str)
            .or_else(|| entry.get("title").and_then(Value::as_str))
            .unwrap_or("Untitled");
        let title = strip_bidi_controls(&collapse_whitespace(title_raw));
        let year = extract_crossref_year(entry);
        let author = extract_crossref_author(entry);
        let doi_raw = entry
            .get("DOI")
            .and_then(Value::as_str)
            .map(|s| strip_bidi_controls(s.trim()))
            .unwrap_or_default();
        let doi_url = if !doi_raw.is_empty() && doi_raw.starts_with("10.") {
            sanitize_hn_url(&format!("https://doi.org/{doi_raw}"))
        } else {
            entry
                .get("URL")
                .and_then(Value::as_str)
                .map(sanitize_hn_url)
                .unwrap_or_default()
        };

        items.push(serde_json::json!({
            "title": title,
            "year": year,
            "author": author,
            "doi": doi_raw,
            "url": doi_url,
        }));
    }

    let clean_query = strip_bidi_controls(query);
    let summary = if items.is_empty() {
        format!("No Crossref DOI hits found for '{clean_query}'")
    } else {
        items
            .iter()
            .enumerate()
            .map(|(i, item)| {
                let title = item
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("Untitled");
                let year = item
                    .get("year")
                    .and_then(Value::as_i64)
                    .map(|y| y.to_string())
                    .unwrap_or_else(|| "n/a".to_string());
                let author = item.get("author").and_then(Value::as_str).unwrap_or("");
                let doi = item.get("doi").and_then(Value::as_str).unwrap_or("");
                let meta = match (!author.is_empty(), !doi.is_empty()) {
                    (true, true) => format!("{author}, {year} — DOI:{doi}"),
                    (false, true) => format!("{year} — DOI:{doi}"),
                    (true, false) => format!("{author}, {year}"),
                    (false, false) => year,
                };
                format!("{}. {title} ({meta})", i + 1)
            })
            .collect::<Vec<_>>()
            .join("\n")
    };

    Ok(PublicApiResponse {
        ok: true,
        provider: "crossref".to_string(),
        query: clean_query,
        summary,
        data: Value::Array(items),
    })
}

fn fetch_define(agent: &ureq::Agent, word: &str) -> Result<PublicApiResponse, String> {
    let trimmed = word.trim();
    reject_single_segment_query(trimmed, "define word")?;
    let mut url = Url::parse("https://api.dictionaryapi.dev/").map_err(|e| e.to_string())?;
    {
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| "cannot build dictionaryapi URL".to_string())?;
        segs.extend(["api", "v2", "entries", "en", trimmed]);
    }
    let json = get_json_safe(
        agent,
        url.as_str(),
        &["api.dictionaryapi.dev"],
        MAX_PUBLIC_API_REDIRECTS,
    )?;
    parse_define_summary(&json, trimmed)
}

pub fn parse_define_summary(json: &Value, query: &str) -> Result<PublicApiResponse, String> {
    let clean_query = strip_bidi_controls(query);
    let entry = json
        .as_array()
        .and_then(|arr| arr.first())
        .ok_or_else(|| format!("No dictionary entry found for '{clean_query}'"))?;

    let word = strip_bidi_controls(entry.get("word").and_then(Value::as_str).unwrap_or(query));
    let phonetic = entry
        .get("phonetic")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            entry
                .get("phonetics")
                .and_then(Value::as_array)
                .and_then(|arr| {
                    arr.iter()
                        .filter_map(|p| p.get("text").and_then(Value::as_str))
                        .find(|s| !s.trim().is_empty())
                })
        })
        .map(|s| strip_bidi_controls(s.trim()))
        .unwrap_or_default();

    let mut definitions = Vec::new();
    if let Some(meanings) = entry.get("meanings").and_then(Value::as_array) {
        for meaning in meanings {
            let pos = strip_bidi_controls(
                meaning
                    .get("partOfSpeech")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
            );
            if let Some(defs) = meaning.get("definitions").and_then(Value::as_array) {
                for def_obj in defs.iter().take(2) {
                    if let Some(def_text) = def_obj.get("definition").and_then(Value::as_str) {
                        let clean_def = strip_bidi_controls(&collapse_whitespace(def_text));
                        if !clean_def.is_empty() {
                            definitions.push(serde_json::json!({
                                "part_of_speech": pos,
                                "definition": clean_def,
                            }));
                            if definitions.len() >= 3 {
                                break;
                            }
                        }
                    }
                }
            }
            if definitions.len() >= 3 {
                break;
            }
        }
    }

    let header = if phonetic.is_empty() {
        word.clone()
    } else {
        format!("{word} [{phonetic}]")
    };
    let lines = definitions
        .iter()
        .map(|d| {
            let pos = d
                .get("part_of_speech")
                .and_then(Value::as_str)
                .unwrap_or("");
            let def = d.get("definition").and_then(Value::as_str).unwrap_or("");
            if pos.is_empty() {
                format!("- {def}")
            } else {
                format!("- ({pos}) {def}")
            }
        })
        .collect::<Vec<_>>();
    let mut parts = vec![header];
    parts.extend(lines);

    Ok(PublicApiResponse {
        ok: true,
        provider: "define".to_string(),
        query: clean_query,
        summary: parts.join("\n"),
        data: serde_json::json!({
            "word": word,
            "phonetic": phonetic,
            "definitions": definitions,
        }),
    })
}

fn fetch_country(agent: &ureq::Agent, country: &str) -> Result<PublicApiResponse, String> {
    let trimmed = country.trim();
    reject_single_segment_query(trimmed, "country name")?;
    let mut url = Url::parse("https://restcountries.com/").map_err(|e| e.to_string())?;
    {
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| "cannot build restcountries URL".to_string())?;
        segs.extend(["v3.1", "name", trimmed]);
    }
    url.query_pairs_mut()
        .append_pair("fields", "name,capital,region,population,currencies");

    let rc_res = get_json_safe(
        agent,
        url.as_str(),
        &["restcountries.com", ".restcountries.com"],
        MAX_PUBLIC_API_REDIRECTS,
    )
    .and_then(|json| {
        if json.get("success").and_then(Value::as_bool) == Some(false) {
            Err("RestCountries returned success=false".to_string())
        } else {
            parse_country_summary(&json, trimmed)
        }
    });

    match rc_res {
        Ok(resp) => Ok(resp),
        Err(_) => {
            let wb_json = get_json_safe(
                agent,
                "https://api.worldbank.org/v2/country?format=json&per_page=300",
                &["api.worldbank.org"],
                MAX_PUBLIC_API_REDIRECTS,
            )?;
            parse_worldbank_country_summary(&wb_json, trimmed)
        }
    }
}

/// Parse a World Bank v2 country list JSON payload, matching `name`, `iso2Code`, or `id` (case-insensitive).
pub fn parse_worldbank_country_summary(
    json: &Value,
    query: &str,
) -> Result<PublicApiResponse, String> {
    let clean_query = strip_bidi_controls(query.trim());
    let needle = clean_query.to_ascii_lowercase();
    if needle.is_empty() {
        return Err("query must not be empty".to_string());
    }
    let entries = json
        .as_array()
        .and_then(|arr| arr.get(1))
        .and_then(Value::as_array)
        .ok_or_else(|| format!("No country data found for '{clean_query}'"))?;

    let is_real_country = |e: &Value| {
        let reg_id = e
            .get("region")
            .and_then(|r| r.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let cap = e
            .get("capitalCity")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        reg_id != "NA" || !cap.is_empty()
    };

    let matched = entries
        .iter()
        .find(|e| {
            let name = e
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let iso2 = e
                .get("iso2Code")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let id = e
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            iso2 == needle || id == needle || name == needle
        })
        .or_else(|| {
            entries.iter().find(|e| {
                is_real_country(e)
                    && e.get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase()
                        .starts_with(&needle)
            })
        })
        .or_else(|| {
            entries.iter().find(|e| {
                is_real_country(e)
                    && e.get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase()
                        .contains(&needle)
            })
        })
        .or_else(|| {
            entries.iter().find(|e| {
                e.get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_ascii_lowercase()
                    .contains(&needle)
            })
        })
        .ok_or_else(|| format!("No country data found for '{clean_query}'"))?;

    let name = strip_bidi_controls(
        matched
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(&clean_query)
            .trim(),
    );
    let iso2 = strip_bidi_controls(
        matched
            .get("iso2Code")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim(),
    );
    let id = strip_bidi_controls(
        matched
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim(),
    );
    let capital = strip_bidi_controls(
        matched
            .get("capitalCity")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("N/A"),
    );
    let region = strip_bidi_controls(
        matched
            .get("region")
            .and_then(|r| r.get("value"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("N/A"),
    );
    let income_level = strip_bidi_controls(
        matched
            .get("incomeLevel")
            .and_then(|r| r.get("value"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("N/A"),
    );

    let code_label = match (!iso2.is_empty(), !id.is_empty()) {
        (true, true) => format!(" ({iso2}/{id})"),
        (true, false) => format!(" ({iso2})"),
        (false, true) => format!(" ({id})"),
        (false, false) => String::new(),
    };
    let summary = format!(
        "{name}{code_label} | Capital: {capital} | Region: {region} | Income: {income_level}"
    );

    Ok(PublicApiResponse {
        ok: true,
        provider: "country".to_string(),
        query: clean_query,
        summary,
        data: serde_json::json!({
            "source": "worldbank",
            "name": name,
            "iso2Code": iso2,
            "id": id,
            "capital": capital,
            "region": region,
            "incomeLevel": income_level,
        }),
    })
}

pub fn parse_country_summary(json: &Value, query: &str) -> Result<PublicApiResponse, String> {
    let clean_query = strip_bidi_controls(query);
    let entry = json
        .as_array()
        .and_then(|arr| arr.first())
        .ok_or_else(|| format!("No country data found for '{clean_query}'"))?;

    let name = strip_bidi_controls(
        entry
            .get("name")
            .and_then(|n| n.get("common").or_else(|| n.get("official")))
            .and_then(Value::as_str)
            .unwrap_or(query),
    );
    let capital = strip_bidi_controls(
        entry
            .get("capital")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(Value::as_str)
            .unwrap_or("N/A"),
    );
    let region = strip_bidi_controls(entry.get("region").and_then(Value::as_str).unwrap_or("N/A"));
    let population = entry.get("population").and_then(Value::as_u64).unwrap_or(0);
    let currencies: Vec<String> = entry
        .get("currencies")
        .and_then(Value::as_object)
        .map(|map| {
            let mut list: Vec<String> = map
                .iter()
                .map(|(code, meta)| {
                    let clean_code = strip_bidi_controls(code);
                    match meta.get("name").and_then(Value::as_str) {
                        Some(cname) if !cname.trim().is_empty() => {
                            format!("{clean_code} ({})", strip_bidi_controls(cname.trim()))
                        }
                        _ => clean_code,
                    }
                })
                .collect();
            list.sort();
            list
        })
        .unwrap_or_default();

    let currencies_text = if currencies.is_empty() {
        "N/A".to_string()
    } else {
        currencies.join(", ")
    };
    let summary = format!(
        "{name} | Capital: {capital} | Region: {region} | Population: {population} | Currencies: {currencies_text}"
    );

    Ok(PublicApiResponse {
        ok: true,
        provider: "country".to_string(),
        query: clean_query,
        summary,
        data: serde_json::json!({
            "name": name,
            "capital": capital,
            "region": region,
            "population": population,
            "currencies": currencies,
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_weather_fixture_and_strips_bidi() {
        let wx = json!({
            "current": {
                "temperature_2m": 24.5,
                "relative_humidity_2m": 52,
                "wind_speed_10m": 11.2
            }
        });
        let res = parse_weather_summary("Cairo\u{202e}", "Egypt\x07", &wx, "Cairo\u{200f}")
            .expect("weather");
        assert!(res.summary.contains("Cairo, Egypt"));
        assert!(res.summary.contains("24.5°C"));
        assert!(!res.summary.contains('\u{202e}'));
        assert!(!res.summary.contains('\x07'));
        assert!(!res.query.contains('\u{200f}'));
    }

    #[test]
    fn parses_fx_fixture_validates_amounts_and_handles_same_currency() {
        let fx = json!({
            "result": "success",
            "rates": { "EGP": 49.5, "EUR": 0.92, "GBP": 0.79, "SAR": 3.75, "AED": 3.67, "JPY": 150.0 }
        });
        let (amt, base, tgt) = parse_fx_query("100 USD to EGP").expect("valid fx");
        let res = parse_fx_summary(&fx, amt, &base, tgt.as_deref(), "100 USD to EGP").expect("fx");
        assert!(res.summary.contains("4950.0000 EGP"));

        let (amt2, base2, tgt2) = parse_fx_query("100 USD->EGP").expect("arrow fx");
        assert_eq!(
            (amt2, base2.as_str(), tgt2.as_deref()),
            (100.0, "USD", Some("EGP"))
        );

        let (amt3, base3, tgt3) = parse_fx_query("50 USD/EGP").expect("slash fx");
        assert_eq!(
            (amt3, base3.as_str(), tgt3.as_deref()),
            (50.0, "USD", Some("EGP"))
        );

        let (amt_self, base_self, tgt_self) = parse_fx_query("100 USD to USD").expect("same fx");
        let self_res = parse_fx_summary(
            &fx,
            amt_self,
            &base_self,
            tgt_self.as_deref(),
            "100 USD to USD",
        )
        .expect("same currency");
        assert!(self_res.summary.contains("100.0000 USD (rate 1.0000)"));

        for bad in [
            "-100 USD to EGP",
            "0 USD to EGP",
            "NaN USD to EGP",
            "inf USD to EGP",
            "12.3.4 USD to EGP",
            "100x USD to EGP",
        ] {
            assert!(parse_fx_query(bad).is_err(), "expected error for '{bad}'");
        }
    }

    #[test]
    fn parses_pubchem_fixture() {
        let doc = json!({
            "PropertyTable": {
                "Properties": [{
                    "CID": 2244,
                    "MolecularFormula": "C9H8O4",
                    "MolecularWeight": "180.16",
                    "IUPACName": "2-acetyloxybenzoic\u{2066} acid"
                }]
            }
        });
        let res = parse_pubchem_summary(&doc, "aspirin").expect("pubchem");
        assert!(res.summary.contains("C9H8O4"));
        assert!(res.summary.contains("2244"));
        assert!(!res.summary.contains('\u{2066}'));
    }

    #[test]
    fn parses_arxiv_atom_attributes_entities_and_upgrades_https() {
        let atom = r#"<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry xml:lang="en">
    <id>http://arxiv.org/abs/2501.00001v1</id>
    <published>2025-01-01T00:00:00Z</published>
    <title type="html">Linear &amp; Safe Guardrails &#x2014; O&#39;Neill&#39;s &lt;Test&gt;\u{202e}</title>
  </entry>
</feed>"#
            .replace("\\u{202e}", "\u{202e}");
        let res = parse_arxiv_atom(&atom, "guardrails").expect("arxiv");
        assert!(
            res.summary
                .contains("Linear & Safe Guardrails — O'Neill's <Test>")
        );
        assert!(res.summary.contains("https://arxiv.org/abs/2501.00001v1"));
        assert!(!res.summary.contains("http://arxiv.org/"));
        assert!(!res.summary.contains('\u{202e}'));
    }

    #[test]
    fn parses_wiki_and_hn_hardening() {
        let (lang1, topic1) = parse_wiki_query("ar:القاهرة");
        assert_eq!((lang1, topic1.as_str()), ("ar", "القاهرة"));

        let (lang2, topic2) = parse_wiki_query("ar   الذكاء   الاصطناعي");
        assert_eq!((lang2, topic2.as_str()), ("ar", "الذكاء الاصطناعي"));

        let (lang3, topic3) = parse_wiki_query("en   Rust   Language");
        assert_eq!((lang3, topic3.as_str()), ("en", "Rust Language"));

        let wiki = json!({ "title": "Rust", "extract": "Systems\u{202e} programming language." });
        let wres = parse_wiki_summary(&wiki, "Rust").expect("wiki");
        assert!(wres.summary.contains("Systems programming language."));
        assert!(!wres.summary.contains('\u{202e}'));

        assert_eq!(parse_hn_query("top:99"), ("topstories", 5));
        assert_eq!(parse_hn_query("new 0"), ("newstories", 1));
        assert_eq!(parse_hn_query("best:3"), ("beststories", 3));

        let hn = vec![
            json!({ "title": "Valid", "score": 99, "url": "https://example.com/post" }),
            json!({ "title": "JS XSS", "score": 10, "url": "javascript:alert(1)" }),
            json!({ "title": "Plain HTTP", "score": 5, "url": "http://example.com/insecure" }),
            json!({ "title": "Userinfo", "score": 2, "url": "https://u:p@example.com/a" }),
        ];
        let hres = parse_hn_items(&hn, "top:4").expect("hn");
        assert!(hres.summary.contains("https://example.com/post"));
        assert!(!hres.summary.contains("javascript:"));
        assert!(!hres.summary.contains("http://example.com"));
        assert!(!hres.summary.contains("u:p@"));
    }

    #[test]
    fn rejects_path_traversal_and_fx_non_finite_overflow() {
        for bad in [
            ".",
            "..",
            "../secret",
            "a/../b",
            "foo/./bar",
            "..\\etc",
            "%2e%2e/x",
        ] {
            assert!(
                has_path_traversal_segment(bad),
                "expected traversal rejection for '{bad}'"
            );
            assert!(query_public_api(PublicApiProvider::Wiki, bad).is_err());
        }
        assert!(!has_path_traversal_segment("Node.js"));
        assert!(!has_path_traversal_segment("100 USD to EGP"));
        assert!(reject_single_segment_query("hello/world", "define word").is_err());
        assert!(reject_single_segment_query("entropy", "define word").is_ok());

        let fx = json!({
            "result": "success",
            "rates": { "EGP": 1e10 }
        });
        assert!(parse_fx_summary(&fx, 1e305, "USD", Some("EGP"), "1e305 USD to EGP").is_err());
    }

    #[test]
    fn extract_xml_tag_handles_quoted_gt_attributes_self_closing_and_entities() {
        let xml = r#"<doc><item/><item lang="en" note="a > b">A &amp; B &lt;C&gt; &quot;D&quot; &#39;E&#39; &apos;F&apos;</item></doc>"#;
        assert_eq!(
            extract_xml_tag(xml, "item").as_deref(),
            Some(r#"A & B <C> "D" 'E' 'F'"#)
        );
        let decoded = decode_xml_entities("x &مرحبا بالعالم الطويل جدا جدا");
        assert_eq!(decoded, "x &مرحبا بالعالم الطويل جدا جدا");
    }

    #[test]
    fn parses_openalex_crossref_define_and_country_fixtures() {
        let oa = json!({
            "results": [
                {
                    "title": "Distillation Control\u{202e}",
                    "publication_year": 2024,
                    "cited_by_count": 42,
                    "doi": "https://doi.org/10.1000/test1"
                },
                {
                    "title": "Unsafe Link",
                    "publication_year": 2023,
                    "cited_by_count": 5,
                    "id": "javascript:alert(1)"
                }
            ]
        });
        let oa_res = parse_openalex_summary(&oa, "distillation").expect("openalex");
        assert!(
            oa_res
                .summary
                .contains("Distillation Control (2024, 42 citations)")
        );
        assert!(oa_res.summary.contains("https://doi.org/10.1000/test1"));
        assert!(!oa_res.summary.contains('\u{202e}'));
        assert!(!oa_res.summary.contains("javascript:"));

        let cr = json!({
            "message": {
                "items": [{
                    "title": ["Reactor\u{200f} Design"],
                    "issued": { "date-parts": [[2025, 1]] },
                    "author": [{ "given": "Ada", "family": "Lovelace" }],
                    "DOI": "10.1016/j.cej.2025.001"
                }]
            }
        });
        let cr_res = parse_crossref_summary(&cr, "reactor").expect("crossref");
        assert!(cr_res.summary.contains("Reactor Design"));
        assert!(cr_res.summary.contains("Ada Lovelace, 2025"));
        assert!(cr_res.summary.contains("DOI:10.1016/j.cej.2025.001"));
        assert!(!cr_res.summary.contains('\u{200f}'));

        let def = json!([{
            "word": "entropy",
            "phonetics": [{ "text": "/ˈɛntrəpi/" }],
            "meanings": [{
                "partOfSpeech": "noun",
                "definitions": [{ "definition": "A measure of disorder.\u{2066}" }]
            }]
        }]);
        let def_res = parse_define_summary(&def, "entropy").expect("define");
        assert!(def_res.summary.contains("entropy [/ˈɛntrəpi/]"));
        assert!(def_res.summary.contains("(noun) A measure of disorder."));
        assert!(!def_res.summary.contains('\u{2066}'));

        let country = json!([{
            "name": { "common": "Egypt\u{202e}" },
            "capital": ["Cairo"],
            "region": "Africa",
            "population": 110000000,
            "currencies": { "EGP": { "name": "Egyptian pound" } }
        }]);
        let c_res = parse_country_summary(&country, "Egypt").expect("country");
        assert!(
            c_res
                .summary
                .contains("Egypt | Capital: Cairo | Region: Africa | Population: 110000000")
        );
        assert!(c_res.summary.contains("EGP (Egyptian pound)"));
        assert!(!c_res.summary.contains('\u{202e}'));

        let deprecated = json!({
            "success": false,
            "errors": [{ "code": "countries.version_deprecated" }]
        });
        assert!(parse_country_summary(&deprecated, "Egypt").is_err());

        let wb = json!([
            { "page": 1, "pages": 1, "per_page": "300", "total": 3 },
            [
                {
                    "id": "MEA",
                    "iso2Code": "ZQ",
                    "name": "Middle East & North Africa (Egypt aggregate)",
                    "region": { "id": "NA", "value": "Aggregates" },
                    "incomeLevel": { "id": "NA", "value": "Aggregates" },
                    "capitalCity": ""
                },
                {
                    "id": "EGY",
                    "iso2Code": "EG",
                    "name": "Egypt, Arab Rep.\u{202e}",
                    "region": { "id": "MEA", "value": "Middle East & North Africa\x07" },
                    "incomeLevel": { "id": "LMC", "value": "Lower middle income" },
                    "capitalCity": "Cairo\u{200f}"
                },
                {
                    "id": "JPN",
                    "iso2Code": "JP",
                    "name": "Japan",
                    "region": { "id": "EAS", "value": "East Asia & Pacific" },
                    "incomeLevel": { "id": "HIC", "value": "High income" },
                    "capitalCity": "Tokyo"
                }
            ]
        ]);
        let wb_egy = parse_worldbank_country_summary(&wb, "Egypt").expect("wb Egypt");
        assert!(wb_egy.ok);
        assert_eq!(wb_egy.data["source"], "worldbank");
        assert_eq!(wb_egy.data["iso2Code"], "EG");
        assert_eq!(wb_egy.data["id"], "EGY");
        assert_eq!(wb_egy.data["capital"], "Cairo");
        assert_eq!(wb_egy.data["region"], "Middle East & North Africa");
        assert!(!wb_egy.summary.contains('\u{202e}'));
        assert!(!wb_egy.summary.contains('\u{200f}'));
        assert!(!wb_egy.summary.contains('\x07'));

        let wb_iso2 = parse_worldbank_country_summary(&wb, "jp").expect("wb iso2");
        assert_eq!(wb_iso2.data["name"], "Japan");
        let wb_iso3 = parse_worldbank_country_summary(&wb, "egy").expect("wb iso3");
        assert_eq!(wb_iso3.data["capital"], "Cairo");
        assert!(parse_worldbank_country_summary(&wb, "Atlantis").is_err());
        assert!(parse_worldbank_country_summary(&json!({}), "Egypt").is_err());
    }
}
