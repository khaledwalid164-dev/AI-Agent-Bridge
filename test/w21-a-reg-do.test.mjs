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

const { CONSOLIDATED_FLAG_NAMES } = await import('../src/feature-flags.mjs');
const { BridgeState } = await import('../src/worker.mjs');
const { OAuthState } = await import('../src/oauth-state-do.mjs');
const { executePruneExpired, handleScheduled } = await import('../src/do-quota-guard.mjs');
const { initOAuthSchema, pruneOAuthStorage } = await import('../src/worker-gates.mjs');
const { verifyBearerOrOAuthToken } = await import('../src/oauth-mcp.mjs');
const { pruneExpiredDurableChatContext } = await import('../src/telegram-context-durable.mjs');

function makeSqlRig(db = new DatabaseSync(':memory:')) {
  const sqlLog = [];
  let txDepth = 0;
  let alarmAt = null;
  let setAlarmCalls = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    sqlLog.push(sql);
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA|EXPLAIN|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsWritten: rows.length, toArray: () => rows };
    }
    const info = stmt.run(...params);
    return { rowsWritten: Number(info.changes ?? 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil(p) { if (p && typeof p.catch === 'function') p.catch(() => {}); },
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
      async setAlarm(v) { setAlarmCalls += 1; alarmAt = v; },
    },
  };
  return {
    db,
    ctx,
    sqlLog,
    getAlarm: () => alarmAt,
    setAlarmDirect: (v) => { alarmAt = v; },
    getSetAlarmCalls: () => setAlarmCalls,
    resetSetAlarmCalls: () => { setAlarmCalls = 0; },
    close: () => db.close(),
  };
}

test('REG-01: BridgeState, OAuthState, and handleScheduled resolve consolidated feature flags', async () => {
  const rig = makeSqlRig();
  const oauthRig = makeSqlRig();
  try {
    const rawEnv = {
      BRIDGE_FEATURE_FLAGS_JSON: JSON.stringify({
        DSH_ENABLED: '1',
        GOOSE_ENABLED: true,
        TELEGRAM_ALLOW_PUBLIC_USERS: '0',
      }),
    };
    const bridge = new BridgeState(rig.ctx, rawEnv);
    const oauth = new OAuthState(oauthRig.ctx, rawEnv);
    assert.equal(bridge.env.DSH_ENABLED, '1');
    assert.equal(bridge.env.GOOSE_ENABLED, '1');
    assert.equal(bridge.env.TELEGRAM_ALLOW_PUBLIC_USERS, '0');
    assert.equal(oauth.env.DSH_ENABLED, '1');
    assert.equal(oauth.env.GOOSE_ENABLED, '1');

    let alarmPinged = 0;
    const noop = await handleScheduled(null, rawEnv);
    assert.equal(noop.mode, 'idle_noop');
    const pinged = await handleScheduled(null, {
      ...rawEnv,
      BRIDGE_SCHEDULED_ALARM_PING: '1',
      BRIDGE_STATE: { getByName: () => ({ alarm: async () => { alarmPinged += 1; } }) },
    });
    assert.equal(pinged.mode, 'alarm_pinged');
    assert.equal(alarmPinged, 1);
  } finally {
    rig.close();
    oauthRig.close();
  }
});

test('REG-03: wrangler.jsonc staging vars defines BRIDGE_FEATURE_FLAGS_JSON matching production without MUSE/CODEX', () => {
  const raw = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const config = JSON.parse(raw);
  const prodRaw = config.vars?.BRIDGE_FEATURE_FLAGS_JSON;
  const stagingRaw = config.env?.staging?.vars?.BRIDGE_FEATURE_FLAGS_JSON;
  assert.ok(prodRaw, 'production BRIDGE_FEATURE_FLAGS_JSON missing');
  assert.equal(stagingRaw, prodRaw, 'staging BRIDGE_FEATURE_FLAGS_JSON must match production');
  const parsed = JSON.parse(stagingRaw);
  for (const name of CONSOLIDATED_FLAG_NAMES) {
    assert.ok(Object.hasOwn(parsed, name), `staging missing flag ${name}`);
  }
  assert.equal(parsed.MUSE_ENABLED, undefined);
  assert.equal(parsed.CODEX_ENABLED, undefined);
});

