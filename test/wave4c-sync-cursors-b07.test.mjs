import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    if (specifier.endsWith('.sql')) return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-workers-stub:DurableObject') {
      return { format: 'module', shortCircuit: true, source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
    }
    if (url.endsWith('.sql')) {
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    }
    return nextLoad(url, context);
  },
});

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { BridgeState } = await import('../src/worker.mjs');
const {
  clearEdgeChatSyncCache,
  readLiveChatMessages,
  resolveEdgeChatSyncConfig,
} = await import('../scripts/agent-live-sync.mjs');
const { resolveHarness } = await import('../scripts/run-hook.mjs');

function createBridgeState() {
  const db = new DatabaseSync(':memory:');
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsRead: 0, rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsRead: rows.length, rowsWritten: 0, toArray: () => rows };
    }
    const res = stmt.run(...params);
    return { rowsRead: 0, rowsWritten: Number(res.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {},
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync: fn => fn(),
      async getAlarm() { return null; },
      async setAlarm() {},
    },
  };
  const state = new BridgeState(ctx, {});
  state.setControlMode('RUNNING');
  return { state, close: () => db.close() };
}

test('W4-C same-reader-1/2/4/8: concurrent reads serialize dedup+cursor and deliver each message once', async t => {
  for (const n of [1, 2, 4, 8]) {
    const { state, close } = createBridgeState();
    const dir = mkdtempSync(path.join(os.tmpdir(), `w4c-overlap-${n}-`));
    mkdirSync(path.join(dir, '.agents'));
    t.after(() => {
      close();
      rmSync(dir, { recursive: true, force: true });
    });

    const env = { BRIDGE_URL: 'https://fixture.invalid', BRIDGE_MASTER_TOKEN: 'fake', BRIDGE_AUTO_DPAPI: '0', AI_BRIDGE_WORKSPACE: dir };
    for (let i = 1; i <= 40; i += 1) {
      state.postLiveChat({ id: `evt${i}`, harness: 'codex', message: `unique_${i}` });
    }

    let release;
    let started = 0;
    const barrier = new Promise(resolve => { release = resolve; });
    const timer = setTimeout(release, 1500);
    const fetchImpl = async u => {
      if (++started >= n) release();
      await barrier;
      return Response.json(state.getLiveChat(Object.fromEntries(new URL(u).searchParams)));
    };
    const once = () => readLiveChatMessages(dir, 40, { env, harness: 'goose', fetchImpl });
    const responses = await Promise.all(Array.from({ length: n }, once));
    clearTimeout(timer);

    const msgs = responses.flatMap(x => x.messages).map(text => text.match(/unique_(\d+)/)?.[1]);
    assert.ok(msgs.every(Boolean));
    const unique = new Set(msgs).size;
    assert.equal(unique, 40, `n=${n} unique`);
    assert.equal(msgs.length, 40, `n=${n} total returned (no duplicates)`);
    assert.equal((await once()).messages.length, 0, `n=${n} follow-up must be 0`);
  }
});

