use bridge_cli::a2a::{probe_status, verify_a2a_with_options};
use bridge_cli::guard::run_guard;
use bridge_cli::public_api::{PublicApiProvider, query_public_api};
use clap::{Parser, Subcommand};
use std::fs::File;
use std::io::Read;
use std::path::PathBuf;
use std::process::ExitCode;

const MAX_GUARD_INPUT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Parser)]
#[command(
    name = "bridge-rs",
    version,
    about = "Standalone Rust CLI for AI-Agent-Bridge A2A verification, O(n) guardrails, and $0 public APIs"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Verify A2A Agent Card ES256 JWS signatures, OAuth metadata, JWKS, and /health
    VerifyA2a {
        /// Base URL of the AI-Agent-Bridge Worker (HTTPS required except localhost/127.0.0.1/[::1])
        base_url: String,
        /// Output structured JSON report
        #[arg(long)]
        json: bool,
        /// Fail closed if Agent Cards omit signatures even when JWKS is empty
        #[arg(long)]
        require_signature: bool,
    },
    /// Linear-time O(n) secret redaction and false-success output guard
    Guard {
        /// Redact leaked secrets in output
        #[arg(long)]
        redact: bool,
        /// Exit 1 if false-success output is detected
        #[arg(long)]
        check_false_success: bool,
        /// Input file path (reads stdin when omitted)
        #[arg(long)]
        file: Option<PathBuf>,
    },
    /// Query $0 keyless public APIs (weather, fx, pubchem, arxiv, wiki, hn)
    PublicApi {
        /// Provider name
        #[arg(value_enum)]
        provider: PublicApiProvider,
        /// Query text (or remaining query words)
        #[arg(required = true, num_args = 1..)]
        query: Vec<String>,
        /// Output structured JSON
        #[arg(long)]
        json: bool,
    },
    /// Fast native /health + /version probe
    Status {
        /// Base URL of the AI-Agent-Bridge Worker
        base_url: String,
        /// Output structured JSON
        #[arg(long)]
        json: bool,
    },
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        Commands::VerifyA2a {
            base_url,
            json,
            require_signature,
        } => match verify_a2a_with_options(&base_url, require_signature) {
            Ok(report) => {
                if json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".to_string())
                    );
                } else {
                    println!("A2A verification target: {}", report.base_url);
                    for ep in &report.endpoints {
                        let mark = if ep.ok { "PASS" } else { "FAIL" };
                        println!("  [{mark}] {} ({})", ep.path, ep.detail);
                    }
                    println!(
                        "  ES256 JWS signatures verified: {} (kids: {})",
                        report.signatures_verified,
                        if report.verified_kids.is_empty() {
                            "none".to_string()
                        } else {
                            report.verified_kids.join(", ")
                        }
                    );
                    if !report.errors.is_empty() {
                        for err in &report.errors {
                            eprintln!("ERROR: {err}");
                        }
                    }
                }
                if report.ok {
                    ExitCode::SUCCESS
                } else {
                    ExitCode::from(1)
                }
            }
            Err(err) => {
                eprintln!("verify-a2a error: {err}");
                ExitCode::from(1)
            }
        },
        Commands::Guard {
            redact,
            check_false_success,
            file,
        } => {
            let input = match read_guard_input(file) {
                Ok(text) => text,
                Err(err) => {
                    eprintln!("guard input error: {err}");
                    return ExitCode::from(1);
                }
            };
            let report = run_guard(&input, redact, check_false_success);
            println!(
                "{}",
                serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".to_string())
            );
            if report.ok {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(1)
            }
        }
        Commands::PublicApi {
            provider,
            query,
            json,
        } => {
            let joined = query.join(" ");
            match query_public_api(provider, &joined) {
                Ok(resp) => {
                    if json {
                        println!(
                            "{}",
                            serde_json::to_string_pretty(&resp)
                                .unwrap_or_else(|_| "{}".to_string())
                        );
                    } else {
                        println!("[{}] {}", resp.provider, resp.summary);
                    }
                    ExitCode::SUCCESS
                }
                Err(err) => {
                    eprintln!("public-api error: {err}");
                    ExitCode::from(1)
                }
            }
        }
        Commands::Status { base_url, json } => match probe_status(&base_url) {
            Ok(report) => {
                if json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".to_string())
                    );
                } else {
                    let mark = if report.ok { "OK" } else { "DEGRADED" };
                    let version = report
                        .health
                        .as_ref()
                        .and_then(|h| h.get("version"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown");
                    let a2a = report
                        .health
                        .as_ref()
                        .and_then(|h| h.get("a2a"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown");
                    let worker_vid = report
                        .version
                        .as_ref()
                        .and_then(|v| v.get("worker_version_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("none");
                    println!(
                        "[{mark}] {} | version={version} | a2a={a2a} | worker_version_id={worker_vid} | {}ms",
                        report.base_url, report.latency_ms
                    );
                    for err in &report.errors {
                        eprintln!("ERROR: {err}");
                    }
                }
                if report.ok {
                    ExitCode::SUCCESS
                } else {
                    ExitCode::from(1)
                }
            }
            Err(err) => {
                eprintln!("status error: {err}");
                ExitCode::from(1)
            }
        },
    }
}

fn read_reader_bounded<R: Read>(reader: R, label: &str) -> Result<String, String> {
    let mut buf = Vec::new();
    reader
        .take((MAX_GUARD_INPUT_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|e| format!("failed to read {label}: {e}"))?;
    if buf.len() > MAX_GUARD_INPUT_BYTES {
        return Err(format!(
            "{label} exceeded {MAX_GUARD_INPUT_BYTES} byte guard input cap"
        ));
    }
    String::from_utf8(buf).map_err(|e| format!("{label} is not valid UTF-8: {e}"))
}

fn read_guard_input(file: Option<PathBuf>) -> Result<String, String> {
    match file {
        Some(path) => {
            let f = File::open(&path)
                .map_err(|e| format!("failed to open '{}': {e}", path.display()))?;
            read_reader_bounded(f, &format!("'{}'", path.display()))
        }
        None => {
            let stdin = std::io::stdin();
            read_reader_bounded(stdin.lock(), "stdin")
        }
    }
}
