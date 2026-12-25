// Gemini Phase0 src-only selective implementation proof tests.
// Base main 7ef2112. $0, synthetic fixture values only (names in code,
// values invented for tests and never real credentials).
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

const { normalizePriorityClass } = await import('../src/admission.mjs');
const mesh = await import('../src/agent-mesh.mjs');
const meshConsensus = await import('../src/mesh-consensus.mjs');
const dc = await import('../src/dual-consensus.mjs');
const verdict = await import('../src/verdict.mjs');
const { verifyBearerOrOAuthToken } = await import('../src/oauth-mcp.mjs');
const { executeLlmMeshCascade } = await import('../src/llm-mesh.mjs');
const { BridgeState, OAuthState } = await import('../src/worker.mjs');

function fixture(envExtra = {}) {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null; let txDepth = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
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
      async setAlarm(v) { alarmAt = v; },
    },
  };
  const env = { CF_WEBHOOK_SHARED_SECRET: 'fixture-shared', TELEGRAM_BOT_TOKEN: 'fixture-telegram', ...envExtra };
  return { db, ctx, env, state: new BridgeState(ctx, env) };
}

function oauthFixture(envExtra = {}) {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null; let txDepth = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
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
      async setAlarm(v) { alarmAt = v; },
    },
  };
  const env = { CF_WEBHOOK_SHARED_SECRET: 'fixture-shared', TELEGRAM_BOT_TOKEN: 'fixture-telegram', ...envExtra };
  return { db, ctx, env, state: new OAuthState(ctx, env) };
}

test('admission: control requires explicit approvalConsumed, mode string alone is task', () => {
  assert.equal(normalizePriorityClass('control', { mode: 'builder-reviewer' }), 'task');
  assert.equal(normalizePriorityClass(null, { approvalConsumed: true }), 'control');
  assert.equal(normalizePriorityClass(null, { approvalConsumed: 'yes' }), 'task');
});

test('agent-mesh: sequenceGaps capped, no spread overflow; tombstone cannot suppress other origin', () => {
  assert.deepEqual(mesh.sequenceGaps([{ from: 'a', seq: 1 }, { from: 'a', seq: 100000 }], { maxGapsPerOrigin: 3 }), { a: [2, 3, 4] });
  const victim = { from: 'muse', id: '1', kind: 'mesh.task', hlc: { ms: 10, counter: 0, node: 'muse' } };
  const foreignTomb = { from: 'dot', id: '9', kind: 'mesh.tombstone', payload: { target_id: '1', target_from: 'muse' }, hlc: { ms: 20, counter: 0, node: 'dot' } };
  assert.deepEqual(mesh.mergeEnvelopeLogs([victim], [foreignTomb]).map(e => e.id), ['1', '9']);
  const ownTomb = { ...foreignTomb, from: 'muse', payload: { target_id: '1' } };
  assert.deepEqual(mesh.mergeEnvelopeLogs([victim], [ownTomb]).map(e => e.id), ['9']);
});

test('agent-mesh: conflict digests commutative; tally ignores empty choices, lone voter never majority', () => {
  const a = { from: 'muse', id: '1', kind: 'mesh.task', payload: { v: 'a' }, hlc: { ms: 1, counter: 0, node: 'muse' } };
  const b = { ...a, payload: { v: 'b' } };
  const ab = mesh.mergeEnvelopeLogsWithConflicts([a], [b]);
  const ba = mesh.mergeEnvelopeLogsWithConflicts([b], [a]);
  assert.deepEqual(ab.conflicts, ba.conflicts);
  assert.equal(ab.merged.length, 1);
  const lone = mesh.tallyMeshVotes({ participants: ['muse'], votes: [{ agent: 'muse', choice: 'A' }] });
  assert.equal(lone.majority, false); assert.equal(lone.decision, null); assert.equal(lone.label, 'single-agent');
  const empty = mesh.tallyMeshVotes({ participants: ['muse', 'dot'], votes: [
    { agent: 'muse', choice: '  ' }, { agent: 'dot', choice: 'A' }] });
  assert.deepEqual(empty.responded, ['dot']); assert.deepEqual(empty.missing, ['muse']);
  const conflicted = mesh.tallyMeshVotes({ participants: ['muse', 'dot', 'chatgpt'], votes: [
    { agent: 'muse', choice: 'A' }, { agent: 'muse', choice: 'B' },
    { agent: 'dot', choice: 'A' }, { agent: 'chatgpt', choice: 'A' }] });
  assert.deepEqual(conflicted.conflicting_voters, ['muse']);
  assert.deepEqual(conflicted.missing, [], 'conflicting voter is not missing');
});