test('REG-04: verifyBearerOrOAuthToken does not call dead legacyState.verifyOAuthToken fallback', async () => {
  let legacyCalled = false;
  const req = new Request('https://bridge.test/mcp', {
    headers: { authorization: 'Bearer ab_oauth_12345678' },
  });
  const primary = { verifyOAuthToken: async () => ({ valid: false }) };
  const legacy = { verifyOAuthToken: async () => { legacyCalled = true; return { valid: true, client_id: 'c1', scope: 'mcp:read' }; } };
  const res = await verifyBearerOrOAuthToken(req, {}, primary, 'https://bridge.test/mcp', legacy);
  assert.equal(res.authorized, false);
  assert.equal(legacyCalled, false);
});

test('DO-01 & DO-02: schema upgrade creates new indexes once, warm wake skips trigger scan/audit MAX(seq) & honors 60s sweep cooldown', () => {
  const rig = makeSqlRig();
  const realNow = Date.now;
  let clock = 1_750_000_000_000;
  Date.now = () => clock;
  try {
    new BridgeState(rig.ctx, {});
    const indexes = rig.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name);
    assert.ok(indexes.includes('idx_consensus_status_delivered'));
    assert.ok(indexes.includes('idx_tg_interests_user_chat_seen'));
    assert.ok(indexes.includes('idx_jobs_status_offline_notice'));
    assert.equal(rig.db.prepare("SELECT value FROM bridge_meta WHERE key='schema_version'").get()?.value, 'v20-b-3');

    // Warm wake (< 60s): skips sqlite_master trigger check, audit_events MAX(seq), and sweepExpiredLeases
    rig.db.prepare(
      "INSERT INTO jobs(idempotency_key,payload_json,decision_json,status,attempts,lease_until,updated_at) VALUES ('lease-warm','{}','{}','running',1,?,?)",
    ).run(clock - 5000, clock - 5000);
    const beforeWarm = rig.sqlLog.length;
    clock += 10_000;
    const warmBridge = new BridgeState(rig.ctx, {});
    const warmSql = rig.sqlLog.slice(beforeWarm).join('\n');
    assert.equal(/trg_no_false_success_update/i.test(warmSql), false, 'warm wake must skip ensureFalseSuccessTriggers');
    assert.equal(/MAX\(seq\)\s+FROM\s+audit_events/i.test(warmSql), false, 'warm wake must skip audit_events MAX(seq)');
    assert.equal(rig.db.prepare("SELECT status FROM jobs WHERE idempotency_key='lease-warm'").get()?.status, 'running', 'warm wake <60s must skip constructor sweepExpiredLeases');

    // Explicit sweepExpiredLeases still works regardless of constructor cooldown
    const explicit = warmBridge.sweepExpiredLeases(clock);
    assert.equal(explicit.swept, 1);
    assert.equal(rig.db.prepare("SELECT status FROM jobs WHERE idempotency_key='lease-warm'").get()?.status, 'retry_wait');

    // Wake >= 60s later runs constructor sweepExpiredLeases again
    rig.db.prepare(
      "INSERT INTO jobs(idempotency_key,payload_json,decision_json,status,attempts,lease_until,updated_at) VALUES ('lease-cold2','{}','{}','running',1,?,?)",
    ).run(clock - 1000, clock - 1000);
    clock += 60_000;
    new BridgeState(rig.ctx, {});
    assert.equal(rig.db.prepare("SELECT status FROM jobs WHERE idempotency_key='lease-cold2'").get()?.status, 'retry_wait');

    // Upgrade from v20-b-1 runs DO-02 index DDL once
    rig.db.exec('DROP INDEX idx_consensus_status_delivered');
    rig.db.prepare("INSERT OR REPLACE INTO bridge_meta(key, value) VALUES ('schema_version', 'v20-b-1')").run();
    clock += 1000;
    new BridgeState(rig.ctx, {});
    const upgradedIndexes = rig.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name);
    assert.ok(upgradedIndexes.includes('idx_consensus_status_delivered'));
    assert.equal(rig.db.prepare("SELECT value FROM bridge_meta WHERE key='schema_version'").get()?.value, 'v20-b-3');
  } finally {
    Date.now = realNow;
    rig.close();
  }
});

