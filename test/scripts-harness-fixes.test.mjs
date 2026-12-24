import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  postLiveChatMessage,
  readLiveChatMessages,
  replayLiveSyncOutbox,
  resolveLiveSyncOutboxPath,
} from '../scripts/agent-live-sync.mjs';
import { buildSanitizedChildEnv } from '../scripts/bridge-router.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp' : os.tmpdir();

function createTempRepo(prefix = 'scripts-harness-') {
  mkdirSync(tempRoot, { recursive: true });
  const dir = mkdtempSync(path.join(tempRoot, prefix));
  mkdirSync(path.join(dir, '.agents'), { recursive: true });
  writeFileSync(path.join(dir, '.agents', 'LIVE_CHAT.md'), '# Live Chat\n\n', 'utf8');
  return dir;
}

test('continuous audit avoids powershell.exe -File -Prompt quoting bug and cleans prompt files', () => {
  const source = readFileSync(path.join(repoRoot, 'scripts/run-continuous-free-audit.ps1'), 'utf8');
  assert.doesNotMatch(source, /powershell\.exe[^\n]*-File\s+\$s\s+-Prompt\s+\$p/);
  assert.match(source, /\$claudePromptFile\s*=\s*Join-Path\s+\$logDir\s+"claude-prompt-\$stamp\.txt"/);
  assert.match(source, /\$dshPromptFile\s*=\s*Join-Path\s+\$logDir\s+"dsh-prompt-\$stamp\.txt"/);
  assert.match(source, /\$musePromptFile\s*=\s*Join-Path\s+\$logDir\s+"muse-prompt-\$stamp\.txt"/);
  assert.ok(source.indexOf('$stamp =') < source.indexOf('$claudePromptFile ='));
  assert.match(source, /Remove-Item -LiteralPath \$claudePromptFile/);
  assert.match(source, /Remove-Item -LiteralPath \$dshPromptFile/);
  assert.match(source, /Remove-Item -LiteralPath \$musePromptFile/);
});

test('copilot DPAPI runner defaults to healthy $0 glm-4.7-flash model', () => {
  const source = readFileSync(path.join(repoRoot, 'scripts/run-copilot-dpapi.ps1'), 'utf8');
  assert.match(source, /\[string\]\$Model\s*=\s*'glm-4\.7-flash'/);
});

test('bridge-router buildSanitizedChildEnv enforces headless Goose modes safely', () => {
  const roEnv = buildSanitizedChildEnv('goose', {}, true);
  assert.equal(roEnv.GOOSE_MODE, 'chat');
  assert.equal(roEnv.GOOSE_ENABLE_CODE_EXECUTION, 'false');

  const priorMode = process.env.GOOSE_MODE;
  process.env.GOOSE_MODE = 'smart_approve';
  try {
    const rwEnv = buildSanitizedChildEnv('goose', {}, false);
    assert.equal(rwEnv.GOOSE_MODE, 'auto');

    const explicitEnv = buildSanitizedChildEnv('goose', { GOOSE_MODE: 'chat' }, false);
    assert.equal(explicitEnv.GOOSE_MODE, 'chat');
  } finally {
    if (priorMode === undefined) delete process.env.GOOSE_MODE;
    else process.env.GOOSE_MODE = priorMode;
  }
});