test('mesh-consensus: conflict quarantine persists across merges', async () => {
  const a = { id: 'e1', from: 'muse', kind: 'mesh.task', payload: { v: 1 }, hlc: { ms: 1, counter: 0, node: 'muse' } };
  const forged = { ...a, payload: { v: 2 } };
  const first = await meshConsensus.mergeMeshEnvelopes([a], [forged]);
  assert.deepEqual(first.merged, []); assert.deepEqual(first.quarantine, ['e1']);
  const second = await meshConsensus.mergeMeshEnvelopes(first, [a]);
  assert.deepEqual(second.merged, [], 'quarantined id never resurrects');
  assert.equal(second.conflicts[0].id, 'e1');
});

test('dual-consensus: Egyptian negation scoped; unicode minus and thousands separators parse', () => {
  assert.equal(dc.negationConflict('الصمام مش آمن', 'الصمام آمن'), true);
  assert.equal(dc.negationConflict('not unsafe', 'safe'), false, 'wave4 scoped semantics preserved');
  const claims = dc.numericClaims('−10 bar and 1,000 kPa');
  assert.equal(claims.length, 2);
  assert.equal(claims[0].canonical, claims[1].canonical * -1);
});

test('verdict: embedded nested verdict extracted by stack parser; partial fails closed', () => {
  const inner = JSON.stringify({ verdict_version: 1, status: 'succeeded', job_id: 'j1', agent: 'muse', evidence: [{ kind: 'test', ref: 'proof' }] });
  const parsed = verdict.parseStructuredVerdict(`prose {"wrapper": ${inner}} tail`);
  assert.equal(parsed.kind, 'structured');
  const partial = JSON.stringify({ verdict_version: 1, status: 'partial', job_id: 'j1', agent: 'muse', evidence: [{ kind: 'test', ref: 'proof' }] });
  assert.equal(verdict.structuredVerdictGate(partial), 'structured_verdict_partial');
});

test('oauth: master token colliding with daemon purpose token fails closed (distinctness)', async () => {
  const env = { BRIDGE_MASTER_TOKEN: 'fixture-same', BRIDGE_DAEMON_TOKEN: 'fixture-same' };
  const req = new Request('https://example.invalid/mcp', { headers: { authorization: 'Bearer fixture-same' } });
  const denied = await verifyBearerOrOAuthToken(req, env, null, 'https://example.invalid/mcp');
  assert.equal(denied.authorized, false);
  const env2 = { BRIDGE_MASTER_TOKEN: 'fixture-master' };
  const ok = await verifyBearerOrOAuthToken(
    new Request('https://example.invalid/mcp', { headers: { authorization: 'Bearer fixture-master' } }),
    env2, null, 'https://example.invalid/mcp');
  assert.equal(ok.authorized, true); assert.equal(ok.method, 'master');
  assert.match(ok.scope, /bridge:control/);
});

