use crate::http::{build_agent, get_json, get_text};
use clap::ValueEnum;
use serde::Serialize;
use serde_json::Value;
use url::Url;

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

/// Dispatch a `$0` keyless public API query.
pub fn query_public_api(
    provider: PublicApiProvider,
    query: &str,
) -> Result<PublicApiResponse, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err("query must not be empty".to_string());
    }
    let agent = build_agent(3);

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
    let mut geo_url = Url::parse("https://geocoding-api.open-meteo.com/v1/search")
        .map_err(|e| e.to_string())?;
    geo_url
        .query_pairs_mut()
        .append_pair("name", city)
        .append_pair("count", "1")
        .append_pair("language", "en")
        .append_pair("format", "json");

    let geo_json = get_json(agent, geo_url.as_str())?;
    let first = geo_json
        .get("results")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .ok_or_else(|| format!("no location found for '{city}'"))?;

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

    let wx_json = get_json(agent, wx_url.as_str())?;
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

    let loc = if country.is_empty() {
        name.to_string()
    } else {
        format!("{name}, {country}")
    };
    let summary = format!("{loc}: {temp:.1}°C, humidity {humidity:.0}%, wind {wind:.1} km/h");

    Ok(PublicApiResponse {
        ok: true,
        provider: "weather".to_string(),
        query: query.to_string(),
        summary,
        data: wx.clone(),
    })
}

fn parse_fx_query(query: &str) -> (f64, String, Option<String>) {
    let cleaned = query.replace(['/', '-', '>'], " ");
    let tokens: Vec<&str> = cleaned.split_whitespace().collect();
    let mut amount = 1.0f64;
    let mut currencies: Vec<String> = Vec::new();

    for tok in tokens {
        if let Ok(n) = tok.parse::<f64>()
            && n.is_finite()
            && n > 0.0
        {
            amount = n;
            continue;
        }
        if tok.eq_ignore_ascii_case("to") || tok.eq_ignore_ascii_case("in") {
            continue;
        }
        if tok.len() == 3 && tok.chars().all(|c| c.is_ascii_alphabetic()) {
            currencies.push(tok.to_ascii_uppercase());
        }
    }

    let base = currencies
        .first()
        .cloned()
        .unwrap_or_else(|| "USD".to_string());
    let target = currencies.get(1).cloned();
    (amount, base, target)
}

fn fetch_fx(agent: &ureq::Agent, query: &str) -> Result<PublicApiResponse, String> {
    let (amount, base, target) = parse_fx_query(query);
    let url = format!("https://open.er-api.com/v6/latest/{base}");
    let json = get_json(agent, &url)?;
    parse_fx_summary(&json, amount, &base, target.as_deref(), query)
}

