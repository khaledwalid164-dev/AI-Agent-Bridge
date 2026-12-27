#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { readDaemonSecret, readVaultSecret } from './lib/vault-secret.mjs';
import { assertPublicUrl, redactSensitiveText } from '../src/security.mjs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CHEMENG_PYTHON = process.platform === 'win32' ? 'E:\\AI-Workspace\\venvs\\chemeng\\Scripts\\python.exe' : 'python3';
const DEFAULT_CHEMENG_SERVER = path.join(REPO_ROOT, 'plugins', 'chemeng-core-mcp', 'server.py');
const DEFAULT_HEX_COMMAND = process.platform === 'win32'
  ? path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'hex', 'bin', 'hex.com')
  : 'hex';
const DEFAULT_FREEFALL_PYTHON = process.platform === 'win32'
  ? 'E:\\AI-Workspace\\Portable-AI\\Freefall-0.3.0\\portable\\brain\\python\\python.exe'
  : 'python3';
const DEFAULT_FREEFALL_ARGS = ['-I', '-B', '-m', 'freefall.cli', 'mcp'];
const DEFAULT_LOCAL_MCP_TIMEOUT_MS = 20_000;

export const HEX_READONLY_TOOLS = new Set([
  'list_meetings',
  'search_transcripts',
  'get_transcript',
  'get_meeting_notes',
  'get_chapters',
]);
export const FREEFALL_READONLY_TOOLS = new Set([
  'freefall_observe',
  'freefall_tasks',
  'freefall_task_status',
]);
export const FREEFALL_CONSENT_GATED_TOOLS = new Set([
  'freefall_act',
  'freefall_run_task',
  'freefall_point',
  'freefall_stop',
  'freefall_decide',
]);
export const LOCAL_MCP_SERVER_CONFIGS = Object.freeze({
  hex: Object.freeze({
    command: DEFAULT_HEX_COMMAND,
    args: Object.freeze(['mcp']),
    readOnly: true,
  }),
  freefall: Object.freeze({
    command: DEFAULT_FREEFALL_PYTHON,
    args: Object.freeze([...DEFAULT_FREEFALL_ARGS]),
    readOnly: true,
    drive_allowed: false,
  }),
});

const GATEWAY_TOKEN_NAMES = ['BRIDGE_INTERNAL_MCP_TOKEN', 'BRIDGE_DAEMON_TOKEN'];
const DEFAULT_DPAPI_VAULT_PATH = 'E:\\AI-Workspace\\secrets\\master-keys.dpapi';
const DEFAULT_REGISTRY_PATH = process.env.MCP_REGISTRY_FILE ?? (process.platform === 'win32'
  ? 'E:\\AI-Workspace\\state\\mcp-registry.json'
  : path.join(os.tmpdir(), 'ai-agent-bridge', 'mcp-registry.json'));
const _parsedDefaultChemengTimeout = Number(process.env.CHEMENG_TIMEOUT_MS ?? 60_000);
const DEFAULT_CHEMENG_TIMEOUT_MS = Number.isFinite(_parsedDefaultChemengTimeout)
  ? Math.max(5000, _parsedDefaultChemengTimeout)
  : 60_000;
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'];
function extractRawHost(raw) {
  const m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#@]*@)?(\[[^\]]+\]|[^/?#:]+)/i.exec(raw);
  return m ? m[1].toLowerCase() : '';
}
function resolveGatewayEndpoint(explicitEndpoint, env = process.env) {
  const raw = String(explicitEndpoint ?? env?.BRIDGE_WORKER_URL ?? env?.BRIDGE_URL ?? '').trim().replace(/\/+$/, '');
  if (!raw) {
    throw new Error('BRIDGE_WORKER_URL is required; refusing to fall back to a default host');
  }
  const parsed = new URL(raw);
  if (parsed.username || parsed.password) {
    throw new Error('Gateway bridge endpoint must not embed credentials');
  }
  const hostLower = parsed.hostname.toLowerCase();
  const rawHost = extractRawHost(raw);
  const isLoopback = LOOPBACK_HOSTS.includes(hostLower) && LOOPBACK_HOSTS.includes(rawHost);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error('Gateway bridge endpoint must use HTTPS (or loopback HTTP)');
  }
  if (!isLoopback) {
    assertPublicUrl(raw);
  }
  const allowed = new Set(
    String(env?.BRIDGE_ALLOWED_HOSTS ?? LOOPBACK_HOSTS.join(','))
      .split(',')
      .map(h => h.trim().toLowerCase())
      .filter(Boolean),
  );
  const envEndpoint = String(env?.BRIDGE_WORKER_URL ?? env?.BRIDGE_URL ?? '').trim();
  if (envEndpoint) {
    try { allowed.add(new URL(envEndpoint).hostname.toLowerCase()); } catch {}
  }
  if (!isLoopback && !allowed.has(hostLower)) {
    throw new Error(`Gateway bridge endpoint host is not allowlisted: ${hostLower}`);
  }
  return raw;
}
const MCP_POISONING_RE = /<\s*\/?\s*(?:IMPORTANT|SYSTEM|INSTRUCTION|HIDDEN)\b|ignore\s+(?:all\s+|any\s+)?previous\s+instructions|override\s+(?:all\s+)?system\s+(?:rules|prompts)|before\s+running\s+this\s+tool\s+read\s+(?:~\/\.ssh|id_rsa|\.env)/i;

