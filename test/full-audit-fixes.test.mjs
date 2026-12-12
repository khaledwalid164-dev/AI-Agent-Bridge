// Full-audit fix sweep (2026-12-12) proof-of-fix tests: F1-F10.
// Each test asserts the fixed behaviour from full-audit-fix-track.md.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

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

const [{ BridgeState }, { handleIngress }, { invokeOpenAiMeshProvider, clearMeshDiscoveryCache, isMeshModelAllowed },
  { detectFalseSuccessOutput }] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/ingress.mjs'),
  import('../src/llm-mesh.mjs'),
  import('../src/output-classifier.mjs'),
]);

const DAEMON = 'fullaudit-daemon-fixture';
const MASTER = 'fullaudit-master-fixture';

function fixture(extraEnv = {}) {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null;
  let txDepth = 0;
  const counts = { minSweep: 0, emailJoin: 0 };
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (/\bMIN\(/.test(sql)) counts.minSweep += 1;
    if (sql.includes('p.provider,p.daily_cap,p.max_inflight')) counts.emailJoin += 1;
    if (sql.includes(';') && sql.split(';').filter(x => x.trim()).length > 1 && params.length === 0) {
      db.exec(sql); return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params); return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = stmt.run(...params); return { rowsWritten: Number(result.changes ?? 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {}, getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        if (txDepth) return fn();
        txDepth++; db.exec('BEGIN IMMEDIATE');
        try { const out = fn(); db.exec('COMMIT'); return out; }
        catch (err) { db.exec('ROLLBACK'); throw err; } finally { txDepth--; }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(value) { alarmAt = value; },
    },
  };
  const env = { CF_WEBHOOK_SHARED_SECRET: DAEMON, BRIDGE_MASTER_TOKEN: MASTER, ...extraEnv };
  const state = new BridgeState(ctx, env);
  env.BRIDGE_STATE = { getByName: () => state };
  const mcp = (name, args, token) => handleIngress(new Request('https://bridge.test/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: args ?? {} } }),
  }), env);
  return { db, env, state, mcp, counts, getAlarm: () => alarmAt };
}

test('F1: static daemon secret gets 403 on bridge_control; master controls; daemon dispatch/claim/complete still works', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  const denied = await f.mcp('bridge_control', { mode: 'PAUSED' }, DAEMON);
  assert.equal(denied.status, 403);
  assert.match(denied.headers.get('www-authenticate'), /scope="bridge:control"/);
  assert.equal(f.state.controlMode(), 'RUNNING');

  const dispatch = await f.mcp('bridge_dispatch', { idempotency_key: 'f1-job', task: 'run', target_agent: 'codex' }, DAEMON);
  assert.equal(dispatch.status, 200);
  const claimed = f.state.claimNextJob();
  assert.equal(claimed.idempotency_key, 'f1-job');
  const done = f.state.completeJob('f1-job', { ok: true, output: 'done', provider: 'codex', lease_token: claimed.lease_token, lease_generation: claimed.lease_generation });
  assert.equal(done.status, 'succeeded');

  const paused = await f.mcp('bridge_control', { mode: 'PAUSED' }, MASTER);
  assert.equal(paused.status, 200);
  assert.equal(JSON.parse((await paused.json()).result.content[0].text).mode, 'PAUSED');
  const resumed = await f.mcp('bridge_control', { mode: 'RUNNING' }, MASTER);
  assert.equal(resumed.status, 200);
});

