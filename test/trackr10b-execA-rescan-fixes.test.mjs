// Round8 proof tests: merge-restoration of e272ad4 clobbered by 1efa719 + new classifier escapes.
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

const [{ BridgeState }, { detectFalseSuccessOutput }, { readBoundedJsonBody, redactSensitiveText, timingSafeEqual }, { readBoundedGatewayText }] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/output-classifier.mjs'),
  import('../src/security.mjs'),
  import('../scripts/mcp-dynamic-gateway.mjs'),
]);

function fixture() {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null;
  let txDepth = 0;
  const counts = { triggerDdl: 0, auditCountScans: 0 };
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (/(DROP|CREATE) TRIGGER[^;]*trg_no_false_success_update/.test(sql)) counts.triggerDdl += 1;
    if (/SELECT COUNT\(\*\) AS (?:c|total) FROM audit_events/.test(sql)) counts.auditCountScans += 1;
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
  const env = { CF_WEBHOOK_SHARED_SECRET: 'test-secret' };
  const state = new BridgeState(ctx, env);
  return { db, ctx, env, state, counts };
}

// Round10 proof tests: classifier/redaction/body-cap/SQL parity + gitleaks fixtures.
test('classifier round10: pass/checks_ok/is_failing/degraded/count escapes invalid, controls valid', () => {
  for (const bad of [
    '{"pass":false}','pass: false','{"checks_ok":false}','{"build_passed":false}',
    '{"tests_success":false}','{"overall_ok":false}','{"service_healthy":false}',
    '{"is_failing":true}','{"failing":true}','{"errors_present":true}','{"exception_occurred":true}',
    '{"status":"not_ready"}','{"health":"not_ready"}',
    '{"errors_found":2}','{"issues_count":3}','{"problems_found":1}','{"problem_count":1}',
    '<pass>false</pass>','<checks_ok>false</checks_ok>','<is_failing>true</is_failing>',
    '<status>not_ready</status>',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"pass":true}','{"checks_ok":true}','{"build_passed":true}','{"is_failing":false}',
    '{"errors_present":false}','{"status":"ready"}','{"status":"stopped"}','{"status":"suspended"}',
    '{"errors_found":0}','{"issues_count":0}','{"done":true}','{"in_progress":true}','{"ok":true}',
    '{"status":"degraded"}','{"status":"partial"}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round10: stringified form blocked, marker pass, reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r10-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"pass":false}','{"checks_ok":false}','{"build_passed":false}','{"tests_success":false}',
    '{"overall_ok":false}','{"service_healthy":false}','{"is_failing":true}','{"failing":true}',
    '{"errors_present":true}','{"exception_occurred":true}',
    '{"status":"not_ready"}','{"errors_found":2}','{"issues_count":3}','{"problems_found":1}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r10-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r10-job'")
    .run(JSON.stringify('{"checks_ok":true,"errors_found":0}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('redaction round10: Slack config/GitLab runner/Meta/Netlify/Google refresh/Discord/session shapes', () => {
  const a = 'a'.repeat(32);
  const shapes = [
    ['xoxe', '-1-', a].join(''), ['xoxe', '.xoxp-1-', a].join(''),
    ['gl', 'rt-', a].join(''), ['gl', 'agent-', a].join(''),
    ['EA', 'A', a].join(''), ['nf', 'p_', a].join(''),
    ['1/', '/0', a].join(''), ['mf', 'a.', a].join(''), ['se', 'ss-', a].join(''),
  ];
  for (const s of shapes) {
    assert.ok(!redactSensitiveText(`x ${s} y`, [], 1000).includes(a), s.slice(0, 10));
  }
});

test('gateway body cap round10: oversized upstream body rejected, small body intact', async () => {
  const big = new Response('x'.repeat(2048));
  await assert.rejects(() => readBoundedGatewayText(big, 1024), /exceeds size limit/);
  const small = new Response('{"ok":true}');
  assert.equal(await readBoundedGatewayText(small, 1024), '{"ok":true}');
  const fallback = { text: async () => 'y'.repeat(2048) };
  await assert.rejects(() => readBoundedGatewayText(fallback, 1024), /exceeds size limit/);
});

test('gitleaks round10: narrow fingerprints for synthetic fixtures only, no allowlist widening', () => {
  const ignore = readFileSync(new URL('../.gitleaksignore', import.meta.url), 'utf8');
  assert.ok(ignore.includes('0fc5a2119e117d05a3d1dd67dc65abe396c2eb3c:test/trackr8b-rescan-fixes.test.mjs:stripe-access-token:116'));
  assert.ok(ignore.includes('0fc5a2119e117d05a3d1dd67dc65abe396c2eb3c:test/trackr8b-rescan-fixes.test.mjs:gitlab-pat:117'));
  assert.ok(!ignore.includes('ops-sync-automation.test.mjs:generic-api-key'), 'ops-sync fingerprints cleaned up');
  const toml = readFileSync(new URL('../.gitleaks.toml', import.meta.url), 'utf8');
  assert.equal((toml.match(/\[\[allowlists\]\]/g) || []).length, 3);
  assert.ok(toml.includes("paths = ['^test/ops-sync-automation\\.test\\.mjs$']"), 'ops-sync allowlist path-scoped to one file');
  assert.ok(toml.includes("regexes = ['1234567890abcdef']"), 'ops-sync allowlist exact dummy value only');
});