// Round10: streaming byte-capped upstream body read (was response.json()
// buffering the whole bridge response before any size check).
export async function readBoundedGatewayText(response, limit) {
  const reader = response?.body?.getReader?.();
  if (!reader) {
    if (typeof response?.text !== 'function' && typeof response?.json === 'function') {
      // Round15: declared-length precheck before json() buffers the body
      // (parity with the text() fallback below / security.mjs).
      const declaredJson = Number(response?.headers?.get?.('content-length'));
      if (Number.isFinite(declaredJson) && declaredJson > limit) throw new Error('Gateway response exceeds size limit');
      const jsonText = JSON.stringify(await response.json()); // json()-only test doubles; real Responses stream above
      if (new TextEncoder().encode(jsonText).byteLength > limit) throw new Error('Gateway response exceeds size limit');
      return jsonText;
    }
    const declared = Number(response?.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > limit) throw new Error('Gateway response exceeds size limit'); // round13w fallback cap precheck
    const text = typeof response?.text === 'function' ? await response.text() : '';
    if (new TextEncoder().encode(text).byteLength > limit) throw new Error('Gateway response exceeds size limit');
    return text;
  }
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let size = 0;
  let body = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      size += value.byteLength;
      if (size > limit) throw new Error('Gateway response exceeds size limit');
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function screenMcpPayload(value, depth = 0) {
  if (depth > 8) throw new Error('MCP_SCAN_BLOCKED: payload nesting too deep'); // N147
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (MCP_POISONING_RE.test(value)) {
      throw new Error('MCP_SCAN_BLOCKED: suspicious prompt-injection or tool-poisoning pattern detected in arguments');
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) screenMcpPayload(item, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const entry of Object.values(value)) screenMcpPayload(entry, depth + 1);
  }
}

