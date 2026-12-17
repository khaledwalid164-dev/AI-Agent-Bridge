import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

const { BridgeState, verifyPreCommitJobOutcome } = await import('../src/worker.mjs');
const { handleIngress } = await import('../src/ingress.mjs');
const { executeLlmMeshCascade } = await import('../src/llm-mesh.mjs');
const {
  AUDIT_CHAIN_GENESIS, auditEntryHash, deriveBridgeHealth,
  orderProvidersWithHalfOpen, providerCooldownMs, sha256HexSync,
  verifyAuditChain,
} = await import('../src/resilience.mjs');
// Union dedup: verdict gate retargeted to sole implementation in verdict.mjs
const { extractStructuredVerdicts, structuredVerdictGate } = await import('../src/verdict.mjs');

function createRig(env = {}) {
  const db = new DatabaseSync(':memory:');
  const pending = [];
  let alarmAt = null;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsRead: 0, rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsRead: rows.length, rowsWritten: /\bRETURNING\b/i.test(sql) ? rows.length : 0, toArray: () => rows };
    }
    const result = stmt.run(...params);
    return { rowsRead: 0, rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil(promise) { pending.push(promise); },
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        db.exec('SAVEPOINT resilb_test');
        try {
          const result = fn();
          db.exec('RELEASE resilb_test');
          return result;
        } catch (error) {
          db.exec('ROLLBACK TO resilb_test');
          db.exec('RELEASE resilb_test');
          throw error;
        }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(value) { alarmAt = value; },
    },
  };
  const state = new BridgeState(ctx, env);
  return { db, state, pending };
}

test('sha256HexSync matches node:crypto across padding boundaries and unicode', () => {
  const inputs = ['', 'abc', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'x'.repeat(119),
    'y'.repeat(100_000), 'héllo ✓ عالم', '{"event":"probe"}'];
  for (const input of inputs) {
    assert.equal(sha256HexSync(input), createHash('sha256').update(input).digest('hex'), `len=${input.length}`);
  }
});

function chainRows(count = 4) {
  const rows = [];
  let prev = AUDIT_CHAIN_GENESIS;
  for (let i = 1; i <= count; i++) {
    const row = {
      seq: i, event_type: `ev${i}`, source: 'test',
      detail: JSON.stringify({ n: i }), recorded_at: 1000 + i, prev_hash: prev,
    };
    row.entry_hash = auditEntryHash({ prevHash: prev, eventType: row.event_type, source: row.source, detail: row.detail, recordedAt: row.recorded_at });
    prev = row.entry_hash;
    rows.push(row);
  }
  return rows;
}

test('verifyAuditChain: intact, tampered, deleted, reordered, legacy prefix, trimmed anchor', () => {
  const rows = chainRows();
  assert.deepEqual(verifyAuditChain(rows).ok, true);
  assert.equal(verifyAuditChain(rows).checked, 4);

  const tampered = rows.map(r => ({ ...r }));
  tampered[1].detail = JSON.stringify({ n: 999 });
  const tamperResult = verifyAuditChain(tampered);
  assert.equal(tamperResult.ok, false);
  assert.equal(tamperResult.reason, 'entry_hash_mismatch');
  assert.equal(tamperResult.first_bad_seq, 2);

  const deleted = rows.filter(r => r.seq !== 2);
  const deleteResult = verifyAuditChain(deleted);
  assert.equal(deleteResult.ok, false);
  assert.equal(deleteResult.reason, 'prev_hash_mismatch');
  assert.equal(deleteResult.first_bad_seq, 3);

  const reordered = [rows[0], rows[2], rows[1], rows[3]];
  assert.equal(verifyAuditChain(reordered).ok, false);

  const legacy = [
    { seq: 1, event_type: 'old', source: 'test', detail: '{}', recorded_at: 1, prev_hash: null, entry_hash: null },
    ...chainRows(2).map((r, i) => ({ ...r, seq: i + 2 })),
  ];
  const legacyResult = verifyAuditChain(legacy);
  assert.equal(legacyResult.ok, true);
  assert.equal(legacyResult.legacy_prefix, 1);
  assert.equal(legacyResult.checked, 2);

  const legacyAfter = [...chainRows(2), { seq: 3, event_type: 'old', source: 't', detail: '{}', recorded_at: 3, prev_hash: null, entry_hash: null }];
  assert.equal(verifyAuditChain(legacyAfter).reason, 'legacy_row_after_chain_start');

  // Window trim: first retained row anchors on pruned predecessor.
  const trimmed = rows.slice(2);
  const trimResult = verifyAuditChain(trimmed);
  assert.equal(trimResult.ok, true);
  assert.equal(trimResult.anchored, true);
  assert.equal(trimResult.checked, 2);
});