test('DO-02: reconcileAlarm filters jobs by indexed status before json_extract', async () => {
  const rig = makeSqlRig();
  try {
    const bridge = new BridgeState(rig.ctx, {
      BRIDGE_FEATURE_FLAGS_JSON: JSON.stringify({ ENABLE_LLM7_KEYLESS: '1', DSH_ENABLED: '1' }),
    });
    bridge.setControlMode('RUNNING');
    const now = Date.now();
    // Seed 1 queued job so job_status_counts gating (W39) runs the unclaimed-local query.
    rig.db.prepare(
      "INSERT INTO jobs(idempotency_key,payload_json,decision_json,status,execution_plane,attempts,updated_at) VALUES ('do02-queued','{}','{}','queued','local-daemon',0,?)",
    ).run(now);
    const before = rig.sqlLog.length;
    await bridge.reconcileAlarm(now, null, { force: true });
    const queries = rig.sqlLog.slice(before).filter(s => /json_extract/i.test(s));
    assert.ok(queries.length >= 1);
    for (const q of queries) {
      const statusIdx = q.search(/status\s*=\s*'queued'/i);
      const jsonIdx = q.search(/json_extract/i);
      assert.ok(statusIdx !== -1 && statusIdx < jsonIdx, `expected status='queued' before json_extract in: ${q}`);
    }
  } finally {
    rig.close();
  }
});

