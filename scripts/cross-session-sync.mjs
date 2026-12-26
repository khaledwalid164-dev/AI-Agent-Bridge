#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { redactSecrets } from './agent-live-sync.mjs';

const execFileAsync = promisify(execFile);
const DEFAULT_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BRAIN_DIR = process.env.ANTIGRAVITY_BRAIN_DIR ?? path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
const DEFAULT_CODEX_SESSIONS_DIR = process.env.CODEX_SESSIONS_DIR ?? 'E:\\AI-Workspace\\codex-home\\sessions';
const DEFAULT_COPILOT_DIR = process.env.COPILOT_HOME ?? path.join(os.homedir(), '.copilot');
const DEFAULT_STATE_DIR = process.env.BRIDGE_STATE_DIR ?? 'E:\\AI-Workspace\\state';
const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;
const COPILOT_RETENTION_MS = TWELVE_HOURS_MS;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

export function sanitizeRedacted(raw, maxLen = 240) {
  return redactSecrets(
    String(raw ?? '')
      .replace(/[\x00-\x1F\x7F]+/g, ' ')
      .replace(/`/g, "'"),
  )
    .trim()
    .slice(0, maxLen);
}

async function safeReadHeadText(filePath, maxBytes = 8192) {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0) return '';
    const readSize = Math.min(info.size, maxBytes);
    const fh = await open(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(readSize);
      const { bytesRead } = await fh.read(buf, 0, readSize, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    return '';
  }
}

async function atomicWriteAndRename(targetPath, content) {
  await mkdir(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, content, 'utf8');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rename(tempPath, targetPath);
      return;
    } catch (err) {
      if (!RENAME_RETRY_CODES.has(err?.code) || attempt === 4) {
        await unlink(tempPath).catch(() => {});
        throw err;
      }
      await new Promise(r => setTimeout(r, 40 * (attempt + 1)));
    }
  }
}

async function safeReadTailLines(filePath, maxBytes = 65_536, maxLines = 80) {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0) return [];
    const readSize = Math.min(info.size, maxBytes);
    const fh = await open(filePath, 'r');
    try {
      const buf = Buffer.alloc(readSize);
      const { bytesRead } = await fh.read(buf, 0, readSize, Math.max(0, info.size - readSize));
      const text = buf.subarray(0, bytesRead).toString('utf8');
      const lines = text.split(/\r?\n/).filter(Boolean);
      return info.size > readSize ? lines.slice(1).slice(-maxLines) : lines.slice(-maxLines);
    } finally {
      await fh.close();
    }
  } catch {
    return [];
  }
}

async function safeGit(cwd, args) {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true, timeout: 6000 });
    return String(stdout ?? '').trim();
  } catch {
    return '';
  }
}

export async function collectAntigravityChats({ brainDir = DEFAULT_BRAIN_DIR, nowMs = Date.now(), maxChats = 8 } = {}) {
  if (!brainDir || !existsSync(brainDir)) return [];
  let entries = [];
  try {
    entries = await readdir(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'tempmediaStorage' || entry.name.startsWith('.')) continue;
    const transcriptPath = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(transcriptPath)) continue;
    try {
      const st = await stat(transcriptPath);
      if (nowMs - st.mtimeMs <= TWELVE_HOURS_MS) {
        candidates.push({ id: entry.name, transcriptPath, mtimeMs: st.mtimeMs, mtimeIso: st.mtime.toISOString() });
      }
    } catch {}
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const results = [];
  for (const item of candidates.slice(0, maxChats)) {
    const lines = await safeReadTailLines(item.transcriptPath, 96_000, 60);
    let lastStep = 0;
    let updatedAt = item.mtimeIso;
    let lastUserText = '';
    let lastModelText = '';
    for (const line of lines) {
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (typeof obj.step_index === 'number' && obj.step_index > lastStep) lastStep = obj.step_index;
      if (obj.created_at) updatedAt = String(obj.created_at);
      if (obj.source === 'USER' && typeof obj.content === 'string' && obj.content.trim()) {
        lastUserText = sanitizeRedacted(obj.content, 240);
      } else if (obj.source === 'MODEL' && obj.type === 'PLANNER_RESPONSE' && typeof obj.content === 'string' && obj.content.trim()) {
        lastModelText = sanitizeRedacted(obj.content, 240);
      }
    }
    results.push({
      id: item.id,
      updated_at: updatedAt,
      step_count: lastStep,
      last_user_text: lastUserText,
      last_model_text: lastModelText,
    });
  }
  return results;
}

async function collectJsonlFiles(dir, maxDepth = 4, depth = 0, out = []) {
  if (depth > maxDepth || !existsSync(dir)) return out;
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectJsonlFiles(full, maxDepth, depth + 1, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      try {
        const st = await stat(full);
        out.push({ full, name: entry.name, mtimeMs: st.mtimeMs, mtimeIso: st.mtime.toISOString() });
      } catch {}
    }
  }
  return out;
}

export async function collectCodexSessions({ codexSessionsDir = DEFAULT_CODEX_SESSIONS_DIR, nowMs = Date.now(), maxSessions = 6 } = {}) {
  if (!codexSessionsDir || !existsSync(codexSessionsDir)) return [];
  const all = await collectJsonlFiles(codexSessionsDir);
  const recent = all
    .filter(item => nowMs - item.mtimeMs <= TWELVE_HOURS_MS)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxSessions);

  const sessions = [];
  for (const item of recent) {
    const headRaw = await safeReadHeadText(item.full, 8192);
    const headLines = headRaw.split(/\r?\n/).filter(Boolean);
    const tailLines = await safeReadTailLines(item.full, 65_536, 120);
    let sessionId = item.name.replace(/\.jsonl$/, '');
    let cwd = '';
    let updatedAt = item.mtimeIso;
    let lastUserInstruction = '';
    let lastAgentMessage = '';
    for (const line of headLines) {
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.timestamp) updatedAt = String(obj.timestamp);
      if (obj.type === 'session_meta' && obj.payload) {
        if (obj.payload.session_id || obj.payload.id) sessionId = String(obj.payload.session_id || obj.payload.id);
        if (obj.payload.cwd) cwd = String(obj.payload.cwd);
      }
    }
    for (const line of tailLines) {
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.timestamp) updatedAt = String(obj.timestamp);
      if (obj.type === 'session_meta' && obj.payload) {
        if (obj.payload.session_id || obj.payload.id) sessionId = String(obj.payload.session_id || obj.payload.id);
        if (obj.payload.cwd) cwd = String(obj.payload.cwd);
      }
      if (obj.type === 'response_item' && obj.payload?.role === 'user' && Array.isArray(obj.payload.content)) {
        const texts = obj.payload.content.map(c => c?.text ?? '').filter(Boolean).join(' ');
        if (texts && !texts.startsWith('# AGENTS.md instructions')) {
          lastUserInstruction = sanitizeRedacted(texts, 240);
        }
      }
      if (obj.type === 'event_msg' && obj.payload?.type === 'user_message' && typeof obj.payload.message === 'string') {
        lastUserInstruction = sanitizeRedacted(obj.payload.message, 240);
      }
      if (obj.type === 'event_msg' && obj.payload?.type === 'task_complete' && typeof obj.payload.last_agent_message === 'string') {
        lastAgentMessage = sanitizeRedacted(obj.payload.last_agent_message, 240);
      }
    }
    sessions.push({
      session_id: sessionId,
      file: item.name,
      updated_at: updatedAt,
      cwd,
      last_user_instruction: lastUserInstruction,
      last_agent_message: lastAgentMessage,
    });
  }
  return sessions;
}

function parseWorkspaceYaml(raw) {
  const res = {};
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const m = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (m) {
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      res[m[1].trim()] = val;
    }
  }
  return res;
}

export async function collectCopilotSessions({
  copilotDir = DEFAULT_COPILOT_DIR,
  sessionStateDir = path.join(copilotDir, 'session-state'),
  dataDbPath = path.join(copilotDir, 'data.db'),
  nowMs = Date.now(),
  maxSessions = 8,
} = {}) {
  const dbSessions = new Map();
  if (dataDbPath && existsSync(dataDbPath)) {
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(dataDbPath, { readOnly: true });
      try {
        const rows = db.prepare('SELECT id, title, model, is_running, created_at, updated_at, agent FROM sessions ORDER BY updated_at DESC LIMIT 30').all();
        for (const r of rows) {
          if (r?.id) dbSessions.set(String(r.id), r);
        }
      } finally {
        db.close();
      }
    } catch {}
  }

  const rawDirs = [];
  if (sessionStateDir && existsSync(sessionStateDir)) {
    try {
      const entries = await readdir(sessionStateDir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const full = path.join(sessionStateDir, ent.name);
        try {
          const st = await stat(full);
          rawDirs.push({ id: ent.name, full, mtimeMs: st.mtimeMs, mtimeIso: st.mtime.toISOString() });
        } catch {}
      }
    } catch {}
  }

  const selectedDirs = rawDirs
    .filter(item => nowMs - item.mtimeMs <= COPILOT_RETENTION_MS)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxSessions);

  const sessions = [];
  for (const item of selectedDirs) {
    let cwd = '';
    let updatedAt = item.mtimeIso;
    let title = '';
    let model = '';
    let lastUserMsg = '';
    let lastAgentMsg = '';

    const wsPath = path.join(item.full, 'workspace.yaml');
    if (existsSync(wsPath)) {
      const wsRaw = await safeReadHeadText(wsPath, 8192);
      if (wsRaw) {
        const wsMeta = parseWorkspaceYaml(wsRaw);
        if (wsMeta.cwd) cwd = String(wsMeta.cwd).replace(/^\\\\\?\\/, '');
        if (wsMeta.updated_at) updatedAt = String(wsMeta.updated_at);
        if (wsMeta.client_name) model = String(wsMeta.client_name);
      }
    }

    const eventsPath = path.join(item.full, 'events.jsonl');
    if (existsSync(eventsPath)) {
      const lines = await safeReadTailLines(eventsPath, 96_000, 60);
      for (const line of lines) {
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        const eventType = String(ev.type || ev.event || '').toLowerCase();
        const content = ev.data?.content || ev.data?.deltaContent || ev.data?.text || ev.data?.message || ev.content || ev.message || '';
        if (eventType.includes('user') || ev.source === 'USER' || ev.role === 'user') {
          if (typeof content === 'string' && content.trim()) {
            lastUserMsg = sanitizeRedacted(content, 240);
          }
        } else if (eventType.includes('assistant') || eventType.includes('model') || ev.source === 'MODEL' || ev.role === 'assistant') {
          if (typeof content === 'string' && content.trim()) {
            lastAgentMsg = sanitizeRedacted(content, 240);
          }
        }
      }
    }

    const planPath = path.join(item.full, 'plan.md');
    if (!lastUserMsg && !lastAgentMsg && existsSync(planPath)) {
      const planText = await safeReadHeadText(planPath, 4096);
      const firstLine = planText.split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || '';
      if (firstLine) lastAgentMsg = sanitizeRedacted(firstLine, 240);
    }

    const dbRow = dbSessions.get(item.id);
    if (dbRow) {
      if (dbRow.title && !title) title = String(dbRow.title);
      if (dbRow.model) model = String(dbRow.model);
      if (dbRow.updated_at && (!updatedAt || updatedAt === item.mtimeIso)) updatedAt = String(dbRow.updated_at);
      if (!lastUserMsg && dbRow.title) lastUserMsg = sanitizeRedacted(dbRow.title, 240);
      if (!lastAgentMsg && dbRow.model) lastAgentMsg = sanitizeRedacted(`${dbRow.model}${dbRow.is_running ? ' (running)' : ' (idle)'}`, 240);
    }

    sessions.push({
      session_id: item.id,
      updated_at: updatedAt,
      cwd,
      title,
      model,
      last_user_message: lastUserMsg,
      last_agent_message: lastAgentMsg,
    });
  }

  for (const [id, r] of dbSessions) {
    const dbUpdatedMs = r?.updated_at ? Date.parse(r.updated_at) : NaN;
    if (!Number.isFinite(dbUpdatedMs) || nowMs - dbUpdatedMs > COPILOT_RETENTION_MS) continue;
    if (!sessions.some(s => s.session_id === id)) {
      sessions.push({
        session_id: id,
        updated_at: String(r.updated_at || new Date(nowMs).toISOString()),
        cwd: '',
        title: String(r.title || ''),
        model: String(r.model || ''),
        last_user_message: sanitizeRedacted(r.title || '', 240),
        last_agent_message: sanitizeRedacted(`${r.model || 'copilot'}${r.is_running ? ' (running)' : ' (idle)'}`, 240),
      });
    }
  }

  return sessions.slice(0, maxSessions);
}

export async function collectWorktreeOwnership(repoRoot = DEFAULT_REPO) {
  const porcelain = await safeGit(repoRoot, ['worktree', 'list', '--porcelain']);
  if (!porcelain) return [];
  const entries = [];
  let current = {};
  for (const line of porcelain.split(/\r?\n/)) {
    if (!line.trim()) {
      if (current.path) entries.push(current);
      current = {};
      continue;
    }
    if (line.startsWith('worktree ')) current.path = line.slice(9).trim();
    else if (line.startsWith('HEAD ')) current.head = line.slice(5).trim().slice(0, 7);
    else if (line.startsWith('branch ')) current.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
  }
  if (current.path) entries.push(current);

  for (const wt of entries) {
    if (!existsSync(wt.path)) {
      wt.dirty_files = [];
      continue;
    }
    const status = await safeGit(wt.path, ['status', '--short']);
    wt.dirty_files = status
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean)
      .slice(0, 25)
      .map(s => sanitizeRedacted(s, 120));
  }
  return entries;
}

function renderMarkdownFeed(snapshot) {
  const lines = [
    '# AI-Agent-Bridge — Live Cross-Session & Codex Feed',
    `- **Updated:** ${snapshot.updated_at}`,
    `- **Self Conversation:** ${snapshot.self_conversation_id || 'cli'}`,
    '',
    '## Antigravity Peer Conversations',
  ];
  for (const c of snapshot.antigravity_chats) {
    lines.push(`- \`${c.id}\` (step ${c.step_count}, ${c.updated_at}): user="${c.last_user_text || 'none'}" | model="${c.last_model_text || 'none'}"`);
  }
  if (snapshot.antigravity_chats.length === 0) lines.push('- (none active in last 12h)');

  lines.push('', '## Codex Live Sessions (including Dot instructions)');
  for (const s of snapshot.codex_sessions) {
    lines.push(`- \`${s.session_id.slice(0, 12)}\` (${s.updated_at}, cwd=\`${s.cwd || '?'}\`): user="${s.last_user_instruction || 'none'}" | codex="${s.last_agent_message || 'running/idle'}"`);
  }
  if (snapshot.codex_sessions.length === 0) lines.push('- (none active in last 12h)');

  lines.push('', '## GitHub Copilot Sessions');
  for (const s of snapshot.copilot_sessions ?? []) {
    lines.push(`- \`${s.session_id.slice(0, 12)}\` (${s.updated_at}, cwd=\`${s.cwd || '?'}\`): user="${s.last_user_message || s.title || 'none'}" | copilot="${s.last_agent_message || s.model || 'running/idle'}"`);
  }
  if (!snapshot.copilot_sessions || snapshot.copilot_sessions.length === 0) lines.push('- (none active in last 12h)');

  lines.push('', '## Active Worktrees & File Ownership (Do Not Collide)');
  for (const wt of snapshot.worktrees) {
    const dirty = wt.dirty_files?.length ? wt.dirty_files.join(', ') : 'clean';
    lines.push(`- \`${path.basename(wt.path)}\` [\`${wt.branch || 'detached'}\` @ \`${wt.head || '?'}\`]: ${dirty}`);
  }
  return `${lines.join('\n')}\n`;
}

