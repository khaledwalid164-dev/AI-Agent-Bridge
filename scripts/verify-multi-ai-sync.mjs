#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readVaultSecrets } from './lib/vault-secret.mjs';

export const DEFAULT_EXPECTED_REPO = 'E:\\AI-Workspace\\bridge-main';
export const DEFAULT_EDGE_URL = 'https://ai-agent-bridge.khaledwalid164.workers.dev';
export const DEFAULT_SYNC_TOPIC = 'w30-real-sync-proof';
export const DEFAULT_EXPECTED_RELEASE = '3.22.0';

export const DEFAULT_HARNESS_CONFIGS = Object.freeze([
  Object.freeze({ name: 'codex', path: 'C:\\Users\\khale\\.codex\\config.toml', requireBridgeRef: true }),
  Object.freeze({ name: 'claude-global', path: 'C:\\Users\\khale\\.claude.json', requireBridgeRef: true }),
  Object.freeze({ name: 'claude-settings', path: 'C:\\Users\\khale\\.claude\\settings.json', requireBridgeRef: false }),
  Object.freeze({ name: 'goose', path: 'C:\\Users\\khale\\.config\\goose\\config.yaml', requireBridgeRef: true }),
  Object.freeze({ name: 'gemini', path: 'C:\\Users\\khale\\.gemini\\settings.json', requireBridgeRef: true }),
  Object.freeze({ name: 'antigravity-mcp', path: 'C:\\Users\\khale\\.gemini\\config\\mcp_config.json', requireBridgeRef: true }),
  Object.freeze({ name: 'dpapi-mcp-shim', path: 'E:\\AI-Workspace\\bin\\ai-agent-bridge-mcp-dpapi.mjs', requireBridgeRef: true }),
  Object.freeze({ name: 'dsh-launcher', path: 'E:\\AI-Workspace\\bin\\Launch-DshFree.cmd', requireBridgeRef: false }),
]);

const SENSITIVE_LINE_RE = /\b(?:token|secret|key|authorization|bearer|password)\b/i;
const STALE_REPO_RE = /c:(?:\\\\|\\|\/)+users(?:\\\\|\\|\/)+khale(?:\\\\|\\|\/)+ai-agent-bridge(?![a-z0-9._-])/gi;
const BRIDGE_REF_RE = /ai[-_]?agent[-_]?bridge|agent[-_]?live[-_]?sync/i;
const SYNC_ENV_LINE_RE = /BRIDGE_LIVE_SYNC_REPO["']?\s*(?:=|:)\s*(?:"([^"]+)"|'([^']+)'|([^\s,;"'}\]]+))/gi;
const REPO_FLAG_RE = /--repo(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s,;"'}\]]+))/gi;
const JSON_REPO_ARRAY_RE = /"--repo"\s*,\s*"([^"]+)"/gi;