test('DO-03: executePruneExpired bounds and prunes all 8 tables with per-table try/catch', () => {
  const rig = makeSqlRig();
  try {
    new BridgeState(rig.ctx, {});
    const now = 1_750_000_000_000;
    const oldTs = now - (20 * 86_400_000);

    // 1. consensus_sessions (done+delivered vs active)
    rig.db.prepare("INSERT INTO consensus_sessions(session_id,question,status,final_text,final_delivered_at,created_at,updated_at) VALUES ('cs-old','q','done','ok',?,?,?)").run(oldTs, oldTs, oldTs);
    rig.db.prepare("INSERT INTO consensus_sessions(session_id,question,status,created_at,updated_at) VALUES ('cs-live','q','round1',?,?)").run(oldTs, oldTs);
    // 2. mesh_envelopes (expired vs fresh)
    rig.db.prepare("INSERT INTO mesh_envelopes(id,correlation_id,kind,origin,content_hash,dedup_key,envelope_json,created_at,expires_at,received_at) VALUES ('me-old','c1','vote','dsh','h1','dk1','{}',?,?,?)").run(oldTs, now - 1000, now - 1000);
    rig.db.prepare("INSERT INTO mesh_envelopes(id,correlation_id,kind,origin,content_hash,dedup_key,envelope_json,created_at,expires_at,received_at) VALUES ('me-live','c1','vote','dsh','h2','dk2','{}',?,?,?)").run(now, now + 60_000, now);
    // 3. mesh_claims (expired vs active)
    rig.db.prepare("INSERT INTO mesh_claims(correlation_id,duty,agent,claimed_at,expires_at) VALUES ('mc-old','relay','dsh',?,?)").run(oldTs, now - 1000);
    rig.db.prepare("INSERT INTO mesh_claims(correlation_id,duty,agent,claimed_at,expires_at) VALUES ('mc-live','relay','dsh',?,?)").run(now, now + 60_000);
    // 4. event_log & 5. event_deliveries & 6. event_dlq (insert 210 old dlq rows to verify LIMIT 200 cap)
    rig.db.prepare("INSERT INTO event_log(subject,dedup_key,payload_json,published_at) VALUES ('s.old','d1','{}',?),('s.new','d2','{}',?)").run(oldTs, now);
    rig.db.prepare("INSERT INTO event_deliveries(consumer,seq,deliveries,state,visible_at,updated_at) VALUES ('c1',1,1,'acked',0,?),('c1',2,1,'acked',0,?)").run(oldTs, now);
    const insDlq = rig.db.prepare("INSERT INTO event_dlq(consumer,seq,subject,reason,deliveries,advisory,created_at) VALUES ('c1',?,'s.old','err',3,'{}',?)");
    for (let i = 1; i <= 210; i += 1) insDlq.run(i, oldTs);
    rig.db.prepare("INSERT INTO event_dlq(consumer,seq,subject,reason,deliveries,advisory,created_at) VALUES ('c1',999,'s.new','err',3,'{}',?)").run(now);
    // 7. job_executor_identity (old inactive vs old active)
    rig.db.prepare("INSERT INTO jobs(idempotency_key,payload_json,decision_json,status,attempts,updated_at) VALUES ('job-active','{}','{}','running',1,?)").run(now);
    rig.db.prepare("INSERT INTO job_executor_identity(job_key,intended_agent,recorded_at) VALUES ('job-gone','dsh',?),('job-active','dsh',?)").run(oldTs, oldTs);
    // 8. client_plans (completed old vs active old)
    rig.db.prepare("INSERT INTO client_plans(id,user_id,chat_id,title,task_prompt,cadence_minutes,next_run_at,status,created_at,updated_at) VALUES ('pl-done','u1','123','t','p',0,?,'completed',?,?),('pl-act','u1','123','t','p',0,?,'active',?,?)").run(oldTs, oldTs, oldTs, now + 60_000, oldTs, oldTs);

    executePruneExpired(rig.ctx.storage.sql, {
      now,
      syncEmailInflight: () => {},
      invalidateJobsStatusCounts: () => {},
      checkpointAuditPrune: () => {},
      pruneOAuthStorage,
      pruneDurableChatContext: pruneExpiredDurableChatContext,
    });

    assert.equal(rig.db.prepare("SELECT COUNT(*) AS c FROM consensus_sessions").get().c, 1);
    assert.equal(rig.db.prepare("SELECT session_id FROM consensus_sessions").get().session_id, 'cs-live');
    assert.equal(rig.db.prepare("SELECT COUNT(*) AS c FROM mesh_envelopes").get().c, 1);
    assert.equal(rig.db.prepare("SELECT id FROM mesh_envelopes").get().id, 'me-live');
    assert.equal(rig.db.prepare("SELECT COUNT(*) AS c FROM mesh_claims").get().c, 1);
    assert.equal(rig.db.prepare("SELECT correlation_id FROM mesh_claims").get().correlation_id, 'mc-live');
    assert.equal(rig.db.prepare("SELECT COUNT(*) AS c FROM event_log").get().c, 1);
    assert.equal(rig.db.prepare("SELECT subject FROM event_log").get().subject, 's.new');
    assert.equal(rig.db.prepare("SELECT COUNT(*) AS c FROM event_deliveries").get().c, 1);
    assert.equal(rig.db.prepare("SELECT seq FROM event_deliveries").get().seq, 2);
    // 210 old - 200 bounded limit + 1 fresh = 11 remaining
    assert.equal(rig.db.prepare("SELECT COUNT(*) AS c FROM event_dlq").get().c, 11);
    assert.equal(rig.db.prepare("SELECT COUNT(*) AS c FROM job_executor_identity").get().c, 1);
    assert.equal(rig.db.prepare("SELECT job_key FROM job_executor_identity").get().job_key, 'job-active');
    assert.equal(rig.db.prepare("SELECT COUNT(*) AS c FROM client_plans").get().c, 1);
    assert.equal(rig.db.prepare("SELECT id FROM client_plans").get().id, 'pl-act');

    // Dropping one optional table must not break pruning of remaining tables
    rig.db.exec('DROP TABLE event_dlq');
    executePruneExpired(rig.ctx.storage.sql, {
      now,
      syncEmailInflight: () => {},
      invalidateJobsStatusCounts: () => {},
      checkpointAuditPrune: () => {},
      pruneOAuthStorage,
      pruneDurableChatContext: pruneExpiredDurableChatContext,
    });
  } finally {
    rig.close();
  }
});