pub fn parse_fx_summary(
    json: &Value,
    amount: f64,
    base: &str,
    target: Option<&str>,
    query: &str,
) -> Result<PublicApiResponse, String> {
    if json.get("result").and_then(Value::as_str) != Some("success") {
        return Err(format!("open.er-api.com returned non-success for {base}"));
    }
    let rates = json
        .get("rates")
        .and_then(Value::as_object)
        .ok_or_else(|| "FX response missing 'rates'".to_string())?;

    let summary = if let Some(tgt) = target {
        let rate = rates
            .get(tgt)
            .and_then(Value::as_f64)
            .ok_or_else(|| format!("target currency '{tgt}' not found in rates"))?;
        format!("{amount:.2} {base} = {:.4} {tgt} (rate {rate:.4})", amount * rate)
    } else {
        let defaults = ["EGP", "EUR", "GBP", "SAR", "AED", "JPY"];
        let pairs: Vec<String> = defaults
            .iter()
            .filter(|c| **c != base)
            .filter_map(|c| rates.get(*c).and_then(Value::as_f64).map(|r| format!("{c}={r:.4}")))
            .collect();
        format!("1 {base}: {}", pairs.join(", "))
    };

    Ok(PublicApiResponse {
        ok: true,
        provider: "fx".to_string(),
        query: query.to_string(),
        summary,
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
    let json = get_json(agent, url.as_str())?;
    parse_pubchem_summary(&json, compound)
}

pub fn parse_pubchem_summary(json: &Value, query: &str) -> Result<PublicApiResponse, String> {
    let prop = json
        .get("PropertyTable")
        .and_then(|pt| pt.get("Properties"))
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .ok_or_else(|| format!("PubChem returned no properties for '{query}'"))?;

    let cid = prop.get("CID").and_then(Value::as_u64).unwrap_or(0);
    let formula = prop
        .get("MolecularFormula")
        .and_then(Value::as_str)
        .unwrap_or("?");
    let weight = prop
        .get("MolecularWeight")
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .or_else(|| prop.get("MolecularWeight").and_then(Value::as_f64).map(|w| format!("{w:.2}")))
        .unwrap_or_else(|| "?".to_string());
    let iupac = prop
        .get("IUPACName")
        .and_then(Value::as_str)
        .unwrap_or("");

    let summary = format!("CID {cid} | {formula} | MW {weight} g/mol | {iupac}");
    Ok(PublicApiResponse {
        ok: true,
        provider: "pubchem".to_string(),
        query: query.to_string(),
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

    let (status, xml) = get_text(agent, url.as_str())?;
    if !(200..300).contains(&status) {
        return Err(format!("arXiv returned HTTP {status}"));
    }
    parse_arxiv_atom(&xml, query)
}

/// Parse arXiv Atom XML entries in linear time O(n) without regex backtracking.
pub fn parse_arxiv_atom(xml: &str, query: &str) -> Result<PublicApiResponse, String> {
    let mut entries = Vec::new();
    let mut cursor = 0usize;

    while let Some(rel_start) = xml[cursor..].find("<entry>") {
        let entry_start = cursor + rel_start + "<entry>".len();
        let Some(rel_end) = xml[entry_start..].find("</entry>") else {
            break;
        };
        let block = &xml[entry_start..entry_start + rel_end];
        let title = extract_xml_tag(block, "title")
            .unwrap_or_default()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let id = extract_xml_tag(block, "id").unwrap_or_default().trim().to_string();
        let published = extract_xml_tag(block, "published")
            .unwrap_or_default()
            .trim()
            .to_string();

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

    let summary = if entries.is_empty() {
        format!("No arXiv papers found for '{query}'")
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
        query: query.to_string(),
        summary,
        data: Value::Array(entries),
    })
}

fn extract_xml_tag<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)?;
    Some(&xml[start..start + end])
}

fn parse_wiki_query(query: &str) -> (&str, &str) {
    if let Some((prefix, rest)) = query.split_once(':')
        && (prefix.eq_ignore_ascii_case("ar") || prefix.eq_ignore_ascii_case("en"))
        && !rest.trim().is_empty()
    {
        return (if prefix.eq_ignore_ascii_case("ar") { "ar" } else { "en" }, rest.trim());
    }
    ("en", query.trim())
}

fn fetch_wiki(agent: &ureq::Agent, query: &str) -> Result<PublicApiResponse, String> {
    let (lang, topic) = parse_wiki_query(query);
    let slug = topic.replace(' ', "_");
    let mut url =
        Url::parse(&format!("https://{lang}.wikipedia.org/")).map_err(|e| e.to_string())?;
    {
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| "cannot build Wikipedia URL".to_string())?;
        segs.extend(["api", "rest_v1", "page", "summary", &slug]);
    }

    let json = get_json(agent, url.as_str())?;
    parse_wiki_summary(&json, query)
}

pub fn parse_wiki_summary(json: &Value, query: &str) -> Result<PublicApiResponse, String> {
    let title = json.get("title").and_then(Value::as_str).unwrap_or(query);
    let extract = json
        .get("extract")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("Wikipedia summary missing 'extract' for '{query}'"))?;
    let summary = format!("{title}: {extract}");
    Ok(PublicApiResponse {
        ok: true,
        provider: "wiki".to_string(),
        query: query.to_string(),
        summary,
        data: json.clone(),
    })
}