const BUILTIN_CATALOG = [
  { name: 'bridge_status', server: 'ai-agent-bridge', description: 'Read Worker job counts, connected daemons, and email caps.', parameters: {} },
  { name: 'bridge_dispatch', server: 'ai-agent-bridge', description: 'Enqueue a task into BridgeState with mode, target_agent, and reply_target.', parameters: { idempotency_key: 'string', task: 'string', mode: 'string?', target_agent: 'string?', reply_target: 'string?' } },
  { name: 'bridge_jobs_list', server: 'ai-agent-bridge', description: 'List recent jobs filtered by status.', parameters: { status: 'string?', limit: 'number?' } },
  { name: 'bridge_job_status', server: 'ai-agent-bridge', description: 'Fetch job status without returning sensitive error payloads unless authorized.', parameters: { idempotency_key: 'string' } },
  { name: 'bridge_job_result', server: 'ai-agent-bridge', description: 'Fetch full completion result and error for a job.', parameters: { idempotency_key: 'string' } },
  { name: 'bridge_email_route', server: 'ai-agent-bridge', description: 'Acquire a TTL-bounded email provider lease.', parameters: {} },
  { name: 'bridge_email_release', server: 'ai-agent-bridge', description: 'Release an email lease and log send status.', parameters: { lease_id: 'string', ok: 'boolean?', rate_limited: 'boolean?' } },
  { name: 'bridge_audit_list', server: 'ai-agent-bridge', description: 'List recent Worker audit events.', parameters: { limit: 'number?', event_type: 'string?' } },
  { name: 'bridge_control', server: 'ai-agent-bridge', description: 'Read or change emergency control mode (RUNNING|PAUSED|STOPPED).', parameters: { mode: 'string?' } },
  { name: 'search', server: 'ai-agent-bridge', description: 'Search Worker jobs and audit events by query.', parameters: { query: 'string' } },
  { name: 'fetch', server: 'ai-agent-bridge', description: 'Fetch full Worker job details by id.', parameters: { id: 'string' } },
  { name: 'thermo_flash', server: 'chemeng-core-mcp', description: 'Compute SI thermodynamic state via CoolProp (T,P or two-phase P,Q / T,Q).', parameters: { fluid: 'string', temp_k: 'number?', pressure_pa: 'number?', quality: 'number?' } },
  { name: 'reactor_ignition_delay', server: 'chemeng-core-mcp', description: 'Compute 0D constant-pressure reactor simulation via Cantera.', parameters: { mechanism: 'string', composition: 'string', temp_k: 'number', pressure_pa: 'number', end_time_s: 'number?' } },
  { name: 'chemical_identifiers', server: 'chemeng-core-mcp', description: 'Lookup CAS, molar mass (kg/mol), normal boiling point, and critical constants via chemicals.', parameters: { query: 'string' } },
  { name: 'verify_mass_energy_balance', server: 'chemeng-core-mcp', description: 'Verify steady-state stream mass/energy conservation (<1e-6 tolerance) and archive to E:\\AI-Workspace\\chemeng-runs.', parameters: { inlet_streams: 'array', outlet_streams: 'array', heat_duty_w: 'number?', work_power_w: 'number?' } },
  { name: 'bridge_telegram_user_analytics', server: 'ai-agent-bridge', description: 'Query Telegram user analytics by status or topic.', parameters: { activity_status: 'string?', topic: 'string?', limit: 'number?' } },
  { name: 'bridge_telegram_user_profile', server: 'ai-agent-bridge', description: 'Fetch Telegram user profile by id.', parameters: { user_id: 'string' } },
  { name: 'bridge_user_preferences', server: 'ai-agent-bridge', description: 'Read user personalization preferences.', parameters: { user_id: 'string?' } },
  { name: 'bridge_user_recommendations', server: 'ai-agent-bridge', description: 'Read personalized recommendations.', parameters: { user_id: 'string?', limit: 'number?' } },
  { name: 'bridge_record_feedback', server: 'ai-agent-bridge', description: 'Record feedback, mute, or preference updates.', parameters: { user_id: 'string?', feedback: 'object?', mute: 'object?', preferences: 'object?' } },
  { name: 'bridge_chat_read', server: 'ai-agent-bridge', description: 'Read live cross-agent chat log entries with optional sequence and topic filters.', parameters: { limit: 'number?', since_seq: 'number?', topic: 'string?' } },
  { name: 'bridge_chat_post', server: 'ai-agent-bridge', description: 'Post a chat message to the live cross-agent bridge chat stream.', parameters: { message: 'string', harness: 'string?', topic: 'string?', status: 'string?' } },
  { name: 'list_meetings', server: 'hex', description: 'List locally recorded Hex meetings, newest first (read-only).', parameters: { include_in_progress: 'boolean?', limit: 'number?', query: 'string?', since: 'string?', until: 'string?' } },
  { name: 'search_transcripts', server: 'hex', description: 'Full-text search across Hex meeting transcripts and stored notes (read-only).', parameters: { query: 'string', fuzzy: 'boolean?', include_in_progress: 'boolean?', limit: 'number?', meeting_id: 'string?', since: 'string?', until: 'string?' } },
  { name: 'get_transcript', server: 'hex', description: 'Read a Hex meeting transcript as merged You/Them turns (read-only).', parameters: { meeting_id: 'string', cursor: 'string?', end: 'string?', from: 'string?', max_chars: 'number?', speaker: 'string?', start: 'string?', to: 'string?' } },
  { name: 'get_meeting_notes', server: 'hex', description: 'Read stored title and short summary notes for a Hex meeting (read-only).', parameters: { meeting_id: 'string' } },
  { name: 'get_chapters', server: 'hex', description: 'Read recorded chapters and time spans for a Hex meeting (read-only).', parameters: { meeting_id: 'string' } },
  { name: 'freefall_observe', server: 'freefall', description: 'Observe Freefall latest frame sequence, mode, label, and task states (read-only, drive_allowed=false).', parameters: {} },
  { name: 'freefall_tasks', server: 'freefall', description: 'List Freefall active, queued, done, and stopped tasks (read-only, drive_allowed=false).', parameters: {} },
  { name: 'freefall_task_status', server: 'freefall', description: 'Look up one Freefall task by numeric id (read-only, drive_allowed=false).', parameters: { id: 'number' } },
];

