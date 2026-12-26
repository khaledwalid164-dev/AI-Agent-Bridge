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
        let max_scan = (after_amp + 16).min(input.len());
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
    let agent = build_agent(0);

    match provider {
        PublicApiProvider::Weather => fetch_weather(&agent, trimmed),
        PublicApiProvider::Fx => fetch_fx(&agent, trimmed),
        PublicApiProvider::Pubchem => fetch_pubchem(&agent, trimmed),
        PublicApiProvider::Arxiv => fetch_arxiv(&agent, trimmed),
        PublicApiProvider::Wiki => fetch_wiki(&agent, trimmed),
        PublicApiProvider::Hn => fetch_hn(&agent, trimmed),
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
        format!(
            "{amount:.2} {clean_base} = {:.4} {clean_tgt} (rate {rate:.4})",
            amount * rate
        )
    } else {
        let defaults = ["EGP", "EUR", "GBP", "SAR", "AED", "JPY"];
        let pairs: Vec<String> = defaults
            .iter()
            .filter(|c| **c != base)
            .filter_map(|c| {
                rates
                    .get(*c)
                    .and_then(Value::as_f64)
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
        let Some(open_end_rel) = xml[after_name..].find('>') else {
            break;
        };
        let entry_start = after_name + open_end_rel + 1;
        let Some(rel_end) = xml[entry_start..].find("</entry>") else {
            break;
        };
        let block = &xml[entry_start..entry_start + rel_end];
        let title = strip_bidi_controls(&collapse_whitespace(&decode_xml_entities(
            extract_xml_tag(block, "title").unwrap_or_default(),
        )));
        let id_raw = strip_bidi_controls(&decode_xml_entities(
            extract_xml_tag(block, "id").unwrap_or_default().trim(),
        ));
        let id = upgrade_arxiv_https(&id_raw);
        let published = strip_bidi_controls(&decode_xml_entities(
            extract_xml_tag(block, "published")
                .unwrap_or_default()
                .trim(),
        ));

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

fn extract_xml_tag<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open_prefix = format!("<{tag}");
    let close = format!("</{tag}>");
    let bytes = xml.as_bytes();
    let mut cursor = 0usize;

    while let Some(rel) = xml[cursor..].find(&open_prefix) {
        let start = cursor + rel;
        let after_name = start + open_prefix.len();
        if matches!(
            bytes.get(after_name).copied(),
            Some(b'>' | b' ' | b'\t' | b'\n' | b'\r')
        ) {
            let tag_close_rel = xml[after_name..].find('>')?;
            let content_start = after_name + tag_close_rel + 1;
            if tag_close_rel > 0 && bytes[after_name + tag_close_rel - 1] == b'/' {
                cursor = content_start;
                continue;
            }
            let content_end = xml[content_start..].find(&close)?;
            return Some(&xml[content_start..content_start + content_end]);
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
}