fn parse_hn_query(query: &str) -> (&'static str, usize) {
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
            limit = n.clamp(1, 20);
        }
    }
    (feed, limit)
}

fn fetch_hn(agent: &ureq::Agent, query: &str) -> Result<PublicApiResponse, String> {
    let (feed, limit) = parse_hn_query(query);
    let ids_url = format!("https://hacker-news.firebaseio.com/v0/{feed}.json");
    let ids_json = get_json(agent, &ids_url)?;
    let ids = ids_json
        .as_array()
        .ok_or_else(|| "HN feed did not return an ID array".to_string())?;

    let mut items = Vec::new();
    for id_val in ids.iter().take(limit) {
        let Some(id) = id_val.as_u64() else { continue };
        let item_url = format!("https://hacker-news.firebaseio.com/v0/item/{id}.json");
        if let Ok(item) = get_json(agent, &item_url) {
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
            let title = item.get("title").and_then(Value::as_str).unwrap_or("(no title)");
            let score = item.get("score").and_then(Value::as_u64).unwrap_or(0);
            let url = item.get("url").and_then(Value::as_str).unwrap_or("");
            format!("{}. [{} pts] {} {}", i + 1, score, title, url)
        })
        .collect::<Vec<_>>()
        .join("\n");

    Ok(PublicApiResponse {
        ok: true,
        provider: "hn".to_string(),
        query: query.to_string(),
        summary,
        data: Value::Array(items.to_vec()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_weather_fixture() {
        let wx = json!({
            "current": {
                "temperature_2m": 24.5,
                "relative_humidity_2m": 52,
                "wind_speed_10m": 11.2
            }
        });
        let res = parse_weather_summary("Cairo", "Egypt", &wx, "Cairo").expect("weather");
        assert!(res.summary.contains("Cairo, Egypt"));
        assert!(res.summary.contains("24.5°C"));
    }

    #[test]
    fn parses_fx_fixture_with_egp() {
        let fx = json!({
            "result": "success",
            "rates": { "EGP": 49.5, "EUR": 0.92, "GBP": 0.79, "SAR": 3.75, "AED": 3.67, "JPY": 150.0 }
        });
        let (amt, base, tgt) = parse_fx_query("100 USD to EGP");
        let res = parse_fx_summary(&fx, amt, &base, tgt.as_deref(), "100 USD to EGP").expect("fx");
        assert!(res.summary.contains("4950.0000 EGP"));
    }

    #[test]
    fn parses_pubchem_fixture() {
        let doc = json!({
            "PropertyTable": {
                "Properties": [{
                    "CID": 2244,
                    "MolecularFormula": "C9H8O4",
                    "MolecularWeight": "180.16",
                    "IUPACName": "2-acetyloxybenzoic acid"
                }]
            }
        });
        let res = parse_pubchem_summary(&doc, "aspirin").expect("pubchem");
        assert!(res.summary.contains("C9H8O4"));
        assert!(res.summary.contains("2244"));
    }

    #[test]
    fn parses_arxiv_atom_fixture() {
        let atom = r#"<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2501.00001v1</id>
    <published>2025-01-01T00:00:00Z</published>
    <title>Linear Time Guardrails
      for Agents</title>
  </entry>
</feed>"#;
        let res = parse_arxiv_atom(atom, "guardrails").expect("arxiv");
        assert!(res.summary.contains("Linear Time Guardrails for Agents"));
    }

    #[test]
    fn parses_wiki_and_hn_fixtures() {
        let (lang, topic) = parse_wiki_query("ar:القاهرة");
        assert_eq!(lang, "ar");
        assert_eq!(topic, "القاهرة");

        let wiki = json!({ "title": "Rust", "extract": "Systems programming language." });
        let wres = parse_wiki_summary(&wiki, "Rust").expect("wiki");
        assert!(wres.summary.contains("Systems programming language."));

        let hn = vec![json!({ "title": "Show HN: bridge-rs", "score": 99, "url": "https://example.com" })];
        let hres = parse_hn_items(&hn, "top:1").expect("hn");
        assert!(hres.summary.contains("[99 pts] Show HN: bridge-rs"));
    }
}