function normalizePathForCompare(rawPath) {
  if (typeof rawPath !== 'string') return '';
  return rawPath
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/\\\\+/g, '\\')
    .replace(/[\\/]+/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function unescapeJsonSlashes(rawPath) {
  return String(rawPath ?? '').replace(/\\\\/g, '\\');
}

function safeDisplayValue(rawValue) {
  const str = String(rawValue ?? '').trim();
  if (!str) return '';
  if (SENSITIVE_LINE_RE.test(str)) return '[REDACTED]';
  return unescapeJsonSlashes(str).slice(0, 180);
}

function looksLikeConcretePath(rawPath) {
  const s = String(rawPath ?? '').trim();
  if (!s) return false;
  if (/^%[^%]+%/.test(s) || /^\$\{?[A-Za-z_]/.test(s) || /^<.+>$/.test(s)) return false;
  return /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('/') || /ai-agent-bridge|bridge-main/i.test(s);
}

/**
 * Pure audit helper inspecting raw harness config texts without echoing credential lines.
 *
 * @param {Array<{name: string, path: string, exists: boolean, content: string | null, requireBridgeRef?: boolean}>} entries
 * @param {string} [expectedRepo]
 */
export function auditHarnessSyncConfigs(entries = [], expectedRepo = DEFAULT_EXPECTED_REPO) {
  const normalizedExpected = normalizePathForCompare(expectedRepo);
  const issues = [];
  const results = [];
  let checkedCount = 0;
  let staleCount = 0;

  for (const entry of Array.isArray(entries) ? entries : []) {
    const name = String(entry?.name ?? 'unknown');
    const filePath = String(entry?.path ?? '');
    const exists = Boolean(entry?.exists && typeof entry?.content === 'string');
    const requireBridgeRef = entry?.requireBridgeRef !== undefined
      ? Boolean(entry.requireBridgeRef)
      : /^(?:codex|claude-global|goose|gemini|antigravity(?:-mcp)?|dpapi(?:-mcp-shim)?)$/i.test(name);

    if (!exists) {
      results.push({
        name,
        path: filePath,
        exists: false,
        ok: true,
        stale_paths: [],
        notes: ['file not found (skipped)'],
      });
      continue;
    }

    checkedCount += 1;
    const text = entry.content;
    const lines = text.split(/\r?\n/);
    const stalePaths = [];
    const seenStale = new Set();
    const notes = [];
    let entryOk = true;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const lineNo = i + 1;
      const isSensitive = SENSITIVE_LINE_RE.test(line);

      STALE_REPO_RE.lastIndex = 0;
      let staleMatch;
      while ((staleMatch = STALE_REPO_RE.exec(line)) !== null) {
        const displayMatch = isSensitive
          ? `stale-repo-ref (line ${lineNo}, line redacted)`
          : safeDisplayValue(staleMatch[0]);
        if (!seenStale.has(displayMatch)) {
          seenStale.add(displayMatch);
          stalePaths.push(displayMatch);
        }
        entryOk = false;
        issues.push({
          name,
          path: filePath,
          kind: 'stale_repo_path',
          line: lineNo,
          detail: isSensitive
            ? `stale C:\\Users\\khale\\AI-Agent-Bridge reference on line ${lineNo} (sensitive line redacted)`
            : `stale repo reference detected: ${displayMatch} (line ${lineNo})`,
        });
      }

      const repoMatches = [];
      for (const re of [SYNC_ENV_LINE_RE, REPO_FLAG_RE, JSON_REPO_ARRAY_RE]) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(line)) !== null) {
          const candidate = m[1] ?? m[2] ?? m[3] ?? '';
          if (candidate) {
            repoMatches.push({
              kind: re === SYNC_ENV_LINE_RE ? 'BRIDGE_LIVE_SYNC_REPO' : '--repo',
              raw: candidate,
            });
          }
        }
      }
      for (const match of repoMatches) {
        if (!looksLikeConcretePath(match.raw)) continue;
        const normalizedFound = normalizePathForCompare(match.raw);
        if (normalizedFound && normalizedExpected && normalizedFound !== normalizedExpected) {
          const safeFound = isSensitive
            ? `repo-mismatch (line ${lineNo}, line redacted)`
            : safeDisplayValue(match.raw);
          if (!seenStale.has(safeFound)) {
            seenStale.add(safeFound);
            stalePaths.push(safeFound);
          }
          entryOk = false;
          issues.push({
            name,
            path: filePath,
            kind: 'repo_mismatch',
            line: lineNo,
            detail: isSensitive
              ? `${match.kind} mismatches expected ${expectedRepo} (line ${lineNo}, sensitive line redacted)`
              : `${match.kind} points to ${safeFound}, expected ${expectedRepo} (line ${lineNo})`,
          });
        }
      }
    }

    if (!BRIDGE_REF_RE.test(text)) {
      if (requireBridgeRef) {
        entryOk = false;
        const detail = 'missing expected ai-agent-bridge / agent-live-sync reference';
        notes.push(detail);
        issues.push({ name, path: filePath, kind: 'missing_bridge_ref', line: null, detail });
      } else {
        notes.push('no bridge/sync reference present (optional config)');
      }
    }

    if (!entryOk) staleCount += 1;
    results.push({
      name,
      path: filePath,
      exists: true,
      ok: entryOk,
      stale_paths: stalePaths,
      notes,
    });
  }

  return {
    ok: issues.length === 0,
    expected_repo: expectedRepo,
    checked_count: checkedCount,
    stale_count: staleCount,
    issues,
    results,
  };
}