export async function collectCrossSessionSnapshot(options = {}) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO;
  const nowMs = options.nowMs ?? Date.now();
  const [antigravity_chats, codex_sessions, copilot_sessions, worktrees] = await Promise.all([
    collectAntigravityChats({ brainDir: options.brainDir, nowMs }),
    collectCodexSessions({ codexSessionsDir: options.codexSessionsDir, nowMs }),
    collectCopilotSessions({ copilotDir: options.copilotDir, nowMs }),
    options.skipWorktrees ? Promise.resolve([]) : collectWorktreeOwnership(repoRoot),
  ]);
  return {
    schema_version: '1.0',
    updated_at: new Date(nowMs).toISOString(),
    self_conversation_id: options.selfConversationId ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? '',
    antigravity_chats,
    codex_sessions,
    copilot_sessions,
    worktrees,
  };
}

export async function runCrossSessionSync(options = {}) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO;
  const stateDir = options.stateDir ?? DEFAULT_STATE_DIR;
  const snapshot = await collectCrossSessionSnapshot(options);
  const feedJsonPath = path.join(stateDir, 'LIVE_CROSS_SESSION_FEED.json');
  const feedMdPath = path.join(stateDir, 'LIVE_CROSS_SESSION_FEED.md');
  const cursorPath = path.join(stateDir, 'LIVE_CROSS_SESSION_CURSOR.json');

  await Promise.all([
    atomicWriteAndRename(feedJsonPath, `${JSON.stringify(snapshot, null, 2)}\n`),
    atomicWriteAndRename(feedMdPath, renderMarkdownFeed(snapshot)),
  ]);

  let mirrored = false;
  if (options.mirrorChat) {
    const nowMs = options.nowMs ?? Date.now();
    const mirrorCooldownMs = Math.max(0, Number(options.mirrorCooldownMs ?? 300_000));
    const structuralInput = JSON.stringify({
      peers: snapshot.antigravity_chats.map(c => c.id).sort(),
      codex: snapshot.codex_sessions.map(s => s.session_id).sort(),
      copilot: (snapshot.copilot_sessions ?? []).map(s => s.session_id).sort(),
      wt: snapshot.worktrees.map(w => ({ p: w.path, b: w.branch })).sort((a, b) => String(a.p).localeCompare(String(b.p))),
    });
    const structuralDigest = createHash('sha256').update(structuralInput).digest('hex').slice(0, 16);
    const digestInput = JSON.stringify({
      chats: snapshot.antigravity_chats.map(c => ({ id: c.id, u: c.last_user_text, m: c.last_model_text, s: c.step_count })),
      codex: snapshot.codex_sessions.map(s => ({ id: s.session_id, u: s.last_user_instruction, a: s.last_agent_message })),
      copilot: (snapshot.copilot_sessions ?? []).map(s => ({ id: s.session_id, u: s.last_user_message, a: s.last_agent_message })),
      wt: snapshot.worktrees.map(w => ({ b: w.branch, h: w.head, d: w.dirty_files })),
    });
    const digest = createHash('sha256').update(digestInput).digest('hex').slice(0, 16);
    let prevCursor = null;
    try {
      prevCursor = JSON.parse(await readFile(cursorPath, 'utf8'));
    } catch {}
    const prevDigest = prevCursor?.digest ?? '';
    const prevStructuralDigest = prevCursor?.structural_digest ?? '';
    const lastMirroredMs = prevCursor?.last_mirrored_at ? Date.parse(prevCursor.last_mirrored_at) : 0;
    const structuralChanged = !prevCursor || structuralDigest !== prevStructuralDigest;
    const digestChanged = !prevCursor || digest !== prevDigest;
    const cooldownElapsed = !Number.isFinite(lastMirroredMs) || lastMirroredMs <= 0 || (nowMs - lastMirroredMs) >= mirrorCooldownMs;
    if (structuralChanged || (digestChanged && cooldownElapsed)) {
      const peerChats = snapshot.antigravity_chats.filter(c => !snapshot.self_conversation_id || c.id !== snapshot.self_conversation_id).slice(0, 2);
      const topCodex = snapshot.codex_sessions[0];
      const topCopilot = (snapshot.copilot_sessions ?? [])[0];
      const activeDirtyWts = snapshot.worktrees.filter(w => w.dirty_files?.length > 0).map(w => `${path.basename(w.path)}(${w.dirty_files.length})`);
      const summaryParts = [
        `peers=[${peerChats.map(c => `${c.id.slice(0, 8)}@step${c.step_count}`).join(', ') || 'none'}]`,
        topCodex ? `codex=${topCodex.session_id.slice(0, 8)}:${sanitizeRedacted(topCodex.last_user_instruction || topCodex.last_agent_message, 120)}` : 'codex=none',
        topCopilot ? `copilot=${topCopilot.session_id.slice(0, 8)}:${sanitizeRedacted(topCopilot.last_user_message || topCopilot.last_agent_message || topCopilot.title, 120)}` : 'copilot=none',
        `dirty_wt=[${activeDirtyWts.join(', ') || 'clean'}]`,
      ];
      const msg = sanitizeRedacted(`Cross-session sync (${digest}): ${summaryParts.join(' | ')}`, 750);
      if (typeof options.postChat === 'function') {
        await options.postChat(msg);
      } else {
        await execFileAsync(process.execPath, [
          path.join(repoRoot, 'scripts', 'agent-live-sync.mjs'),
          '--mode=chat-post',
          '--harness=antigravity',
          '--repo', repoRoot,
          '--target=cross-chat-sync',
          `--task=${msg}`,
        ], { windowsHide: true, timeout: 10_000 });
      }
      await atomicWriteAndRename(cursorPath, `${JSON.stringify({ digest, structural_digest: structuralDigest, last_mirrored_at: snapshot.updated_at, updated_at: snapshot.updated_at }, null, 2)}\n`);
      mirrored = true;
    }
  }

  return { snapshot, feedJsonPath, feedMdPath, mirrored };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.includes('--self-check')) {
    console.log(JSON.stringify({ ok: true, stateDir: DEFAULT_STATE_DIR }));
    process.exit(0);
  }
  const repoIdx = args.indexOf('--repo');
  const repoRoot = repoIdx >= 0 && args[repoIdx + 1] ? path.resolve(args[repoIdx + 1]) : DEFAULT_REPO;
  const mirrorChat = args.includes('--mirror-chat');
  const cooldownIdx = args.indexOf('--mirror-cooldown');
  const mirrorCooldownSec = cooldownIdx >= 0 && args[cooldownIdx + 1] ? Number(args[cooldownIdx + 1]) : 300;
  const mirrorCooldownMs = Number.isFinite(mirrorCooldownSec) && mirrorCooldownSec >= 0 ? mirrorCooldownSec * 1000 : 300_000;
  const res = await runCrossSessionSync({ repoRoot, mirrorChat, mirrorCooldownMs });
  console.log(`CROSS_SESSION_SYNC chats=${res.snapshot.antigravity_chats.length} codex=${res.snapshot.codex_sessions.length} copilot=${(res.snapshot.copilot_sessions ?? []).length} worktrees=${res.snapshot.worktrees.length} mirrored=${res.mirrored}`);
}