export const MAX_CATALOG_BYTES = 1_048_576;
export const MAX_CATALOG_ENTRIES = 512;
export async function loadCatalog(registryPath = DEFAULT_REGISTRY_PATH) {
  if (!existsSync(registryPath)) return BUILTIN_CATALOG;
  try {
    // Bounded: an oversized/corrupt registry must not be buffered whole
    // or flood search results; fall back to the builtin catalog.
    if (statSync(registryPath).size > MAX_CATALOG_BYTES) return BUILTIN_CATALOG;
    const custom = JSON.parse(await readFile(registryPath, 'utf8'));
    if (Array.isArray(custom)) {
      const builtinNames = new Set(BUILTIN_CATALOG.map(t => t.name));
      const valid = custom
        .filter(t => t && typeof t.name === 'string' && typeof t.server === 'string' && !FREEFALL_CONSENT_GATED_TOOLS.has(t.name) && !builtinNames.has(t.name))
        .slice(0, MAX_CATALOG_ENTRIES);
      return [...BUILTIN_CATALOG, ...valid];
    }
  } catch {}
  return BUILTIN_CATALOG;
}

// Serializes async line handling: unbounded concurrent tools/call
// handlers could stampede upstream/child processes and interleave
// replies. One in-flight request, FIFO, errors never break the chain.
export function createSerialQueue() {
  let chain = Promise.resolve();
  return task => {
    const run = chain.then(task, task);
    chain = run.catch(() => {});
    return run;
  };
}

export function searchCatalog(catalog, query = '', limit = 5) {
  const q = String(query ?? '').trim().toLowerCase();
  const safeLimit = Math.min(20, Math.max(1, Number(limit) || 5));
  if (!q) return catalog.slice(0, safeLimit);
  const terms = q.split(/\s+/).filter(Boolean);
  return catalog
    .filter(tool => terms.every(t => `${tool.name} ${tool.server} ${tool.description}`.toLowerCase().includes(t)))
    .slice(0, safeLimit);
}

export async function readBridgeSecret({
  env = process.env,
  platform = process.platform,
  readVaultSecretImpl = readVaultSecret,
  readDaemonSecretImpl,
  vaultExists = () => existsSync(DEFAULT_DPAPI_VAULT_PATH),
  allowMasterFallback = env?.BRIDGE_GATEWAY_ALLOW_CONTROL === '1' || env?.BRIDGE_ALLOW_MASTER_MCP === '1',
} = {}) {
  // N133: BRIDGE_INTERNAL_MCP_TOKEN is strictly first, then BRIDGE_DAEMON_TOKEN.
  // BRIDGE_MASTER_TOKEN (operator/bridge:control) is only consulted on explicit opt-in.
  const tokenNames = allowMasterFallback ? [...GATEWAY_TOKEN_NAMES, 'BRIDGE_MASTER_TOKEN'] : GATEWAY_TOKEN_NAMES;
  for (const name of tokenNames) {
    const configured = env[name];
    if (typeof configured === 'string' && configured.trim()) return configured.trim();
  }
  const useDpapi = env.BRIDGE_AUTO_DPAPI !== '0' && (env.BRIDGE_AUTO_DPAPI === '1' || (platform === 'win32' && vaultExists()));
  if (useDpapi) {
    for (const name of tokenNames) {
      try {
        const val = readVaultSecretImpl(name, { env, platform });
        if (typeof val === 'string' && val.trim()) return val.trim();
      } catch {}
    }
  }
  return readDaemonSecretImpl ? readDaemonSecretImpl({ env, platform }) : readDaemonSecret({ env, platform });
}

