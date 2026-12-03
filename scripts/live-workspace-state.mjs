import { readFile, mkdir, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_HISTORY = process.platform === 'win32'
  ? 'E:\\AI-Workspace\\state\\user-shell-history.jsonl'
  : path.join(os.tmpdir(), 'ai-agent-bridge', 'user-shell-history.jsonl');

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}/gi,
  /\bAIza[A-Za-z0-9_-]{20,}/gi,
  /\bgithub_pat_[A-Za-z0-9_]{12,}/gi,
  /\bghp_[A-Za-z0-9]{12,}/gi,
  /\bre_[A-Za-z0-9_-]{10,}/gi,
  /\bxoxb-[A-Za-z0-9-]{10,}/gi,
  /\bBearer\s+[^\s"'`;},]+/gi,
  /\bCLOUDFLARE_API_TOKEN\s*=\s*[^\s"'`;]+/gi,
  /--token(?:=|\s+)[^\s"'`;]+/gi,
];

export function redactShellCommand(command) {
  let result = String(command ?? '');
  for (const pattern of SECRET_PATTERNS) result = result.replace(pattern, '[REDACTED]');
  return result.slice(0, 4000);
}

export function normalizeShellRecord(record) {
  return {
    timestamp_utc: String(record?.timestamp_utc ?? ''),
    cwd: String(record?.cwd ?? ''),
    exit_ok: Boolean(record?.exit_ok),
    exit_code: Number.isInteger(Number(record?.exit_code)) ? Number(record.exit_code) : 1,
    command: redactShellCommand(record?.command),
  };
}

export async function appendShellHistoryRecord(file, record, limit = 30) {
  await mkdir(path.dirname(file), { recursive: true });
  const safe = normalizeShellRecord(record);
  await appendFile(file, `${JSON.stringify(safe)}\n`, 'utf8');
  const content = await readFile(file, 'utf8').catch(error => error.code === 'ENOENT' ? '' : Promise.reject(error));
  const lines = content.split(/\r?\n/).filter(Boolean).slice(-Math.max(1, limit));
  await writeFile(file, `${lines.join('\n')}${lines.length ? '\n' : ''}`, 'utf8');
  return safe;
}

export async function readRecentShellHistory(file = process.env.BRIDGE_SHELL_HISTORY_PATH || DEFAULT_HISTORY, limit = 10) {
  const raw = await readFile(file, 'utf8').catch(error => error.code === 'ENOENT' ? '' : Promise.reject(error));
  return raw.split(/\r?\n/).filter(Boolean).slice(-Math.max(1, limit)).flatMap(line => {
    try { return [normalizeShellRecord(JSON.parse(line))]; } catch { return []; }
  });
}

export async function syncPartnerState({
  historyFile = process.env.BRIDGE_SHELL_HISTORY_PATH || DEFAULT_HISTORY,
  outputDir = path.join(ROOT, '.agents'),
  limit = 10,
} = {}) {
  const state = { generated_at_utc: new Date().toISOString(), source: 'user-shell-history.jsonl', entries: await readRecentShellHistory(historyFile, limit) };
  const json = `${JSON.stringify(state, null, 2)}\n`;
  const markdown = [
    '# Live Workspace State',
    '',
    `Generated: ${state.generated_at_utc}`,
    `Source: local PowerShell command telemetry (latest ${state.entries.length} records; secrets redacted).`,
    '',
    '| UTC | Exit | Working directory | Command |',
    '|---|---:|---|---|',
    ...state.entries.map(entry => `| ${entry.timestamp_utc.replaceAll('|', '\\|')} | ${entry.exit_code} | ${entry.cwd.replaceAll('|', '\\|')} | ${entry.command.replaceAll('|', '\\|').replaceAll('\n', ' ')} |`),
    '',
  ].join('\n');
  await mkdir(outputDir, { recursive: true });
  await Promise.all([
    writeFile(path.join(outputDir, 'LIVE_WORKSPACE_STATE.json'), json, 'utf8'),
    writeFile(path.join(outputDir, 'LIVE_WORKSPACE_STATE.md'), markdown, 'utf8'),
  ]);
  return state;
}