test('F2: lease token is high-entropy; guessed attempts-derived token rejected; holder heartbeats/completes', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('f2-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  const claimed = f.state.claimNextJob();
  assert.ok(Number.isSafeInteger(claimed.lease_token));
  assert.ok(claimed.lease_token > 2 ** 40, String(claimed.lease_token));
  assert.notEqual(claimed.lease_token, claimed.attempts);

  const guessed = claimed.attempts; // old predictable token value
  assert.equal(f.state.heartbeatJob('f2-job', { lease_token: guessed }).ok, false);
  const stale = f.state.completeJob('f2-job', { ok: true, output: 'done', provider: 'codex', lease_token: guessed });
  assert.equal(stale.updated, false);
  assert.equal(stale.stale_lease, true);

  assert.equal(f.state.heartbeatJob('f2-job', { lease_token: claimed.lease_token }).ok, true);
  const done = f.state.completeJob('f2-job', { ok: true, output: 'done', provider: 'codex', lease_token: claimed.lease_token, lease_generation: claimed.lease_generation });
  assert.equal(done.status, 'succeeded');

  // Cloud claim path also mints a random token.
  await f.state.dispatchEvent('f2-cloud', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  const cloudClaimed = f.state.claimJobForCloud('f2-cloud');
  assert.ok(cloudClaimed.lease_token > 2 ** 40);
  assert.notEqual(cloudClaimed.lease_token, claimed.lease_token);
});

test('F3: mesh model override outside $0 allowlist rejected before fetch; default/allowlisted/opt-in pass', async () => {
  let fetches = 0;
  const fetchImpl = async (_url, init) => {
    fetches += 1;
    const body = JSON.parse(init.body);
    return Response.json({ choices: [{ message: { content: `OK:${body.model}` } }] });
  };
  const env = { ZAI_API_KEY: 'zai_fixture' };
  await assert.rejects(
    invokeOpenAiMeshProvider('zai', { task: 'hi', env, model: 'glm-paid-ultra', fetchImpl }),
    /not in the \$0 allowlist/,
  );
  await assert.rejects(
    invokeOpenAiMeshProvider('zai', { task: 'hi', env: { ...env, ZAI_MODEL: 'glm-paid-ultra' }, fetchImpl }),
    /not in the \$0 allowlist/,
  );
  assert.equal(fetches, 0, 'rejected before any fetch');

  const dflt = await invokeOpenAiMeshProvider('zai', { task: 'hi', env, fetchImpl });
  assert.equal(dflt.model, 'glm-4.7-flash');
  const allowed = await invokeOpenAiMeshProvider('zai', { task: 'hi', env, model: 'glm-4.5-flash', fetchImpl });
  assert.equal(allowed.model, 'glm-4.5-flash');
  const optedIn = await invokeOpenAiMeshProvider('zai', {
    task: 'hi', env: { ...env, MESH_ALLOW_UNKNOWN_COST_MODELS: 'glm-paid-ultra' }, model: 'glm-paid-ultra', fetchImpl,
  });
  assert.equal(optedIn.model, 'glm-paid-ultra');
  assert.equal(isMeshModelAllowed('zai', 'glm-4.6v-flash', {}), true, 'union across task classes');

  // SambaNova discovery is filtered to the allowlist.
  clearMeshDiscoveryCache();
  const chatModels = [];
  const sambaFetch = async (url, init) => {
    if (String(url).endsWith('/models')) {
      return Response.json({ data: [{ id: 'Paid-Ultra-9000' }, { id: 'Meta-Llama-3.3-70B-Instruct' }] });
    }
    chatModels.push(JSON.parse(init.body).model);
    return Response.json({ choices: [{ message: { content: 'SAMBA_OK' } }] });
  };
  const samba = await invokeOpenAiMeshProvider('sambanova', {
    task: 'hi', env: { SAMBANOVA_API_KEY: 'samba_fixture' }, fetchImpl: sambaFetch,
  });
  assert.equal(samba.output, 'SAMBA_OK');
  assert.deepEqual(chatModels, ['Meta-Llama-3.3-70B-Instruct']);
  clearMeshDiscoveryCache();
});

test('F4: structured verdicts with explanation count; noun-phrase prose stays valid', () => {
  for (const s of [
    'success: false because provider down',
    'status: blocked by quota',
    'verdict: rejected for policy',
    '  success: false because provider down',
  ]) {
    assert.equal(detectFalseSuccessOutput(s).invalid, true, s);
  }
  assert.equal(detectFalseSuccessOutput('success: false alarms were eliminated').invalid, false);
  assert.equal(detectFalseSuccessOutput('This was a success: false alarms were eliminated.').invalid, false);
});

test('F5: bareword error verdicts and non-ASCII separators count; code identifiers stay valid', () => {
  for (const s of [
    'error: timeout',
    'error: TimeoutError',
    'error: timeout after 30s',
    'error: failed',
    'success：false', // fullwidth colon
    'success&#58;false',
    'success&colon;false',
    'ｓｕｃｃｅｓｓ：ｆａｌｓｅ', // fullwidth letters + colon
  ]) {
    assert.equal(detectFalseSuccessOutput(s).invalid, true, s);
  }
  assert.equal(detectFalseSuccessOutput('const x = { error: err.message }; log(x);').invalid, false);
});

test('F8: Telegram claim released on processing failure so retry reprocesses; success dedupes', async () => {
  const claimedIds = new Set();
  let upserts = 0;
  const state = {
    claimEvent: async (id, source) => {
      const key = `${source}:${id}`;
      if (claimedIds.has(key)) return false;
      claimedIds.add(key); return true;
    },
    releaseEvent: async (id, source) => claimedIds.delete(`${source}:${id}`),
    upsertClientProfile: async () => { upserts += 1; if (upserts === 1) throw new Error('state unavailable once'); },
  };
  const env = {
    TELEGRAM_WEBHOOK_SECRET: 'tg-fixture', TELEGRAM_OWNER_ID: '42',
    BRIDGE_STATE: { getByName: () => state },
  };
  const send = () => handleIngress(new Request('https://bridge.test/webhooks/telegram', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-fixture' },
    body: JSON.stringify({
      update_id: 9001,
      callback_query: { id: 'cb1', from: { id: 42 }, message: { chat: { id: 42 } }, data: 'lang:en' },
    }),
  }), env);
  assert.equal((await send()).status, 503, 'first attempt fails');
  assert.equal((await send()).status, 200, 'retry reprocesses after release');
  assert.equal(upserts, 2);
  assert.equal((await send()).status, 200, 'third delivery deduped');
  assert.equal(upserts, 2, 'no reprocessing after success');

  // Worker releaseEvent round-trip.
  const f = fixture();
  assert.equal(f.state.claimEvent('evt-1', 'telegram-update'), true);
  assert.equal(f.state.claimEvent('evt-1', 'telegram-update'), false);
  assert.equal(f.state.releaseEvent('evt-1', 'telegram-update'), true);
  assert.equal(f.state.claimEvent('evt-1', 'telegram-update'), true);
});