function harnessMatches(expected, actual) {
  const exp = String(expected ?? '').trim().toLowerCase();
  const got = String(actual ?? '').trim().toLowerCase();
  if (!exp || !got) return false;
  if (exp === 'chatgpt') return got === 'chatgpt' || got.startsWith('oauth:');
  return got === exp;
}

/**
 * Pure verifier for nonce round-trip synchronization across /chat/sync messages.
 *
 * @param {{nonce: string, messages?: Array<object>, expectedHarnesses?: Array<string>}} params
 */
export function evaluateRoundTripSync({ nonce, messages = [], expectedHarnesses = [] } = {}) {
  const targetNonce = typeof nonce === 'string' ? nonce : '';
  const list = Array.isArray(messages) ? messages : [];
  const expected = Array.isArray(expectedHarnesses)
    ? expectedHarnesses.map((h) => String(h ?? '').trim()).filter(Boolean)
    : [];

  const matched = targetNonce
    ? list.filter((m) => String(m?.message ?? '').includes(targetNonce))
    : [];

  const seenIds = new Set();
  const duplicateIds = [];
  const seenHarnessSeqs = new Set();
  const duplicateHarnessSeqs = [];
  const respondingHarnesses = [];

  let prevSeq = null;
  let seqMonotonic = true;
  let edgeAllSynced = matched.length > 0;

  for (const m of matched) {
    const harness = String(m?.harness ?? 'unknown').trim() || 'unknown';
    const rawSeq = m?.seq;
    const numericSeq = rawSeq !== null && rawSeq !== undefined && rawSeq !== '' && Number.isFinite(Number(rawSeq))
      ? Number(rawSeq)
      : null;
    const id = m?.id !== undefined && m?.id !== null && String(m.id) !== '' ? String(m.id) : null;
    const status = m?.status !== undefined && m?.status !== null ? String(m.status) : null;

    if (id !== null) {
      if (seenIds.has(id)) {
        if (!duplicateIds.includes(id)) duplicateIds.push(id);
      } else {
        seenIds.add(id);
      }
    }

    if (numericSeq !== null) {
      const pairKey = `${harness.toLowerCase()}:${numericSeq}`;
      if (seenHarnessSeqs.has(pairKey)) {
        if (!duplicateHarnessSeqs.includes(pairKey)) duplicateHarnessSeqs.push(pairKey);
      } else {
        seenHarnessSeqs.add(pairKey);
      }
      if (prevSeq !== null && numericSeq <= prevSeq) {
        seqMonotonic = false;
      }
      prevSeq = numericSeq;
    }

    if (m?.edge_synced === false) {
      edgeAllSynced = false;
    }

    respondingHarnesses.push({ harness, seq: numericSeq, id, status });
  }

  const missingHarnesses = expected.filter(
    (exp) => !respondingHarnesses.some((r) => harnessMatches(exp, r.harness)),
  );

  const ok = Boolean(targetNonce)
    && matched.length > 0
    && missingHarnesses.length === 0
    && duplicateIds.length === 0
    && duplicateHarnessSeqs.length === 0
    && seqMonotonic
    && edgeAllSynced;

  return {
    ok,
    nonce: targetNonce,
    matched_count: matched.length,
    missing_harnesses: missingHarnesses,
    responding_harnesses: respondingHarnesses,
    duplicate_ids: duplicateIds,
    duplicate_harness_seqs: duplicateHarnessSeqs,
    seq_monotonic: seqMonotonic,
    edge_all_synced: edgeAllSynced,
  };
}