test('worker oauth: invalid_scope refresh does not burn token; wrong hint still revokes; PIN multi-bucket', () => {
  const f = oauthFixture();
  const now = Date.now();
  f.state.storeOAuthToken({
    tokenHash: 'at1', clientId: 'c1', scope: 'mcp:read', audience: 'https://example.invalid/mcp',
    expiresAt: new Date(now + 3600_000).toISOString(),
    refreshTokenHash: 'rt1', refreshExpiresAt: new Date(now + 86400_000).toISOString(), familyId: 'fam1',
  });
  const bad = f.state.rotateOAuthRefreshToken({
    refreshTokenHash: 'rt1', newAccessTokenHash: 'at2', newRefreshTokenHash: 'rt2', clientId: 'c1',
    audience: 'https://example.invalid/mcp', requestedScope: 'mcp:write',
    accessExpiresAt: new Date(now + 3600_000).toISOString(), refreshExpiresAt: new Date(now + 86400_000).toISOString(),
  });
  assert.deepEqual(bad, { ok: false, reason: 'invalid_scope' });
  const good = f.state.rotateOAuthRefreshToken({
    refreshTokenHash: 'rt1', newAccessTokenHash: 'at2', newRefreshTokenHash: 'rt2', clientId: 'c1',
    audience: 'https://example.invalid/mcp', requestedScope: 'mcp:read',
    accessExpiresAt: new Date(now + 3600_000).toISOString(), refreshExpiresAt: new Date(now + 86400_000).toISOString(),
  });
  assert.equal(good.ok, true, 'token survived invalid_scope attempt');
  // Wrong hint: access token presented as refresh_token still found/revoked.
  assert.equal(f.state.getOAuthTokenClient({ tokenHash: 'at2', tokenTypeHint: 'refresh_token' }), 'c1');
  const revoked = f.state.revokeOAuthToken({ tokenHash: 'at2', tokenTypeHint: 'refresh_token' });
  assert.equal(revoked.revoked, true);
  assert.equal(f.state.verifyOAuthToken('at2').valid, false);
  // PIN buckets: array form locks every listed bucket.
  for (let i = 0; i < 5; i++) f.state.recordOAuthPinFailure(['ip:1.2.3.4', 'ip:1.2.3.4:c1']);
  assert.equal(f.state.checkOAuthPinRateLimit('ip:1.2.3.4').allowed, false);
  assert.equal(f.state.checkOAuthPinRateLimit(['ip:9.9.9.9', 'ip:1.2.3.4:c1']).allowed, false);
  f.state.resetOAuthPinFailures(['ip:1.2.3.4', 'ip:1.2.3.4:c1']);
  assert.equal(f.state.checkOAuthPinRateLimit('ip:1.2.3.4').allowed, true);
});

test('worker: consumeApproval requires task_hash binding', () => {
  const f = fixture();
  f.state.createApproval({ approvalId: 'ap1', jobKey: 'job1', action: 'builder-reviewer', channel: 'slack', messageTs: '1', taskHash: null });
  f.state.resolveApproval('ap1', { status: 'APPROVED', decidedBy: 'human' });
  const res = f.state.consumeApproval({ approvalId: 'ap1', jobKey: 'job1', action: 'builder-reviewer', taskHash: 'anything' });
  assert.equal(res.ok, false); assert.equal(res.reason, 'approval_task_mismatch');
});

test('worker: drainPendingDeliveries retries failed intent, skips consensus-session rows pre-claim', async () => {
  const f = fixture(); f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('drain-1', 'telegram', { task: 'hi', reply_target: 'telegram:12345' },
    { task: 'hi', mode: 'router', target_agent: 'codex', fallback: false, reply_target: 'telegram:12345' });
  const intent = f.state.enqueueDeliveryIntent('drain-1', 'telegram:12345', 'answer text');
  const consensusIntent = f.state.enqueueDeliveryIntent('consensus-session-1', 'telegram:12345', 'final text');
  // Age both rows past the 60s floor and mark the job intent failed once.
  f.db.prepare("UPDATE delivery_outbox SET status='failed', attempts=1, updated_at=? WHERE id=?").run(Date.now() - 120_000, intent.id);
  f.db.prepare('UPDATE delivery_outbox SET updated_at=? WHERE id=?').run(Date.now() - 120_000, consensusIntent.id);
  let sends = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { sends++; return Response.json({ ok: true, result: { message_id: sends } }); };
  try {
    const out = await f.state.drainPendingDeliveries(Date.now());
    assert.equal(out.sent, 1); assert.equal(out.skipped, 1); assert.equal(sends, 1);
  } finally { globalThis.fetch = origFetch; }
  const rows = Object.fromEntries(f.state.listDeliveryOutbox(null, { limit: 10 }).map(r => [r.job_key, r]));
  assert.equal(rows['drain-1'].status, 'sent');
  assert.equal(rows['consensus-session-1'].status, 'pending', 'unreconstructible row untouched');
  assert.equal(rows['consensus-session-1'].attempts, 0);
});

test('llm-mesh: half-open probe is single-model, no 429 retry burn', async () => {
  let calls = 0;
  const healthMap = { zai: { cooldown_until: Date.now() + 60_000, consecutive_failures: 1 } };
  await assert.rejects(executeLlmMeshCascade({
    task: 'hi', env: { ZAI_API_KEY: 'fixture-zai' }, preferredProviders: ['zai'],
    healthMap, max429Retries: 3, sleep: async () => {},
    fetchImpl: async () => { calls++; return Response.json({ error: { message: 'rate limited' } }, { status: 429, headers: { 'retry-after': '1' } }); },
  }), /zai/);
  assert.equal(calls, 1, 'probe made exactly one attempt (one model, zero 429 retries)');
});
