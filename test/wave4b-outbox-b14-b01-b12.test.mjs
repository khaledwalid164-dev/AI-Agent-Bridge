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

const [
  { BridgeState },
  { handleIngress },
  { sha256HexSync, buildPersistedArtifactEntries },
  { executePruneExpired, readDurableMetricCount },
  { sweepExpiredPreflightJobs },
  { computeCompletionFingerprint, verifyIdempotentCompletionAck },
  { resolveTelegramPrivacyState },
] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/ingress.mjs'),
  import('../src/outbox-artifact-store.mjs'),
  import('../src/do-quota-guard.mjs'),
  import('../src/worker-quota-maintenance.mjs'),
  import('../deploy/cloud-runner-contract.mjs'),
  import('../src/telegram-identity.mjs'),
]);

function createRig(extraEnv = {}) {
  const db = new DatabaseSync(':memory:');
  const pending = [];
  let alarmAt = null;
  let txDepth = 0;
  const sqlLog = [];
  const exec = (query, ...params) => {
    sqlLog.push(String(query).trim());
    const sql = String(query).trim();
    const hasReturning = /\bRETURNING\b/i.test(sql);
    if (sql.includes(';') && sql.split(';').filter(s => s.trim()).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || hasReturning) {
      const rows = stmt.all(...params);
      return { rowsWritten: hasReturning ? rows.length : 0, toArray: () => rows };
    }
    const info = stmt.run(...params);
    return { rowsWritten: Number(info.changes ?? 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil(p) { if (p && typeof p.then === 'function') pending.push(p); },
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        if (txDepth > 0) return fn();
        txDepth += 1;
        db.exec('BEGIN IMMEDIATE');
        try {
          const out = fn();
          db.exec('COMMIT');
          return out;
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        } finally {
          txDepth -= 1;
        }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(ts) { alarmAt = ts; },
    },
  };
  const env = {
    CF_WEBHOOK_SHARED_SECRET: 'fixture-shared-secret',
    TELEGRAM_WEBHOOK_SECRET: 'fixture-tg-secret',
    TELEGRAM_BOT_TOKEN: 'fixture-tg-token',
    TELEGRAM_ALLOWED_CHAT_IDS: '123',
    BRIDGE_JOB_CALLBACK_TOKEN: 'fixture-cb-token',
    ...extraEnv,
  };
  const doInstance = new BridgeState(ctx, env);
  doInstance.setControlMode('RUNNING');
  return {
    db, env, doInstance, sqlLog,
    flush: async () => { await Promise.allSettled(pending); },
    close: () => db.close(),
  };
}

test('sha256HexSync matches node:crypto across empty, ASCII, UTF-8 Arabic, and binary inputs', () => {
  for (const input of ['', 'hello', 'مرحبا بالعالم', new Uint8Array([0, 1, 2, 255, 128])]) {
    const expected = createHash('sha256').update(input).digest('hex');
    assert.equal(sha256HexSync(input), expected);
  }
});

test('B02: callback replay and drainPendingDeliveries retry only failed item2.csv without resending text or sent parts', async () => {
  const rig = createRig();
  const prevFetch = globalThis.fetch;
  try {
    const calls = [];
    let docAttempt = 0;
    globalThis.fetch = async (url, init) => {
      const isDoc = String(url).endsWith('sendDocument');
      const label = isDoc ? init.body.get('document').name : 'text';
      if (isDoc && ++docAttempt === 2) {
        return Response.json({ ok: false, description: 'bad_request' }, { status: 400 });
      }
      calls.push(label);
      return Response.json({ ok: true, result: { message_id: calls.length } });
    };
    const fullEnv = { ...rig.env, BRIDGE_STATE: { getByName: () => rig.doInstance } };
    rig.doInstance.dispatchEvent('b02-replay', 'fixture', { task: 'Prepare' }, { mode: 'router', target_agent: 'codex', task: 'Prepare', reply_target: 'telegram:123:1' });
    const claimed = rig.doInstance.claimNextJob();
    const body = {
      ok: true,
      idempotency_key: 'b02-replay',
      provider: 'codex',
      output: 'Done.',
      lease_token: claimed.lease_token,
      lease_generation: claimed.lease_generation,
      artifacts: [1, 2, 3].map(n => ({ filename: `item${n}.csv`, base64: 'YSwxCg==' })),
    };
    const send = () => handleIngress(new Request('https://fixture.invalid/jobs/complete', {
      method: 'POST',
      headers: { authorization: `Bearer ${rig.env.BRIDGE_JOB_CALLBACK_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }), fullEnv);
    const ack1 = await (await send()).json();
    assert.equal(ack1.reply_delivery.outbox_status, 'failed');
    assert.deepEqual(calls, ['item1.csv', 'item3.csv', 'text']);

    const ack2 = await (await send()).json();
    assert.equal(ack2.reply_delivery.outbox_status, 'sent');
    assert.deepEqual(calls, ['item1.csv', 'item3.csv', 'text', 'item2.csv']);
    assert.equal(rig.doInstance.listDeliveryOutbox('b02-replay')[0].status, 'sent');

    // Also test drainPendingDeliveries path with a separate job
    calls.length = 0;
    docAttempt = 0;
    rig.doInstance.dispatchEvent('b02-drain', 'fixture', { task: 'Prepare' }, { mode: 'router', target_agent: 'codex', task: 'Prepare', reply_target: 'telegram:123:1' });
    const c2 = rig.doInstance.claimNextJob();
    const body2 = { ...body, idempotency_key: 'b02-drain', lease_token: c2.lease_token, lease_generation: c2.lease_generation };
    const ack3 = await (await handleIngress(new Request('https://fixture.invalid/jobs/complete', {
      method: 'POST',
      headers: { authorization: `Bearer ${rig.env.BRIDGE_JOB_CALLBACK_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body2),
    }), fullEnv)).json();
    assert.equal(ack3.reply_delivery.outbox_status, 'failed');
    assert.deepEqual(calls, ['item1.csv', 'item3.csv', 'text']);

    const drained = await rig.doInstance.drainPendingDeliveries(Date.now() + 120_000);
    assert.equal(drained.sent, 1);
    assert.deepEqual(calls, ['item1.csv', 'item3.csv', 'text', 'item2.csv']);
    assert.equal(rig.doInstance.listDeliveryOutbox('b02-drain')[0].status, 'sent');

    // Secret redaction inside persisted text artifacts
    const persisted = buildPersistedArtifactEntries(
      [{ filename: 'report.txt', base64: Buffer.from('token=SUPER_SECRET_123').toString('base64') }],
      { secrets: ['SUPER_SECRET_123'] },
    );
    assert.ok(!persisted[0].content_redacted.includes('SUPER_SECRET_123'));
  } finally {
    globalThis.fetch = prevFetch;
    await rig.flush();
    rig.close();
  }
});

test('B14: completeJob rejects text/file/filename/legacy mismatches and accepts exact fingerprint match', async () => {
  const rig = createRig();
  try {
    rig.doInstance.dispatchEvent('b14-job', 'fixture', { task: 'Build' }, { mode: 'router', target_agent: 'codex', task: 'Build' });
    const c = rig.doInstance.claimNextJob();
    const arts = [{ filename: 'a.csv', base64: 'YSwxCg==' }];
    const base = { ok: true, provider: 'codex', output: 'done', lease_token: c.lease_token, lease_generation: c.lease_generation, artifacts: arts };
    const r1 = rig.doInstance.completeJob('b14-job', base);
    assert.equal(r1.updated, true);

    const exact = rig.doInstance.completeJob('b14-job', base);
    assert.equal(exact.ok, true);
    assert.equal(exact.already_succeeded, true);
    assert.equal(exact.updated, false);
    assert.equal(exact.output_fingerprint, computeCompletionFingerprint({ output: 'done', artifacts: arts, lease_generation: c.lease_generation }));
    assert.equal(verifyIdempotentCompletionAck(exact, { ...base, idempotency_key: 'b14-job' }).accepted, true);

    for (const mut of [
      { ...base, output: 'tampered' },
      { ...base, artifacts: [{ filename: 'a.csv', base64: 'YSw5Cg==' }] },
      { ...base, artifacts: [{ filename: 'b.csv', base64: 'YSwxCg==' }] },
    ]) {
      const bad = rig.doInstance.completeJob('b14-job', mut);
      assert.equal(bad.ok, false);
      assert.equal(bad.updated, false);
      assert.equal(bad.output_mismatch, true);
      assert.equal(bad.error, 'output_mismatch');
    }

    // Legacy row with NULL output_fingerprint and differing output -> conflict
    rig.db.prepare('UPDATE jobs SET output_fingerprint=NULL WHERE idempotency_key=?').run('b14-job');
    const legacyBad = rig.doInstance.completeJob('b14-job', { ...base, output: 'different-legacy' });
    assert.equal(legacyBad.output_mismatch, true);
    assert.equal(legacyBad.error, 'output_mismatch');
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('B01: quota guard short-circuits status & /chat/sync with zero SQL, indexes exist, prune is LIMIT-bounded, O(1) counters hold', async () => {
  const rig = createRig();
  try {
    // Verify all 6 required SQLite indexes exist
    const idxNames = new Set(rig.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name));
    for (const name of [
      'idx_live_chat_messages_created',
      'idx_hitl_approvals_expires',
      'idx_telegram_inbox_status_updated',
      'idx_telegram_album_buffer_status_updated',
      'idx_provider_health_updated',
      'idx_client_memory_notes_expires',
    ]) {
      assert.ok(idxNames.has(name), `missing index ${name}`);
    }

    // Seed status cache then trip quota exhaustion -> zero SQL during status()
    rig.doInstance.status();
    rig.doInstance._quotaGuard.recordQuotaError(new Error('D1_ERROR: rows read quota exceeded'), Date.now());
    rig.sqlLog.length = 0;
    const cached = rig.doInstance.status();
    assert.equal(cached.quota_backoff, true);
    assert.ok(cached.retry_after_sec > 0);
    assert.equal(rig.sqlLog.length, 0, `expected zero SQL during quota backoff, got: ${rig.sqlLog.join('; ')}`);

    // /chat/sync returns HTTP 429 with Retry-After during quota exhaustion
    const syncRes = await rig.doInstance.fetch(new Request('https://do.invalid/chat/sync', {
      headers: { authorization: `Bearer ${rig.env.CF_WEBHOOK_SHARED_SECRET}` },
    }));
    assert.equal(syncRes.status, 429);
    assert.ok(Number(syncRes.headers.get('Retry-After')) >= 1);

    // Bounded LIMIT pruning deletes at most batchLimit rows per pass
    const oldTs = Date.now() - 60 * 86_400_000;
    for (let i = 0; i < 5; i += 1) {
      rig.db.prepare('INSERT INTO inbound_events(transport, event_id, received_at) VALUES (?, ?, ?)').run('test', `ev-${i}`, oldTs);
    }
    const pruned = executePruneExpired(rig.doInstance.ctx.storage.sql, {
      now: Date.now(),
      batchLimit: 2,
      albumDeadLetterRetentionMs: 86_400_000,
      inboxDeadLetterRetentionMs: 86_400_000,
      syncEmailInflight: () => {},
      invalidateJobsStatusCounts: () => {},
      checkpointAuditPrune: () => {},
      pruneOAuthStorage: () => ({ oauthCodes: 0, oauthTokens: 0 }),
      pruneDurableChatContext: () => 0,
    });
    assert.equal(pruned.inbound, 2);
    assert.equal(rig.db.prepare('SELECT COUNT(*) AS n FROM inbound_events').get().n, 3);

    // O(1) counters track audit_events and unfiltered listJobs uses job_status_counts
    rig.doInstance.recordHopTelemetry('j1', 'test_event');
    assert.equal(readDurableMetricCount(rig.doInstance.ctx.storage.sql, 'audit_row_count', 'audit_events'),
      rig.db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n);
    rig.sqlLog.length = 0;
    rig.doInstance.listJobs();
    assert.ok(!rig.sqlLog.some(q => /SELECT COUNT\(\*\) AS total FROM jobs/i.test(q)), 'unfiltered listJobs must not scan jobs');
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('B12: sweepExpiredPreflightJobs blocks stale legacy NULL-deadline queued jobs with missing key name only', async () => {
  const rig = createRig();
  try {
    const now = Date.now();
    const staleCreated = now - 25 * 3_600_000;
    rig.db.prepare(
      `INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, target_agent, offline_deadline_at, created_at, updated_at)
       VALUES (?, ?, ?, 'queued', 'sambanova', NULL, ?, ?)`,
    ).run('legacy-stale', '{}', JSON.stringify({ target_agent: 'sambanova', fallback: false }), staleCreated, staleCreated);
    rig.db.prepare(
      `INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, target_agent, offline_deadline_at, created_at, updated_at)
       VALUES (?, ?, ?, 'queued', 'sambanova', NULL, ?, ?)`,
    ).run('legacy-fresh', '{}', JSON.stringify({ target_agent: 'sambanova', fallback: false }), now - 3_600_000, now - 3_600_000);

    const out = sweepExpiredPreflightJobs(rig.doInstance, now);
    assert.equal(out.blocked, 1);
    const stale = rig.db.prepare('SELECT status, last_error, last_error_code FROM jobs WHERE idempotency_key=?').get('legacy-stale');
    assert.equal(stale.status, 'blocked');
    assert.equal(stale.last_error_code, 'MISSING_CONDITION');
    assert.equal(stale.last_error, 'Blocked: missing SAMBANOVA_API_KEY');
    const fresh = rig.db.prepare('SELECT status FROM jobs WHERE idempotency_key=?').get('legacy-fresh');
    assert.equal(fresh.status, 'queued');
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('B25: DO privacy RPC contract enforces guestGuard, persists opt-in, exports and deletes all 5 tables', async () => {
  const rig = createRig();
  try {
    const s = rig.doInstance;
    assert.equal(s.getMemoryOptIn('u1', 'c1').memory_opt_in, false);

    // guestGuard blocks writes before opt-in
    assert.equal(s.recordTelegramUser({ user_id: 'u1', chat_id: 'c1', text: 'hi', guestGuard: true }).skipped, true);
    assert.equal(s.upsertClientProfile({ user_id: 'u1', chat_id: 'c1', preferred_name: 'Guest', guestGuard: true }).skipped, true);
    assert.equal(rig.db.prepare('SELECT COUNT(*) AS n FROM telegram_users').get().n, 0);
    assert.equal(rig.db.prepare('SELECT COUNT(*) AS n FROM client_profiles').get().n, 0);

    // Opt in -> persists cleanly and unlocks writes
    s.setMemoryOptIn('u1', 'c1', true, { retentionDays: 14 });
    assert.equal(resolveTelegramPrivacyState(s.getClientProfile('u1', 'c1')).memoryEnabled, true);
    assert.equal(s.getMemoryOptIn('u1', 'c1').retention_days, 14);
    s.recordTelegramUser({ user_id: 'u1', chat_id: 'c1', text: 'remember I prefer concise replies', guestGuard: true });
    rig.db.prepare('INSERT OR REPLACE INTO telegram_chat_context(user_id, chat_id, summary_text, updated_at, expires_at) VALUES (?,?,?,?,?)').run('u1', 'c1', 'ctx', Date.now(), Date.now() + 86_400_000);

    const exported = s.exportClientData('u1', 'c1');
    assert.equal(exported.memory_opt_in, true);
    assert.ok(exported.profile);
    assert.ok(exported.telegram_user);
    assert.ok(exported.chat_context);

    const deleted = s.deleteClientData('u1', 'c1');
    assert.equal(deleted.ok, true);
    assert.equal(deleted.deleted, true);
    for (const tbl of ['client_profiles', 'telegram_users', 'client_memory_notes', 'conversation_turns', 'telegram_chat_context']) {
      assert.equal(rig.db.prepare(`SELECT COUNT(*) AS n FROM ${tbl}`).get().n, 0, `${tbl} must be empty after deleteClientData`);
    }
  } finally {
    await rig.flush();
    rig.close();
  }
});