test('DO-06 & REG-02: initOAuthSchema creates 4 indexes and pruneOAuthStorage uses per-table try/catch + LIMIT', () => {
  const rig = makeSqlRig();
  try {
    initOAuthSchema(rig.ctx.storage.sql);
    const indexes = rig.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name);
    assert.ok(indexes.includes('idx_oauth_refresh_exp'));
    assert.ok(indexes.includes('idx_oauth_consent_exp'));
    assert.ok(indexes.includes('idx_oauth_jtis_exp'));
    assert.ok(indexes.includes('idx_oauth_clients_unused'));

    const now = 1_750_000_000_000;
    const oldIso = new Date(now - 3600_000).toISOString();
    const insCode = rig.db.prepare("INSERT INTO oauth_codes(code,client_id,redirect_uri,code_challenge,scope,expires_at) VALUES (?,'c1','https://a/cb','ch','mcp:read',?)");
    for (let i = 0; i < 205; i += 1) insCode.run(`code-${i}`, oldIso);
    rig.db.prepare("INSERT INTO oauth_tokens(token_hash,client_id,scope,expires_at,created_at) VALUES ('tok-1','c1','mcp:read',?,?)").run(oldIso, oldIso);

    // Bounded default limit = 200 leaves 5 codes
    const first = pruneOAuthStorage(rig.ctx.storage.sql, now, new Date(now).toISOString());
    assert.equal(first.oauthCodes, 200);
    assert.equal(first.oauthTokens, 1);
    assert.equal(rig.db.prepare('SELECT COUNT(*) AS c FROM oauth_codes').get().c, 5);

    // Missing table does not prevent remaining tables from pruning
    rig.db.exec('DROP TABLE oauth_codes');
    rig.db.prepare("INSERT INTO oauth_tokens(token_hash,client_id,scope,expires_at,created_at) VALUES ('tok-2','c1','mcp:read',?,?)").run(oldIso, oldIso);
    const second = pruneOAuthStorage(rig.ctx.storage.sql, now, new Date(now).toISOString(), 10);
    assert.equal(second.oauthCodes, 0);
    assert.equal(second.oauthTokens, 1);
  } finally {
    rig.close();
  }
});

test('DO-10: webSocketClose calls reconcileAlarm without force: true', async () => {
  const rig = makeSqlRig();
  try {
    const bridge = new BridgeState(rig.ctx, {});
    await Promise.resolve();
    // Arm an imminent alarm (now + 5000ms) < MAINTENANCE_ALARM_MS (6h)
    const now = Date.now();
    rig.setAlarmDirect(now + 5000);
    rig.resetSetAlarmCalls();
    bridge.webSocketClose();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(rig.getSetAlarmCalls(), 0, 'should not overwrite an earlier alarm when force is omitted');
  } finally {
    rig.close();
  }
});

test('DO-11: sweepExpiredExternalHandoffs limits expired queries to LIMIT 100', () => {
  const rig = makeSqlRig();
  try {
    const bridge = new BridgeState(rig.ctx, {});
    const now = 1_750_000_000_000;
    const ins = rig.db.prepare(
      "INSERT INTO jobs(idempotency_key,payload_json,decision_json,status,target_agent,execution_plane,handoff_expires_at,updated_at) VALUES (?,'{}','{}','queued','muse','muse-connector',?,?)",
    );
    for (let i = 0; i < 105; i += 1) ins.run(`muse-${i}`, now - 1000, now - 1000);
    const first = bridge.sweepExpiredExternalHandoffs(now);
    assert.equal(first, 100);
    const second = bridge.sweepExpiredExternalHandoffs(now);
    assert.equal(second, 5);
  } finally {
    rig.close();
  }
});

test('DO-12: postLiveChat clamps future hlc_ms to now + 60_000 and handles invalid values', () => {
  const rig = makeSqlRig();
  const realNow = Date.now;
  const fixedNow = 1_750_000_000_000;
  Date.now = () => fixedNow;
  try {
    const bridge = new BridgeState(rig.ctx, {});
    const futureRes = bridge.postLiveChat({ id: 'lc-future', harness: 'dsh', message: 'hi', hlc_ms: fixedNow + 999_999_999 });
    assert.equal(futureRes.hlc_ms, fixedNow + 60_000);

    const negRes = bridge.postLiveChat({ id: 'lc-neg', harness: 'dsh', message: 'hi', hlc_ms: -500 });
    assert.equal(negRes.hlc_ms, fixedNow);

    const nanRes = bridge.postLiveChat({ id: 'lc-nan', harness: 'dsh', message: 'hi', hlc_ms: 'not-a-number' });
    assert.equal(nanRes.hlc_ms, fixedNow);

    const pastRes = bridge.postLiveChat({ id: 'lc-past', harness: 'dsh', message: 'hi', hlc_ms: fixedNow - 5000 });
    assert.equal(pastRes.hlc_ms, fixedNow - 5000);
  } finally {
    Date.now = realNow;
    rig.close();
  }
});