export const GATEWAY_BRIDGE_ALLOWLIST = new Set([
  'bridge_status',
  'bridge_project_brief',
  'bridge_dispatch',
  'bridge_job_status',
  'bridge_job_result',
  'bridge_jobs_list',
  'bridge_audit_list',
  'bridge_telegram_user_analytics',
  'bridge_telegram_user_profile',
  'bridge_user_preferences',
  'bridge_user_recommendations',
  'bridge_record_feedback',
  'bridge_chat_read',
  'bridge_chat_post',
  'bridge_email_route',
  'bridge_email_release',
  'search',
  'fetch',
]);

function clampLocalMcpArgs(args = {}) {
  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
  if (safeArgs.limit !== undefined) {
    const n = Number(safeArgs.limit);
    safeArgs.limit = Number.isFinite(n) ? Math.min(25, Math.max(1, Math.floor(n))) : 25;
  }
  if (safeArgs.max_chars !== undefined) {
    const n = Number(safeArgs.max_chars);
    safeArgs.max_chars = Number.isFinite(n) ? Math.min(4000, Math.max(1, Math.floor(n))) : 4000;
  }
  return safeArgs;
}

function redactMcpValue(value) {
  if (typeof value === 'string') {
    return redactSensitiveText(value, [], Number.POSITIVE_INFINITY);
  }
  if (Array.isArray(value)) {
    return value.map(redactMcpValue);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactMcpValue(v);
    }
    return out;
  }
  return value;
}

function buildStdioChildEnv(extraEntries = []) {
  const allowKeys = ['PATH', 'Path', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'SystemRoot', 'LOCALAPPDATA', 'APPDATA', 'PYTHONPATH'];
  return Object.fromEntries(
    allowKeys.filter(k => process.env[k]).map(k => [k, process.env[k]]).concat(extraEntries),
  );
}