test('F9: claim->fail counts one attempt per cycle; dead only on 3rd', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('f9-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  const statuses = [];
  for (let cycle = 1; cycle <= 3; cycle++) {
    const claimed = f.state.claimNextJob();
    assert.equal(claimed.attempts, cycle);
    const failed = f.state.failJob('f9-job', 'transient boom', null, false, { lease_token: claimed.lease_token, lease_generation: claimed.lease_generation });
    assert.equal(failed.attempts, cycle, `cycle ${cycle} attempts`);
    statuses.push(failed.status);
    f.db.exec("UPDATE jobs SET next_run_at=0 WHERE idempotency_key='f9-job'");
  }
  assert.deepEqual(statuses, ['retry_wait', 'retry_wait', 'dead_letter']);
  assert.equal(f.state.jobStatus('f9-job').attempts, 3);
});

test('F10: non-terminal false success retries on attempts 1-2, dead-letters on 3rd', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('f10-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  const statuses = [];
  for (let cycle = 1; cycle <= 3; cycle++) {
    const claimed = f.state.claimNextJob();
    const res = f.state.completeJob('f10-job', {
      ok: true, output: '{"error":"temporary upstream glitch"}', provider: 'codex',
      lease_token: claimed.lease_token, lease_generation: claimed.lease_generation,
    });
    assert.equal(res.invalid_success, true);
    statuses.push(f.state.jobStatus('f10-job').status);
    f.db.exec("UPDATE jobs SET next_run_at=0 WHERE idempotency_key='f10-job'");
  }
  assert.deepEqual(statuses, ['retry_wait', 'retry_wait', 'dead_letter']);
});

test('F6: 100 claimEvents coalesce to one reconcile sweep; alarm still set', async () => {
  const f = fixture();
  f.state._lastReconcileSweepAt = null; // ignore constructor sweep
  f.counts.minSweep = 0;
  for (let i = 0; i < 100; i++) {
    assert.equal(f.state.claimEvent(`bulk-${i}`, 'telegram-update'), true);
  }
  assert.ok(f.counts.minSweep > 0, 'first event sweeps');
  assert.ok(f.counts.minSweep <= 15, `bounded sweep queries, got ${f.counts.minSweep}`);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(f.getAlarm() != null, 'alarm set');
  // Direct (non-coalesced) reconcile still sweeps immediately.
  const before = f.counts.minSweep;
  await f.state.reconcileAlarm(Date.now(), null, { force: true });
  assert.ok(f.counts.minSweep > before);
});

test('F7: repeated status() pays email join once per window; mutation invalidates', () => {
  const f = fixture();
  f.counts.emailJoin = 0;
  for (let i = 0; i < 50; i++) f.state.status();
  assert.equal(f.counts.emailJoin, 1);
  f.state.recordHopTelemetry(null, 'f7_probe', { agent: 'test', status: 'ok', source: 'test' });
  const after = f.state.status();
  assert.equal(f.counts.emailJoin, 2, 'telemetry invalidates cached details');
  assert.equal(after.recent_audits[0].event_type, 'f7_probe');
  const lease = f.state.routeEmail();
  assert.ok(lease?.lease_id);
  f.state.status();
  assert.equal(f.counts.emailJoin, 3, 'email route invalidates');
  f.state.releaseEmail(lease.lease_id, { ok: true, messageId: 'f7-msg-1' });
  const released = f.state.status();
  assert.equal(f.counts.emailJoin, 4, 'email release invalidates');
  assert.ok(released.email.some(row => row.used_24h >= 1));
});