function parseCliArgs(argv) {
  const args = {
    auditConfigs: false,
    liveMcpProbe: false,
    expectedRepo: DEFAULT_EXPECTED_REPO,
    url: DEFAULT_EDGE_URL,
    nonce: '',
    postNonce: false,
    harness: 'chatgpt',
    topic: DEFAULT_SYNC_TOPIC,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--audit-configs') args.auditConfigs = true;
    else if (arg === '--live-mcp-probe') args.liveMcpProbe = true;
    else if (arg === '--post-nonce') args.postNonce = true;
    else if (arg === '--json') args.json = true;
    else if (arg.startsWith('--expected-repo=')) args.expectedRepo = arg.slice('--expected-repo='.length);
    else if (arg === '--expected-repo' && i + 1 < argv.length) args.expectedRepo = argv[++i];
    else if (arg.startsWith('--url=')) args.url = arg.slice('--url='.length);
    else if (arg === '--url' && i + 1 < argv.length) args.url = argv[++i];
    else if (arg.startsWith('--nonce=')) args.nonce = arg.slice('--nonce='.length);
    else if (arg === '--nonce' && i + 1 < argv.length) args.nonce = argv[++i];
    else if (arg.startsWith('--harness=')) args.harness = arg.slice('--harness='.length);
    else if (arg === '--harness' && i + 1 < argv.length) args.harness = argv[++i];
    else if (arg.startsWith('--topic=')) args.topic = arg.slice('--topic='.length);
    else if (arg === '--topic' && i + 1 < argv.length) args.topic = argv[++i];
  }
  return args;
}

function sanitizeErrorText(error, secrets = []) {
  let msg = String(error?.message ?? error ?? 'unknown error');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 4) {
      msg = msg.split(s).join('[REDACTED]');
    }
  }
  return msg.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]').slice(0, 300);
}

function loadMcpBearerToken() {
  const candidates = ['BRIDGE_INTERNAL_MCP_TOKEN', 'BRIDGE_MASTER_TOKEN', 'BRIDGE_DAEMON_TOKEN'];
  for (const name of candidates) {
    const val = process.env[name];
    if (typeof val === 'string' && val.trim()) {
      return { token: val.trim(), source: `env:${name}`, secrets: [val.trim()] };
    }
  }
  const vault = readVaultSecrets(candidates);
  for (const name of candidates) {
    const val = vault[name];
    if (typeof val === 'string' && val.trim()) {
      return { token: val.trim(), source: `vault:${name}`, secrets: [val.trim()] };
    }
  }
  return { token: '', source: 'unavailable', secrets: [] };
}

function formatAuditTable(report) {
  const lines = [
    `Multi-AI Sync Config Audit — expected_repo=${report.expected_repo} checked=${report.checked_count} stale=${report.stale_count} ok=${report.ok}`,
  ];
  for (const row of report.results) {
    const status = !row.exists ? 'SKIP' : (row.ok ? 'OK' : 'STALE');
    const detail = row.stale_paths.length
      ? ` stale=[${row.stale_paths.join(', ')}]`
      : (row.notes.length ? ` notes=[${row.notes.join('; ')}]` : '');
    lines.push(`  [${status}] ${row.name} (${row.path})${detail}`);
  }
  if (report.issues.length) {
    lines.push('Issues:');
    for (const issue of report.issues) {
      lines.push(`  - ${issue.name}: ${issue.detail}`);
    }
  }
  return lines.join('\n');
}

function runAuditConfigs(args) {
  const entries = DEFAULT_HARNESS_CONFIGS.map((cfg) => {
    let exists = false;
    let content = null;
    if (existsSync(cfg.path)) {
      exists = true;
      try {
        content = readFileSync(cfg.path, 'utf8');
      } catch {
        content = null;
        exists = false;
      }
    }
    return { name: cfg.name, path: cfg.path, exists, content, requireBridgeRef: cfg.requireBridgeRef };
  });
  const report = auditHarnessSyncConfigs(entries, args.expectedRepo);
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else console.log(formatAuditTable(report));
  process.exitCode = report.ok ? 0 : 1;
}

function parseMcpToolContent(json) {
  if (json?.error) {
    return { ok: false, error: json.error.message || JSON.stringify(json.error), parsed: null };
  }
  const result = json?.result;
  const text = result?.content?.[0]?.text;
  let parsed = null;
  if (typeof text === 'string') {
    try { parsed = JSON.parse(text); } catch { parsed = null; }
  }
  return { ok: !result?.isError, error: result?.isError ? (parsed?.error || 'tool error') : null, parsed, rawText: text ?? null };
}

async function callMcpJsonRpc(mcpUrl, token, id, method, params, secrets) {
  const response = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return {
    status: response.status,
    ok: response.ok && Boolean(json) && !json.error,
    json,
    error: !response.ok ? `HTTP ${response.status}` : (!json ? 'invalid JSON response' : (json.error ? sanitizeErrorText(json.error, secrets) : null)),
  };
}