test('W4-C epoch-changes: resetting stream_epoch delivers new stream without stale suppression', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w4c-epochs-'));
  mkdirSync(path.join(dir, '.agents'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const env = { BRIDGE_URL: 'https://fixture.invalid', BRIDGE_MASTER_TOKEN: 'fake', BRIDGE_AUTO_DPAPI: '0', AI_BRIDGE_WORKSPACE: dir };
  const totals = [];
  for (const [epoch, count] of [['first', 30], ['second', 3], ['third', 1]]) {
    const fetchImpl = async u => {
      const since = Number(new URL(u).searchParams.get('since_seq'));
      const messages = Array.from({ length: count }, (_, i) => ({ id: `e${i}`, seq: i + 1, harness: 'fixture', message: `value${i}` })).filter(x => x.seq > since);
      return Response.json({ messages, has_more: false, next_since_seq: count, stream_epoch: epoch });
    };
    const once = async () => (await readLiveChatMessages(dir, 30, { env, harness: 'goose', fetchImpl })).messages.length;
    totals.push([await once(), await once()]);
  }
  assert.deepEqual(totals, [[30, 0], [3, 0], [1, 0]]);
});

test('W4-C concurrent-reader: slow read(5) never deadlocks fast read(20) and never regresses cursor', async t => {
  const { state, close } = createBridgeState();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w4c-race-'));
  mkdirSync(path.join(dir, '.agents'));
  t.after(() => {
    close();
    rmSync(dir, { recursive: true, force: true });
  });

  const env = { BRIDGE_URL: 'https://fixture.invalid', BRIDGE_MASTER_TOKEN: 'fake', BRIDGE_AUTO_DPAPI: '0', AI_BRIDGE_WORKSPACE: dir };
  for (let i = 1; i <= 20; i += 1) {
    state.postLiveChat({ id: `evt${i}`, harness: 'codex', message: `event_${i}` });
  }
  let notify;
  let release;
  const started = new Promise(resolve => { notify = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const fetchImpl = async u => Response.json(state.getLiveChat(Object.fromEntries(new URL(u).searchParams)));
  const readN = (n, impl) => readLiveChatMessages(dir, n, { env, harness: 'goose', fetchImpl: impl });

  const slow = readN(5, async u => {
    notify();
    await wait;
    return fetchImpl(u);
  });
  await started;
  const fast = await readN(20, fetchImpl);
  const cursorPath = path.join(dir, '.agents', '.sync-cursor-goose.json');
  const afterFast = JSON.parse(readFileSync(cursorPath, 'utf8')).last_edge_seq;
  release();
  await slow;
  const afterSlow = JSON.parse(readFileSync(cursorPath, 'utf8')).last_edge_seq;
  const next = await readN(20, fetchImpl);

  assert.equal(fast.messages.length, 20);
  assert.equal(afterFast, 20);
  assert.equal(afterSlow, 20);
  assert.equal(next.messages.length, 0);
});

test('W4-C write-fault: cursor write failure surfaces warning/uncommitted status, leaves no temp files, and recovers', async t => {
  const { state, close } = createBridgeState();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w4c-fault-'));
  const agentsDir = path.join(dir, '.agents');
  const cursorPath = path.join(agentsDir, '.sync-cursor-goose.json');
  mkdirSync(cursorPath, { recursive: true });
  t.after(() => {
    close();
    rmSync(dir, { recursive: true, force: true });
  });

  const env = { BRIDGE_URL: 'https://fixture.invalid', BRIDGE_MASTER_TOKEN: 'fake', BRIDGE_AUTO_DPAPI: '0', AI_BRIDGE_WORKSPACE: dir };
  state.postLiveChat({ id: 'one', harness: 'codex', message: 'test event' });
  const fetchImpl = async u => Response.json(state.getLiveChat(Object.fromEntries(new URL(u).searchParams)));

  for (let i = 0; i < 2; i += 1) {
    const r = await readLiveChatMessages(dir, 30, { env, harness: 'goose', fetchImpl });
    assert.equal(r.edge_synced, false);
    assert.equal(r.cursor_persisted, false);
    assert.ok(r.cursor_error);
    assert.match(r.warning, /cursor_write_failed/);
    assert.equal(statSync(cursorPath, { throwIfNoEntry: false })?.isFile() || false, false);
    assert.deepEqual(readdirSync(agentsDir).filter(name => name.endsWith('.tmp')), []);
  }

  rmdirSync(cursorPath);
  const recovered = await readLiveChatMessages(dir, 30, { env, harness: 'goose', fetchImpl });
  assert.equal(recovered.edge_synced, true);
  assert.equal(recovered.messages.length, 1);
  assert.equal(statSync(cursorPath, { throwIfNoEntry: false })?.isFile() || false, true);

  const followUp = await readLiveChatMessages(dir, 30, { env, harness: 'goose', fetchImpl });
  assert.equal(followUp.messages.length, 0);
});

test('W4-C workspace-switch and endpoint isolation namespace cursors without cross-scope leakage', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w4c-scopes-'));
  mkdirSync(path.join(dir, '.agents'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const counts = [];
  const headers = [];
  for (const name of ['alpha', 'beta', 'alpha', 'beta']) {
    const env = { BRIDGE_URL: 'https://fixture.invalid', BRIDGE_MASTER_TOKEN: 'fake', BRIDGE_AUTO_DPAPI: '0', AI_BRIDGE_WORKSPACE: dir, BRIDGE_WORKSPACE_ID: name };
    const fetchImpl = async (u, opt) => {
      headers.push(new Headers(opt.headers).get('x-bridge-workspace'));
      const since = Number(new URL(u).searchParams.get('since_seq'));
      return Response.json({ stream_epoch: name, has_more: false, next_since_seq: 1, messages: since ? [] : [{ seq: 1, id: 'x', harness: 'fixture', message: `event_${name}` }] });
    };
    const r = await readLiveChatMessages(dir, 30, { env, harness: 'goose', fetchImpl });
    counts.push(r.messages.length);
  }
  assert.deepEqual(counts, [1, 1, 0, 0]);
  assert.deepEqual(headers, ['alpha', 'beta', 'alpha', 'beta']);

  // Distinct endpoints with same workspace ID must remain isolated as well.
  const epCounts = [];
  for (const base of ['https://ep-a.invalid', 'https://ep-b.invalid', 'https://ep-a.invalid', 'https://ep-b.invalid']) {
    const env = { BRIDGE_URL: base, BRIDGE_MASTER_TOKEN: 'fake', BRIDGE_AUTO_DPAPI: '0', AI_BRIDGE_WORKSPACE: dir, BRIDGE_WORKSPACE_ID: 'shared' };
    const fetchImpl = async u => {
      const since = Number(new URL(u).searchParams.get('since_seq'));
      return Response.json({ stream_epoch: 'ep', has_more: false, next_since_seq: 1, messages: since ? [] : [{ seq: 1, id: 'e1', harness: 'fixture', message: base }] });
    };
    epCounts.push((await readLiveChatMessages(dir, 30, { env, harness: 'goose', fetchImpl })).messages.length);
  }
  assert.deepEqual(epCounts, [1, 1, 0, 0]);
});

test('W4-C harness identity: refuses silent cli collapse and isolates explicit tools', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w4c-harness-'));
  mkdirSync(path.join(dir, '.agents'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const tools = ['codex', 'antigravity', 'goose'];
  for (const tool of tools) {
    const env = { BRIDGE_URL: 'https://fixture.invalid', BRIDGE_MASTER_TOKEN: 'fake', BRIDGE_AUTO_DPAPI: '0', AI_BRIDGE_WORKSPACE: dir };
    const harness = resolveHarness('agent-live-sync', { env });
    assert.equal(harness, null);
    const r = await readLiveChatMessages(dir, 30, {
      env,
      harness,
      fetchImpl: async u => {
        const done = Number(new URL(u).searchParams.get('since_seq')) > 0;
        return Response.json({ stream_epoch: 'demo', has_more: false, next_since_seq: 1, messages: done ? [] : [{ seq: 1, id: 'a', harness: 'fixture', message: 'event_1' }] });
      },
    });
    assert.equal(r.messages.length, 1);
  }
  assert.equal(statSync(path.join(dir, '.agents', '.sync-cursor-cli.json'), { throwIfNoEntry: false }), undefined);

  for (const tool of tools) {
    const env = { BRIDGE_URL: 'https://fixture.invalid', BRIDGE_MASTER_TOKEN: 'fake', BRIDGE_AUTO_DPAPI: '0', AI_BRIDGE_WORKSPACE: dir, BRIDGE_HARNESS: tool };
    const harness = resolveHarness('agent-live-sync', { env });
    assert.equal(harness, tool);
    const r = await readLiveChatMessages(dir, 30, {
      env,
      harness,
      fetchImpl: async u => {
        const done = Number(new URL(u).searchParams.get('since_seq')) > 0;
        return Response.json({ stream_epoch: 'demo', has_more: false, next_since_seq: 1, messages: done ? [] : [{ seq: 1, id: 'a', harness: 'fixture', message: 'event_1' }] });
      },
    });
    assert.equal(r.messages.length, 1);
  }

  // CLI run-hook fails closed when no explicit harness is provided.
  const cleanEnv = { ...process.env };
  delete cleanEnv.BRIDGE_HARNESS;
  const refused = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'run-hook.mjs'), 'agent-live-sync', '--mode=pre-tool'], {
    env: cleanEnv,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 10_000,
  });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Explicit harness identity is required/);
});

test('W4-C B07: agent-live-sync removes hardcoded owner domain and fails closed without explicit endpoint', () => {
  clearEdgeChatSyncCache();
  const src = readFileSync(path.join(REPO_ROOT, 'scripts', 'agent-live-sync.mjs'), 'utf8');
  assert.doesNotMatch(src, /khaledwalid164/);

  const noUrlWithDpapi = resolveEdgeChatSyncConfig(
    { BRIDGE_AUTO_DPAPI: '1' },
    { platform: 'win32', existsSyncImpl: () => true, readSecretImpl: () => 'mock-value' },
  );
  assert.equal(noUrlWithDpapi, null);

  assert.equal(resolveEdgeChatSyncConfig({}, { existsSyncImpl: () => false }), null);

  const customVault = resolveEdgeChatSyncConfig(
    { BRIDGE_AUTO_DPAPI: '1' },
    {
      platform: 'win32',
      existsSyncImpl: () => true,
      readSecretImpl: name => (name === 'BRIDGE_WORKER_URL' ? 'https://self-hosted.example.invalid' : 'tok'),
    },
  );
  assert.deepEqual(customVault, { baseUrl: 'https://self-hosted.example.invalid', token: 'tok' });
});