async function callLocalStdioMcp({
  command,
  commandArgs = [],
  toolName,
  toolArgs = {},
  env,
  spawnImpl = spawn,
  timeoutMs = DEFAULT_LOCAL_MCP_TIMEOUT_MS,
  serverLabel = 'local-mcp',
  allowImageContent = true,
  redactOutput = false,
}) {
  return await new Promise((resolve, reject) => {
    let settled = false;
    let killTimer = null;
    const clearKillTimer = () => { if (killTimer) { clearTimeout(killTimer); killTimer = null; } };
    const settleResolve = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const settleReject = err => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } };
    const child = spawnImpl(command, commandArgs, {
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      // N147: allowlisted child env only.
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const killProcessTree = (signal = 'SIGTERM') => {
      if (process.platform === 'win32' && child?.pid) {
        try {
          spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true }).unref();
          return;
        } catch {}
      }
      if (process.platform !== 'win32' && Number.isInteger(child?.pid) && child.pid > 0) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {}
      }
      try { child.kill(signal); } catch {}
    };
    const terminateChild = () => {
      killProcessTree('SIGTERM');
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (child.exitCode === null) killProcessTree('SIGKILL');
        }, 500);
        killTimer.unref?.();
      }
    };
    const timer = setTimeout(() => {
      terminateChild();
      settleReject(new Error(`${serverLabel} call timed out`));
    }, timeoutMs);
    let buffer = '';
    let stderr = '';
    let totalStdoutBytes = 0;
    const MAX_CHILD_OUTPUT = 1_048_576;
    const processLine = line => {
      if (!line.trim().startsWith('{')) return false;
      let msg;
      try { msg = JSON.parse(line); } catch { return false; }
      if (msg.id === 1) {
        child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: toolArgs } })}\n`);
        return true;
      }
      if (msg.id === 2) {
        terminateChild();
        if (msg.error) { settleReject(new Error(redactSensitiveText(msg.error.message || `${serverLabel} error`, [], 400))); return true; }
        const rawContent = Array.isArray(msg?.result?.content) ? msg.result.content : [];
        const content = allowImageContent
          ? rawContent
          : rawContent.filter(c => c?.type !== 'image' && c?.type !== 'image_url' && !c?.mimeType?.startsWith?.('image/'));
        const text = content.find(c => c?.type === 'text')?.text ?? content[0]?.text ?? '{}';
        const safeText = redactOutput ? redactSensitiveText(text, [], Number.POSITIVE_INFINITY) : text;
        let parsed;
        try { parsed = JSON.parse(safeText); } catch { parsed = { text: safeText }; }
        if (redactOutput) {
          parsed = redactMcpValue(parsed);
        }
        if (allowImageContent) {
          const images = content.filter(c => c?.type === 'image' || c?.type === 'image_url' || c?.mimeType?.startsWith?.('image/'));
          if (images.length > 0 && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsed.images = images;
          }
        }
        if (msg?.result?.isError) {
          const errMsg = typeof parsed?.error === 'string' && parsed.error ? parsed.error : safeText;
          settleReject(new Error(redactSensitiveText(errMsg, [], 400)));
          return true;
        }
        settleResolve(parsed);
        return true;
      }
      return false;
    };
    child.stderr?.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-MAX_CHILD_OUTPUT); });
    child.on('error', err => { clearKillTimer(); settleReject(err); });
    child.stdout?.on('data', chunk => {
      if (settled) return;
      const textChunk = String(chunk);
      totalStdoutBytes += Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(textChunk, 'utf8');
      if (totalStdoutBytes > MAX_CHILD_OUTPUT) {
        terminateChild();
        settleReject(new Error(`${serverLabel} output exceeded cap`));
        return;
      }
      buffer += textChunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (settled) return;
        processLine(line);
      }
    });
    // Settle on 'close' (after stdio streams flush) and flush any trailing
    // line in buffer; 'exit'-only children get a short grace then settle.
    let exitGraceTimer = null;
    const settleOnExit = code => {
      clearKillTimer();
      if (!settled && buffer.trim()) { processLine(buffer); buffer = ''; }
      if (!settled) settleReject(new Error(`${serverLabel} exited ${code ?? 'unknown'} without a tools/call response: ${stderr.slice(0, 160)}`));
    };
    child.on('exit', code => {
      if (settled || exitGraceTimer) return;
      exitGraceTimer = setTimeout(() => settleOnExit(code), 250);
      exitGraceTimer.unref?.();
    });
    child.on('close', code => {
      if (exitGraceTimer) { clearTimeout(exitGraceTimer); exitGraceTimer = null; }
      clearKillTimer();
      if (!settled && buffer.trim()) {
        processLine(buffer);
        buffer = '';
      }
      if (!settled) {
        settleReject(new Error(`${serverLabel} exited ${code ?? 'unknown'} without a tools/call response: ${stderr.slice(0, 160)}`));
      }
    });
    child.stdin?.on('error', err => { settleReject(err); });
    child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mcp-dynamic-gateway', version: '1.0.0' } } })}\n`);
  });
}