test('DO audit chain: recorded events verify, tamper and deletion are detected', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    rig.state.recordHopTelemetry('job-1', 'probe_a', { agent: 'test', status: 'ok', source: 'test' }, 1000);
    rig.state.recordHopTelemetry('job-1', 'probe_b', { agent: 'test', status: 'ok', source: 'test' }, 2000);
    rig.state.recordHopTelemetry(null, 'probe_c', { agent: 'test', status: 'ok', source: 'test' }, 3000);
    const ok = rig.state.verifyAuditWindow();
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.ok(ok.checked >= 3);
    const page = rig.state.listAudits({ limit: 3 });
    assert.match(page.audits[0].entry_hash, /^[0-9a-f]{64}$/);
    assert.equal(page.audits[0].prev_hash, page.audits[1].entry_hash, 'newest links to previous');

    rig.db.exec("UPDATE audit_events SET detail = '{\"forged\":true}' WHERE event_type = 'probe_b'");
    const bad = rig.state.verifyAuditWindow();
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'entry_hash_mismatch');
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

test('DO audit detail: oversized extra truncates to valid JSON, secrets redacted', async () => {
  const rig = createRig({ CF_WEBHOOK_SHARED_SECRET: 'dummy-secret-value-for-test' });
  try {
    await Promise.allSettled(rig.pending);
    rig.state.recordHopTelemetry(null, 'big_extra', {
      agent: 'test', status: 'ok', source: 'test',
      extra: { blob: 'z'.repeat(9000), note: 'dummy-secret-value-for-test' },
    }, 4000);
    rig.state.recordHopTelemetry(null, 'secret_extra', {
      agent: 'test', status: 'ok', source: 'test',
      extra: { note: 'leak dummy-secret-value-for-test here' },
    }, 5000);
    const rows = rig.db.prepare('SELECT event_type, detail FROM audit_events WHERE event_type IN (?, ?) ORDER BY seq').all('big_extra', 'secret_extra');
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.ok(!row.detail.includes('dummy-secret-value-for-test'), `${row.event_type} must not store the secret`);
      assert.doesNotThrow(() => JSON.parse(row.detail), `${row.event_type} detail stays valid JSON`);
      assert.ok(row.detail.length <= 4000);
    }
    assert.equal(JSON.parse(rows[0].detail).truncated, true);
    assert.equal(rig.state.verifyAuditWindow().ok, true);
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

test('provider_health streak: failures increment, success resets', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    let row = rig.state.recordProviderHealth({ provider: 'groq', ok: false, latency_ms: 10, cooldown_until: Date.now() + 30_000, last_error: 'x' });
    assert.equal(row.consecutive_failures, 1);
    row = rig.state.recordProviderHealth({ provider: 'groq', ok: false, latency_ms: 10, cooldown_until: Date.now() + 60_000, last_error: 'x' });
    assert.equal(row.consecutive_failures, 2);
    row = rig.state.recordProviderHealth({ provider: 'groq', ok: true, latency_ms: 10, cooldown_until: 0 });
    assert.equal(row.consecutive_failures, 0);
    assert.equal(rig.state.getProviderHealthMap().groq.consecutive_failures, 0);
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

test('circuit breaker policy: escalating cooldown and single half-open probe', () => {
  assert.equal(providerCooldownMs(0), 0);
  assert.equal(providerCooldownMs(1), 30_000);
  assert.equal(providerCooldownMs(2), 60_000);
  assert.equal(providerCooldownMs(3), 120_000);
  assert.equal(providerCooldownMs(99), 15 * 60 * 1000);

  const now = 1_000_000;
  const allCooled = orderProvidersWithHalfOpen(['a', 'b', 'c'], {
    a: { cooldown_until: now + 90_000 }, b: { cooldown_until: now + 10_000 }, c: { cooldown_until: now + 50_000 },
  }, now);
  assert.deepEqual(allCooled.order, ['b'], 'exactly one probe: earliest ejection expiry');
  assert.equal(allCooled.half_open_probe, 'b');
  assert.deepEqual(allCooled.cooled, ['a', 'b', 'c']);

  const someHealthy = orderProvidersWithHalfOpen(['a', 'b'], {
    a: { cooldown_until: now + 10_000 }, b: { avg_latency_ms: 50 },
  }, now);
  assert.deepEqual(someHealthy.order, ['b']);
  assert.equal(someHealthy.half_open_probe, null);
});

test('cascade: all providers cooling still admits one half-open probe that can succeed', async () => {
  const calls = [];
  const result = await executeLlmMeshCascade({
    task: 'Say hello briefly',
    preferredProviders: ['groq', 'zai'],
    env: { GROQ_API_KEY: 'test-groq', ZAI_API_KEY: 'test-zai' },
    healthMap: {
      groq: { cooldown_until: Date.now() + 90_000, consecutive_failures: 3 },
      zai: { cooldown_until: Date.now() + 10_000, consecutive_failures: 1 },
    },
    fetchImpl: async url => {
      calls.push(new URL(url).hostname);
      return Response.json({ choices: [{ message: { content: 'hello' } }] });
    },
  });
  assert.equal(result.provider, 'zai', 'earliest-expiring ejection is the probe');
  assert.deepEqual(calls, ['api.z.ai'], 'bulkhead: cooled peers are not stampeded');
});

test('cascade: unconfigured cooled provider does not steal half-open probe from configured provider', async () => {
  const calls = [];
  const result = await executeLlmMeshCascade({
    task: 'Say hello briefly',
    preferredProviders: ['groq', 'zai'],
    // zai has earlier cooldown expiry but no key; groq is keyed and gets the probe.
    env: { GROQ_API_KEY: 'test-groq' },
    healthMap: {
      groq: { cooldown_until: Date.now() + 90_000 },
      zai: { cooldown_until: Date.now() + 10_000 },
    },
    fetchImpl: async url => {
      calls.push(new URL(url).hostname);
      return Response.json({ choices: [{ message: { content: 'hello' } }] });
    },
  });
  assert.equal(result.provider, 'groq');
  assert.deepEqual(calls, ['api.groq.com']);
});

test('cascade: repeated failure escalates cooldown from the health streak', async () => {
  const telemetry = [];
  await assert.rejects(executeLlmMeshCascade({
    task: 'Say hello briefly',
    preferredProviders: ['groq'],
    env: { GROQ_API_KEY: 'test-groq' },
    healthMap: { groq: { consecutive_failures: 2 } },
    max429Retries: 0,
    onProviderAttempt: attempt => telemetry.push(attempt),
    fetchImpl: async () => Response.json({ error: { message: 'boom' } }, { status: 400 }),
  }));
  assert.equal(telemetry.length, 1);
  const cooldown = telemetry[0].cooldown_until - Date.now();
  assert.ok(cooldown > 110_000 && cooldown <= 120_000, `3rd consecutive failure cools 120s, got ${cooldown}`);
});

test('deriveBridgeHealth: ok / degraded reasons / paused / stopped matrix', () => {
  const now = 1_000_000;
  assert.deepEqual(
    deriveBridgeHealth({ controlMode: 'RUNNING', daemonsConnected: 1, jobs: {}, email: [{ provider: 'gmail', cooldown_until: 0, daily_cap: 350, used_24h: 1, max_inflight: 10, inflight: 0 }], now }),
    { state: 'ok', degraded: false, reasons: [] },
  );
  const degraded = deriveBridgeHealth({
    controlMode: 'RUNNING', daemonsConnected: 0,
    jobs: { queued: 2, dead_letter: 1 },
    email: [
      { provider: 'gmail', cooldown_until: now + 1000, daily_cap: 350, used_24h: 0, max_inflight: 10, inflight: 0 },
      { provider: 'outlook', cooldown_until: now + 1000, daily_cap: 150, used_24h: 0, max_inflight: 3, inflight: 0 },
    ],
    now,
  });
  assert.equal(degraded.state, 'degraded');
  assert.deepEqual(degraded.reasons, ['queued_work_without_daemon', 'dead_letter_present', 'email_all_providers_unavailable']);
  assert.equal(deriveBridgeHealth({ controlMode: 'PAUSED', jobs: {}, email: [], now }).state, 'paused');
  assert.equal(deriveBridgeHealth({ controlMode: 'STOPPED', jobs: {}, email: [], now }).state, 'stopped');
  // No daemon but no waiting work is not degraded (cloud may serve).
  assert.equal(deriveBridgeHealth({ controlMode: 'RUNNING', daemonsConnected: 0, jobs: {}, email: [], now }).state, 'ok');
});

test('status() carries degraded health and audit hashes', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    rig.state.setControlMode('RUNNING');
    rig.state.recordHopTelemetry(null, 'status_probe', { agent: 'test', status: 'ok', source: 'test' }, 6000);
    const status = rig.state.status();
    assert.equal(status.health.state, 'ok');
    assert.equal(status.health.degraded, false);
    assert.match(status.recent_audits[0].entry_hash, /^[0-9a-f]{64}$/);
    rig.state.setControlMode('PAUSED');
    const paused = rig.state.status();
    assert.equal(paused.health.state, 'paused');
    assert.deepEqual(paused.health.reasons, ['control_paused']);
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

test('structured verdict gate: privileged unknown/conflict fail closed, prose untouched', () => {
  assert.equal(structuredVerdictGate('{"verdict":"maybe"}', { mode: 'builder-reviewer' }), 'structured_verdict_unknown');
  assert.equal(structuredVerdictGate('{"verdict":"approved","review":{"verdict":"rejected"}}', { mode: 'autonomous-pipeline' }), 'structured_verdict_conflict');
  assert.equal(structuredVerdictGate('{"verdict":"approved"}', { mode: 'builder-reviewer' }), null);
  assert.equal(structuredVerdictGate('Implemented the fix and tests pass.', { mode: 'builder-reviewer' }), 'structured_verdict_missing');
  assert.equal(structuredVerdictGate('{"verdict":"maybe"}', { mode: 'router' }), null);
  assert.deepEqual(extractStructuredVerdicts('plain prose'), []);

  // Wired into the pre-commit gate; classifier verdicts still win first.
  assert.equal(verifyPreCommitJobOutcome('{"verdict":"maybe"}', { mode: 'builder-reviewer' }).invalid, true);
  assert.equal(verifyPreCommitJobOutcome('{"verdict":"approved","summary":"done"}', { mode: 'builder-reviewer' }).invalid, false);
  assert.equal(verifyPreCommitJobOutcome('Done. All checks pass.', { mode: 'autonomous-pipeline' }).invalid, false);
});

test('GET /admin/audits?verify=1 is master-only and returns chain verification', async () => {
  const env = {
    BRIDGE_MASTER_TOKEN: 'dummy-master-for-test',
    BRIDGE_STATE: {
      getByName: () => ({
        listAudits: async () => ({ audits: [], total: 0, limit: 50, offset: 0, has_more: false }),
        verifyAuditWindow: async () => ({ ok: true, checked: 3, legacy_prefix: 0, anchored: false, retained: 3 }),
      }),
    },
  };
  const unauth = await handleIngress(new Request('https://bridge.test/admin/audits?verify=1'), env);
  assert.equal(unauth.status, 401);
  const auth = await handleIngress(new Request('https://bridge.test/admin/audits?verify=1', {
    headers: { authorization: 'Bearer dummy-master-for-test' },
  }), env);
  assert.equal(auth.status, 200);
  const body = await auth.json();
  assert.equal(body.chain_verification.ok, true);
  assert.equal(body.chain_verification.checked, 3);
  const plain = await handleIngress(new Request('https://bridge.test/admin/audits', {
    headers: { authorization: 'Bearer dummy-master-for-test' },
  }), env);
  assert.equal((await plain.json()).chain_verification, undefined, 'no verify cost without opt-in');
});