test('agent-live-sync outbox queues failed Edge posts, skips offline mode, and replays in order with maxReplay', async t => {
  const repo = createTempRepo('outbox-');
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));

  // Offline env must not write outbox
  const offlineRes = await postLiveChatMessage(repo, 'codex', 'offline message', { env: {}, fetchImpl: async () => ({ ok: true }) });
  assert.equal(offlineRes.outbox_queued, undefined);
  const outboxPath = resolveLiveSyncOutboxPath(repo, {});
  assert.equal(existsSync(outboxPath), false);

  const edgeEnv = { BRIDGE_URL: 'https://ai-agent-bridge.khaledwalid164.workers.dev', BRIDGE_MASTER_TOKEN: 'test-tok' };
  const failingFetch = async () => ({ ok: false, status: 503 });

  const r1 = await postLiveChatMessage(repo, 'codex', 'queued msg 1', { env: edgeEnv, fetchImpl: failingFetch });
  const r2 = await postLiveChatMessage(repo, 'claude-code', 'queued msg 2', { env: edgeEnv, fetchImpl: failingFetch });
  const r3 = await postLiveChatMessage(repo, 'dsh', 'queued msg 3', { env: edgeEnv, fetchImpl: failingFetch });
  assert.equal(r1.edge_synced, false);
  assert.equal(r1.outbox_queued, true);
  assert.equal(r2.outbox_queued, true);
  assert.equal(r3.outbox_queued, true);

  const rawLines = readFileSync(outboxPath, 'utf8').trim().split(/\r?\n/);
  assert.equal(rawLines.length, 3);

  const replayedMsgs = [];
  const recoveryFetch = async (_url, init) => {
    const parsed = JSON.parse(init.body);
    replayedMsgs.push(parsed.message);
    return { ok: true, json: async () => ({ ok: true, id: parsed.id, seq: replayedMsgs.length }) };
  };

  // FIX-05 persists HTTP 503 backoff to .backoff.json during postLiveChatMessage; advance clock past the 1s backoff window.
  const recoveryNow = Date.now() + 10_000;
  const firstReplay = await replayLiveSyncOutbox(repo, { env: edgeEnv, fetchImpl: recoveryFetch, maxReplay: 2, nowMs: recoveryNow });
  assert.deepEqual(firstReplay, { replayed: 2, remaining: 1, edge_synced: true });
  assert.deepEqual(replayedMsgs, ['queued msg 1', 'queued msg 2']);

  const secondReplay = await replayLiveSyncOutbox(repo, { env: edgeEnv, fetchImpl: recoveryFetch, maxReplay: 5, nowMs: recoveryNow + 1_000 });
  assert.deepEqual(secondReplay, { replayed: 1, remaining: 0, edge_synced: true });
  assert.deepEqual(replayedMsgs, ['queued msg 1', 'queued msg 2', 'queued msg 3']);
  assert.equal(existsSync(outboxPath), false);
});

test('agent-live-sync readLiveChatMessages persists per-harness last_edge_seq and sends since_seq', async t => {
  const repo = createTempRepo('cursor-seq-');
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));

  const edgeEnv = { BRIDGE_URL: 'https://ai-agent-bridge.khaledwalid164.workers.dev', BRIDGE_MASTER_TOKEN: 'test-tok' };
  const requestedUrls = [];
  const mockFetch = async url => {
    requestedUrls.push(String(url));
    if (requestedUrls.length === 1) {
      return {
        ok: true,
        json: async () => ({
          messages: [
            { seq: 41, harness: 'codex', status: 'discuss', topic: 'sync', message: 'hello 41', timestamp: '2026-12-11T05:00:00Z' },
            { seq: 42, harness: 'dsh', status: 'fixed', topic: 'sync', message: 'hello 42', timestamp: '2026-12-11T05:01:00Z' },
          ],
        }),
      };
    }
    return { ok: true, json: async () => ({ messages: [] }) };
  };

  const first = await readLiveChatMessages(repo, 10, { env: edgeEnv, fetchImpl: mockFetch, harness: 'antigravity' });
  assert.equal(first.edge_synced, true);
  assert.match(requestedUrls[0], /mode=catchup.*since_seq=0/);

  const cursor = JSON.parse(readFileSync(path.join(repo, '.agents', '.sync-cursor-antigravity.json'), 'utf8'));
  assert.equal(cursor.last_edge_seq, 42);

  await readLiveChatMessages(repo, 10, { env: edgeEnv, fetchImpl: mockFetch, harness: 'antigravity' });
  assert.match(requestedUrls[1], /since_seq=42/);
});