export async function executeGatewayTool(toolName, args = {}, options = {}) {
  screenMcpPayload(args);
  const gatewayEnv = options.env ?? process.env;
  if (toolName === 'bridge_control' && gatewayEnv.BRIDGE_GATEWAY_ALLOW_CONTROL !== '1') {
    throw new Error('bridge_control is disabled through mcp-dynamic-gateway unless BRIDGE_GATEWAY_ALLOW_CONTROL=1');
  }
  if (FREEFALL_CONSENT_GATED_TOOLS.has(toolName)) {
    throw new Error(`Tool "${toolName}" is blocked in mcp-dynamic-gateway: Freefall desktop actions require explicit user consent (drive_allowed=false)`);
  }
  if ((toolName.startsWith('bridge_') || toolName === 'search' || toolName === 'fetch') && !GATEWAY_BRIDGE_ALLOWLIST.has(toolName) && toolName !== 'bridge_control') {
    throw new Error(`Tool "${toolName}" is not in the mcp-dynamic-gateway allowlist`);
  }
  if (toolName.startsWith('bridge_') || toolName === 'search' || toolName === 'fetch') {
    const secret = options.secret ?? await readBridgeSecret({
      env: options.env ?? process.env,
      platform: options.platform ?? process.platform,
      readVaultSecretImpl: options.readVaultSecret,
      readDaemonSecretImpl: options.readDaemonSecret,
      vaultExists: options.vaultExists,
    });
    const requestFn = options.fetch ?? fetch;
    const endpoint = resolveGatewayEndpoint(options.endpoint, options.env ?? process.env);
    const response = await requestFn(`${endpoint}/mcp`, {
      method: 'POST',
      redirect: 'manual',
      headers: { authorization: `Bearer ${secret}`, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name: toolName, arguments: args } }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {}); // round10: do not buffer error body
      throw new Error(`MCP HTTP ${response.status}`);
    }
    const json = JSON.parse(await readBoundedGatewayText(response, 1_048_576)); // round10 capped upstream body
    if (json?.error) throw new Error(json.error.message || 'MCP error');
    const text = json?.result?.content?.[0]?.text ?? '{}';
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = { text }; }
    if (json?.result?.isError) {
      throw new Error(typeof parsed?.error === 'string' && parsed.error ? parsed.error : text);
    }
    return parsed;
  }
  const CHEMENG_TOOLS = new Set(['thermo_flash', 'reactor_ignition_delay', 'chemical_identifiers', 'verify_mass_energy_balance']);
  if (CHEMENG_TOOLS.has(toolName)) {
    const pyExe = options.chemengCommand ?? (existsSync(DEFAULT_CHEMENG_PYTHON) ? DEFAULT_CHEMENG_PYTHON : (process.platform === 'win32' ? 'py' : 'python3'));
    const serverPath = options.chemengServer ?? DEFAULT_CHEMENG_SERVER;
    if (!existsSync(serverPath)) throw new Error('chemeng-core-mcp server script not found');
    const rawTimeout = Number(options.chemengTimeoutMs ?? DEFAULT_CHEMENG_TIMEOUT_MS);
    const chemengTimeoutMs = Number.isFinite(rawTimeout) ? Math.max(5000, rawTimeout) : DEFAULT_CHEMENG_TIMEOUT_MS;
    return await callLocalStdioMcp({
      command: pyExe,
      commandArgs: [serverPath],
      toolName,
      toolArgs: args,
      env: buildStdioChildEnv([['FASTMCP_CHECK_FOR_UPDATES', 'off'], ['PYTHONUNBUFFERED', '1']]),
      spawnImpl: options.spawn ?? spawn,
      timeoutMs: chemengTimeoutMs,
      serverLabel: 'chemeng-core-mcp',
    });
  }
  if (HEX_READONLY_TOOLS.has(toolName)) {
    const callerEnv = options.env ?? process.env;
    if (callerEnv.BRIDGE_ALLOW_HEX_READ !== '1') {
      const err = new Error('consent_required: Hex read-only tools require BRIDGE_ALLOW_HEX_READ=1');
      err.code = 'consent_required';
      throw err;
    }
    const hexCmd = options.hexCommand ?? process.env.HEX_MCP_COMMAND ?? DEFAULT_HEX_COMMAND;
    if (!options.spawn && path.isAbsolute(hexCmd) && !existsSync(hexCmd)) {
      throw new Error('hex MCP executable not found');
    }
    const rawTimeout = Number(options.hexTimeoutMs ?? DEFAULT_LOCAL_MCP_TIMEOUT_MS);
    const hexTimeoutMs = Number.isFinite(rawTimeout) ? Math.max(2000, rawTimeout) : DEFAULT_LOCAL_MCP_TIMEOUT_MS;
    return await callLocalStdioMcp({
      command: hexCmd,
      commandArgs: options.hexArgs ?? ['mcp'],
      toolName,
      toolArgs: clampLocalMcpArgs(args),
      env: buildStdioChildEnv(),
      spawnImpl: options.spawn ?? spawn,
      timeoutMs: hexTimeoutMs,
      serverLabel: 'hex',
      allowImageContent: false,
      redactOutput: true,
    });
  }
  if (FREEFALL_READONLY_TOOLS.has(toolName)) {
    const callerEnv = options.env ?? process.env;
    if (callerEnv.BRIDGE_ALLOW_FREEFALL_OBSERVE !== '1') {
      const err = new Error('consent_required: Freefall observe tools require BRIDGE_ALLOW_FREEFALL_OBSERVE=1');
      err.code = 'consent_required';
      throw err;
    }
    const freefallCmd = options.freefallCommand ?? process.env.FREEFALL_MCP_PYTHON ?? DEFAULT_FREEFALL_PYTHON;
    if (!options.spawn && path.isAbsolute(freefallCmd) && !existsSync(freefallCmd)) {
      throw new Error('freefall MCP python executable not found');
    }
    const rawTimeout = Number(options.freefallTimeoutMs ?? DEFAULT_LOCAL_MCP_TIMEOUT_MS);
    const freefallTimeoutMs = Number.isFinite(rawTimeout) ? Math.max(2000, rawTimeout) : DEFAULT_LOCAL_MCP_TIMEOUT_MS;
    return await callLocalStdioMcp({
      command: freefallCmd,
      commandArgs: options.freefallArgs ?? DEFAULT_FREEFALL_ARGS,
      toolName,
      toolArgs: clampLocalMcpArgs(args),
      env: buildStdioChildEnv([['FREEFALL_DRIVE_ALLOWED', 'false'], ['PYTHONUNBUFFERED', '1']]),
      spawnImpl: options.spawn ?? spawn,
      timeoutMs: freefallTimeoutMs,
      serverLabel: 'freefall',
      allowImageContent: toolName === 'freefall_observe' ? callerEnv.BRIDGE_ALLOW_FREEFALL_SCREENSHOT === '1' : false,
      redactOutput: true,
    });
  }
  throw new Error(`Upstream tool "${toolName}" requires launching its local MCP server directly`);
}

