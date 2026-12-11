import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectCopilotSessions, collectCrossSessionSnapshot, runCrossSessionSync, sanitizeRedacted } from '../scripts/cross-session-sync.mjs';

const tempRoot = process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp' : os.tmpdir();

test('cross-session-sync collects peer chats, Codex prompts, redacts secrets, and deduplicates chat mirror', async t => {
  mkdirSync(tempRoot, { recursive: true });
  const sandbox = mkdtempSync(path.join(tempRoot, 'cross-sync-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const brainDir = path.join(sandbox, 'brain');
  const codexDir = path.join(sandbox, 'codex-sessions', '2026', '12', '08');
  const copilotDir = path.join(sandbox, 'copilot');
  const copilotSessDir = path.join(copilotDir, 'session-state', 'copilot-sess-1');
  const stateDir = path.join(sandbox, 'state');
  mkdirSync(path.join(brainDir, 'peer-chat-1', '.system_generated', 'logs'), { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(copilotSessDir, { recursive: true });

  const sampleKey = ['hf', '1234567890abcdefghij'].join('_');
  writeFileSync(
    path.join(brainDir, 'peer-chat-1', '.system_generated', 'logs', 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 10, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-08T21:40:00Z', content: `Sync everything and keep ${sampleKey} secret` }),
      JSON.stringify({ step_index: 11, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-08T21:40:05Z', content: 'Merged tg-evals-goose clean.' }),
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(codexDir, 'rollout-demo.jsonl'),
    [
      JSON.stringify({ timestamp: '2026-12-08T21:41:00Z', type: 'session_meta', payload: { session_id: 'codex-sess-1', cwd: 'C:\\Users\\khale\\AI-Agent-Bridge' } }),
      JSON.stringify({ timestamp: '2026-12-08T21:41:02Z', type: 'event_msg', payload: { type: 'user_message', message: 'Check worker health & live sync' } }),
      JSON.stringify({ timestamp: '2026-12-08T21:41:05Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Ready and synced.' } }),
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    path.join(copilotSessDir, 'workspace.yaml'),
    ['id: copilot-sess-1', 'cwd: C:\\Users\\khale\\AI-Agent-Bridge', 'client_name: github/copilot-cli', 'updated_at: 2026-12-08T21:42:00.000Z'].join('\n'),
    'utf8',
  );
  writeFileSync(
    path.join(copilotSessDir, 'events.jsonl'),
    [
      JSON.stringify({ type: 'user.message', data: { content: 'Implement Copilot bridge sync' } }),
      JSON.stringify({ type: 'assistant.message', data: { content: 'Copilot session synced and active.' } }),
    ].join('\n'),
    'utf8',
  );

  const posted = [];
  const res1 = await runCrossSessionSync({
    brainDir,
    codexSessionsDir: path.join(sandbox, 'codex-sessions'),
    copilotDir,
    stateDir,
    skipWorktrees: true,
    mirrorChat: true,
    postChat: async msg => { posted.push(msg); },
  });

  assert.equal(res1.mirrored, true);
  assert.equal(posted.length, 1);
  assert.equal(res1.snapshot.antigravity_chats.length, 1);
  assert.equal(res1.snapshot.codex_sessions.length, 1);
  assert.equal(res1.snapshot.copilot_sessions.length, 1);
  assert.equal(res1.snapshot.copilot_sessions[0].session_id, 'copilot-sess-1');
  assert.equal(res1.snapshot.copilot_sessions[0].last_user_message, 'Implement Copilot bridge sync');
  assert.equal(res1.snapshot.copilot_sessions[0].last_agent_message, 'Copilot session synced and active.');
  assert.equal(res1.snapshot.antigravity_chats[0].last_user_text.includes(sampleKey), false);
  assert.match(res1.snapshot.antigravity_chats[0].last_user_text, /\[REDACTED\]/);
  assert.match(readFileSync(res1.feedMdPath, 'utf8'), /Check worker health & live sync/);
  assert.match(readFileSync(res1.feedMdPath, 'utf8'), /## GitHub Copilot Sessions/);
  assert.match(readFileSync(res1.feedMdPath, 'utf8'), /Implement Copilot bridge sync/);

  const res2 = await runCrossSessionSync({
    brainDir,
    codexSessionsDir: path.join(sandbox, 'codex-sessions'),
    copilotDir,
    stateDir,
    skipWorktrees: true,
    mirrorChat: true,
    postChat: async msg => { posted.push(msg); },
  });
  assert.equal(res2.mirrored, false);
  assert.equal(posted.length, 1);

  assert.equal(sanitizeRedacted(`Bearer ${['tok', 'abcdefghijklm'].join('')}`), '[REDACTED]');
  const snap = await collectCrossSessionSnapshot({ brainDir, codexSessionsDir: path.join(sandbox, 'codex-sessions'), copilotDir, skipWorktrees: true });
  assert.equal(snap.codex_sessions[0].last_agent_message, 'Ready and synced.');
  assert.equal(snap.copilot_sessions[0].last_agent_message, 'Copilot session synced and active.');
});

test('watch-cross-sync.ps1 -SelfCheckOnly passes on Windows', { skip: process.platform !== 'win32' }, () => {
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts\\watch-cross-sync.ps1', '-SelfCheckOnly'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.match(out, /CROSS_SYNC_WATCHER_SELFCHECK ok=true/);
});

test('agent-live-sync MCP live_sync_project_brief includes cross_session_feed when present', async t => {
  mkdirSync(tempRoot, { recursive: true });
  const dir = mkdtempSync(path.join(tempRoot, 'brief-cross-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const feedPath = path.join(dir, 'feed.json');
  writeFileSync(feedPath, JSON.stringify({ updated_at: '2026-12-08T21:45:00Z', codex_sessions: [{ session_id: 'dot-codex' }] }), 'utf8');

  const input = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'live_sync_project_brief', arguments: { harness: 'codex' } } }),
  ].join('\n') + '\n';

  const proc = spawnSync(process.execPath, ['scripts/agent-live-sync.mjs', '--mcp', '--harness', 'codex'], {
    input,
    encoding: 'utf8',
    env: { ...process.env, BRIDGE_CROSS_FEED_FILE: feedPath },
    windowsHide: true,
    timeout: 15_000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  const replyLine = proc.stdout.trim().split(/\r?\n/).find(l => l.includes('"id":2'));
  assert.ok(replyLine);
  const brief = JSON.parse(JSON.parse(replyLine).result.content[0].text);
  assert.equal(brief.cross_session_feed.codex_sessions[0].session_id, 'dot-codex');
});