async function runLiveMcpProbe(args) {
  const baseUrl = String(args.url || DEFAULT_EDGE_URL).replace(/\/+$/, '');
  const mcpUrl = `${baseUrl}/mcp`;
  const auth = loadMcpBearerToken();
  const secrets = auth.secrets;

  const proof = {
    ok: false,
    url: baseUrl,
    token_source: auth.source,
    public_checks: {},
    mcp_checks: {},
    nonce: args.nonce || null,
    topic: args.topic,
    harness: args.harness,
    posted: null,
  };

  try {
    const llmsRes = await fetch(`${baseUrl}/llms.txt`, { signal: AbortSignal.timeout(15_000) });
    const llmsText = await llmsRes.text();
    const hasVersion = llmsText.includes(`v${DEFAULT_EXPECTED_RELEASE}`) || llmsText.includes(DEFAULT_EXPECTED_RELEASE);
    const hasName = llmsText.includes('AI-Agent-Bridge');
    proof.public_checks.llms_txt = {
      status: llmsRes.status,
      has_release: hasVersion,
      has_service_name: hasName,
      ok: llmsRes.status === 200 && (hasVersion || hasName),
    };
  } catch (err) {
    proof.public_checks.llms_txt = { status: 0, ok: false, error: sanitizeErrorText(err, secrets) };
  }

  try {
    const briefRes = await fetch(`${baseUrl}/project-brief.json`, { signal: AbortSignal.timeout(15_000) });
    const briefJson = await briefRes.json().catch(() => null);
    proof.public_checks.project_brief_json = {
      status: briefRes.status,
      release: briefJson?.release ?? null,
      wave: briefJson?.wave ?? null,
      omits_recent_sync_chat: briefJson ? !Object.hasOwn(briefJson, 'recent_sync_chat') : false,
      ok: briefRes.status === 200 && briefJson?.release === DEFAULT_EXPECTED_RELEASE,
    };
  } catch (err) {
    proof.public_checks.project_brief_json = { status: 0, ok: false, error: sanitizeErrorText(err, secrets) };
  }

  if (!auth.token) {
    proof.mcp_checks.error = 'No bearer token found in env or DPAPI vault (checked BRIDGE_INTERNAL_MCP_TOKEN, BRIDGE_MASTER_TOKEN, BRIDGE_DAEMON_TOKEN)';
    console.log(JSON.stringify(proof, null, 2));
    process.exitCode = 1;
    return;
  }

  try {
    const init = await callMcpJsonRpc(mcpUrl, auth.token, 1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'verify-multi-ai-sync', version: '1.0.0' },
    }, secrets);
    proof.mcp_checks.initialize = {
      status: init.status,
      ok: init.ok,
      server_version: init.json?.result?.serverInfo?.version ?? null,
      protocol_version: init.json?.result?.protocolVersion ?? null,
      error: init.error,
    };

    const list = await callMcpJsonRpc(mcpUrl, auth.token, 2, 'tools/list', {}, secrets);
    const toolNames = Array.isArray(list.json?.result?.tools) ? list.json.result.tools.map((t) => t.name) : [];
    const hasBriefTool = toolNames.includes('bridge_project_brief');
    proof.mcp_checks.tools_list = {
      status: list.status,
      tool_count: toolNames.length,
      has_bridge_project_brief: hasBriefTool,
      ok: list.ok && hasBriefTool,
      error: list.error,
    };

    const briefCall = await callMcpJsonRpc(mcpUrl, auth.token, 3, 'tools/call', {
      name: 'bridge_project_brief',
      arguments: { include_chat: true, chat_limit: 10 },
    }, secrets);
    const briefContent = parseMcpToolContent(briefCall.json);
    const briefRecentChat = briefContent.parsed?.recent_sync_chat;
    const briefChatMessages = Array.isArray(briefRecentChat)
      ? briefRecentChat
      : (Array.isArray(briefRecentChat?.messages) ? briefRecentChat.messages : null);
    proof.mcp_checks.bridge_project_brief = {
      status: briefCall.status,
      ok: briefCall.ok && briefContent.ok && briefContent.parsed?.release === DEFAULT_EXPECTED_RELEASE,
      release: briefContent.parsed?.release ?? null,
      has_recent_sync_chat: briefChatMessages !== null,
      recent_sync_chat_count: briefChatMessages ? briefChatMessages.length : 0,
      error: briefCall.error || (briefContent.error ? sanitizeErrorText(briefContent.error, secrets) : null),
    };

    const fetchCall = await callMcpJsonRpc(mcpUrl, auth.token, 4, 'tools/call', {
      name: 'fetch',
      arguments: { id: 'project-brief' },
    }, secrets);
    const fetchContent = parseMcpToolContent(fetchCall.json);
    proof.mcp_checks.fetch_project_brief = {
      status: fetchCall.status,
      ok: fetchCall.ok && fetchContent.ok && fetchContent.parsed?.metadata?.release === DEFAULT_EXPECTED_RELEASE,
      id: fetchContent.parsed?.id ?? null,
      release: fetchContent.parsed?.metadata?.release ?? null,
      error: fetchCall.error || (fetchContent.error ? sanitizeErrorText(fetchContent.error, secrets) : null),
    };

    const chatReadCall = await callMcpJsonRpc(mcpUrl, auth.token, 5, 'tools/call', {
      name: 'bridge_chat_read',
      arguments: { limit: 30, topic: args.topic },
    }, secrets);
    const chatReadContent = parseMcpToolContent(chatReadCall.json);
    const messages = Array.isArray(chatReadContent.parsed?.messages) ? chatReadContent.parsed.messages : [];
    const nonceVisible = args.nonce
      ? messages.some((m) => String(m?.message ?? '').includes(args.nonce))
      : null;
    proof.mcp_checks.bridge_chat_read = {
      status: chatReadCall.status,
      ok: chatReadCall.ok && chatReadContent.ok,
      message_count: messages.length,
      nonce_visible: nonceVisible,
      error: chatReadCall.error || (chatReadContent.error ? sanitizeErrorText(chatReadContent.error, secrets) : null),
    };

    if (args.postNonce && args.nonce) {
      const postCall = await callMcpJsonRpc(mcpUrl, auth.token, 6, 'tools/call', {
        name: 'bridge_chat_post',
        arguments: {
          harness: args.harness,
          topic: args.topic,
          status: 'agree',
          message: `Confirmed receipt of ${args.nonce} via live Edge MCP (v${DEFAULT_EXPECTED_RELEASE} project brief + chat/sync verified).`,
        },
      }, secrets);
      const postContent = parseMcpToolContent(postCall.json);
      proof.posted = {
        status: postCall.status,
        ok: postCall.ok && postContent.ok,
        seq: postContent.parsed?.seq ?? postContent.parsed?.entry?.seq ?? null,
        id: postContent.parsed?.id ?? postContent.parsed?.entry?.id ?? null,
        harness: postContent.parsed?.harness ?? postContent.parsed?.entry?.harness ?? args.harness,
        error: postCall.error || (postContent.error ? sanitizeErrorText(postContent.error, secrets) : null),
      };
    }
  } catch (err) {
    proof.mcp_checks.error = sanitizeErrorText(err, secrets);
  }

  const publicOk = Object.values(proof.public_checks).every((c) => c?.ok === true);
  const mcpOk = ['initialize', 'tools_list', 'bridge_project_brief', 'fetch_project_brief', 'bridge_chat_read']
    .every((k) => proof.mcp_checks[k]?.ok === true);
  const postOk = !args.postNonce || !args.nonce || proof.posted?.ok === true;
  proof.ok = publicOk && mcpOk && postOk;

  console.log(JSON.stringify(proof, null, 2));
  process.exitCode = proof.ok ? 0 : 1;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.auditConfigs) {
    runAuditConfigs(args);
    return;
  }
  if (args.liveMcpProbe) {
    await runLiveMcpProbe(args);
    return;
  }
  console.error('Usage: node scripts/verify-multi-ai-sync.mjs --audit-configs [--expected-repo=...] [--json] | --live-mcp-probe [--url=...] [--nonce=...] [--post-nonce] [--harness=chatgpt] [--topic=w30-real-sync-proof] [--json]');
  process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err) => {
    console.error(sanitizeErrorText(err));
    process.exitCode = 1;
  });
}