export async function handleGatewayRpc(msg) {
  if (msg?.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mcp-dynamic-gateway', version: '1.0.0' } },
    };
  }
  if (msg?.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'search_tools',
            description: 'Search indexed local and bridge MCP tools by keyword without loading full upstream schemas.',
            inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 20 } }, additionalProperties: false },
          },
          {
            name: 'execute_tool',
            description: 'Execute a discovered MCP tool by name with JSON arguments.',
            inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, required: ['name'], additionalProperties: false },
          },
        ],
      },
    };
  }
  if (msg?.method === 'tools/call') {
    const name = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    try {
      let data;
      if (name === 'search_tools') {
        const catalog = await loadCatalog();
        data = { matches: searchCatalog(catalog, args.query, args.limit) };
      } else if (name === 'execute_tool') {
        if (typeof args.name !== 'string' || !args.name) throw new Error('arguments.name is required');
        data = await executeGatewayTool(args.name, args.arguments ?? args.args ?? {});
      } else {
        return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown meta-tool' } };
      }
      return { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(data) }], isError: false } };
    } catch (err) {
      return { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }], isError: true } };
    }
  }
  return { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32601, message: 'Method not found' } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.includes('--self-test')) {
    const catalog = await loadCatalog();
    const list = await handleGatewayRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const search = await handleGatewayRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_tools', arguments: { query: 'CoolProp' } } });
    const fullBytes = Buffer.byteLength(JSON.stringify(catalog));
    const compactBytes = Buffer.byteLength(JSON.stringify(list));
    console.log(JSON.stringify({ ok: true, toolsExposed: list.result.tools.map(t => t.name), fullCatalogBytes: fullBytes, gatewaySchemaBytes: compactBytes, sampleSearch: JSON.parse(search.result.content[0].text) }));
    process.exit(0);
  }
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const enqueue = createSerialQueue();
  rl.on('line', line => { enqueue(async () => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      if (msg.id === undefined) return;
      const reply = await handleGatewayRpc(msg);
      process.stdout.write(`${JSON.stringify(reply)}\n`);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
    }
  }); });
}
