// Three-mind deep-examination wave (HEAD ac65199 residuals):
// 1. cloud-runner contract reads the exact daemon surface name
//    CF_WEBHOOK_SHARED_SECRET; BRIDGE_SECRET alone is rejected (N133).
// 2. No BRIDGE_SECRET alias resurrection in workflow/setup/bootstrap.
// 3. secret-scan installer retry is bounded and separate from the scan.
// 4. upsertClientProfile reconciles only on digest-relevant change.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { validateRunnerEnvironment } from '../deploy/cloud-runner-contract.mjs';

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

const { BridgeState } = await import('../src/worker.mjs');
const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');

test('runner contract: clean env with exact surface passes; BRIDGE_SECRET alone rejected', () => {
  const base = { TARGET_AGENT: 'chemeng-cloud', TASK_TEXT: 'fixture', GITHUB_EVENT_NAME: 'repository_dispatch', JOB_KEY: 'job-1', LEASE_TOKEN: '1' };
  assert.deepEqual(
    validateRunnerEnvironment({ ...base, CF_WEBHOOK_SHARED_SECRET: 'fixture-bearer' }),
    { target: 'chemeng-cloud', bridgeJob: true },
  );
  // The deleted alias must not authenticate anything anymore.
  assert.throws(() => validateRunnerEnvironment({ ...base, BRIDGE_SECRET: 'fixture-bearer' }), /CF_WEBHOOK_SHARED_SECRET/);
  assert.throws(() => validateRunnerEnvironment(base), /CF_WEBHOOK_SHARED_SECRET/);
});

test('no BRIDGE_SECRET credential alias in workflow, setup, or bootstrap', () => {
  for (const rel of ['../.github/workflows/cloud-agent-runner.yml', '../scripts/setup-windows.ps1', '../deploy/oracle-ubuntu-24x7-bootstrap.sh', '../deploy/cloud-runner-contract.mjs']) {
    const text = read(rel).replaceAll('CF_WEBHOOK_SHARED_SECRET', '').replaceAll('BRIDGE_DAEMON_SECRET', '');
    assert.equal(text.includes('BRIDGE_SECRET'), false, `${rel} still names BRIDGE_SECRET`);
  }
  // Daemon setup loads the daemon surface, never the master token.
  assert.match(read('../scripts/setup-windows.ps1'), /-Name 'BRIDGE_DAEMON_SECRET' -AsEnv/);
  assert.match(read('../deploy/oracle-ubuntu-24x7-bootstrap.sh'), /Add BRIDGE_DAEMON_SECRET to/);
});

test('secret-scan: bounded installer retry, scan steps never retried', () => {
  const wf = read('../.github/workflows/test.yml');
  assert.match(wf, /Install MIT gitleaks CLI \(bounded installer retry\)/);
  assert.match(wf, /Install betterleaks CLI v1\.10\.1 \(bounded installer retry\)/);
  // 2 secret scanners + pinned actionlint installer (F10), all bounded.
  assert.equal((wf.match(/for attempt in 1 2 3/g) || []).length, 3);
  // Checksum verified inside the retry loop (every attempt).
  assert.equal((wf.match(/sha256sum -c -/g) || []).length, 3);
  // Scans are their own steps, outside any retry loop.
  const scanStep = wf.split('Run gitleaks canary self-test and scan')[1];
  assert.ok(scanStep.indexOf('for attempt') > scanStep.indexOf('gitleaks detect --source .')
    || !scanStep.slice(0, scanStep.indexOf('Install betterleaks')).includes('for attempt'));
  assert.match(wf, /- name: Scan repository with betterleaks\n\s+if: always\(\)\n\s+run: \/tmp\/betterleaks dir \. --no-banner --exit-code 1/);
  assert.match(wf, /actionlint_1\.7\.12_linux_amd64\.tar\.gz/);
  assert.match(wf, /^\s{2}ci:/m);
  assert.match(wf, /^\s{2}merge_group:/m);
});

function createRig() {
  const db = new DatabaseSync(':memory:');
  const pending = [];
  let alarmAt = null;
  const counters = { minScans: 0, setAlarms: 0 };
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    if (/\bMIN\(/i.test(sql)) counters.minScans += 1;
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = stmt.run(...params);
    return { rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil(promise) { pending.push(promise); },
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        db.exec('SAVEPOINT deep_exam_test');
        try {
          const result = fn();
          db.exec('RELEASE deep_exam_test');
          return result;
        } catch (error) {
          db.exec('ROLLBACK TO deep_exam_test');
          db.exec('RELEASE deep_exam_test');
          throw error;
        }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(value) { counters.setAlarms += 1; alarmAt = value; },
    },
  };
  const state = new BridgeState(ctx, {});
  state.setControlMode('RUNNING');
  return {
    db, state, counters,
    async drain() { await Promise.allSettled(pending.splice(0)); },
    reset() { counters.minScans = 0; counters.setAlarms = 0; },
  };
}

test('upsertClientProfile: reconcile only on digest-relevant change', async () => {
  const rig = createRig();
  try {
    await rig.drain();
    // New profile: digest fields are being established -> reconcile.
    rig.reset();
    rig.state.upsertClientProfile({ user_id: 'u1', chat_id: 'c1', preferred_name: 'K' });
    await rig.drain();
    assert.ok(rig.counters.minScans > 0, 'new profile must reconcile');

    // Name/model-only change: eligibility/deadline cannot move.
    rig.reset();
    rig.state.upsertClientProfile({ user_id: 'u1', chat_id: 'c1', preferred_name: 'Khaled', preferred_model: 'some-model' });
    await rig.drain();
    assert.equal(rig.counters.minScans, 0, 'cosmetic upsert paid reconcile sweep');
    assert.equal(rig.counters.setAlarms, 0);

    // Re-sending identical digest fields: still no reconcile.
    rig.reset();
    rig.state.upsertClientProfile({ user_id: 'u1', chat_id: 'c1', digest_enabled: 1, digest_cadence_hours: 24 });
    await rig.drain();
    assert.equal(rig.counters.minScans, 0, 'identical digest upsert paid reconcile sweep');

    // Actual digest change: reconcile.
    rig.reset();
    rig.state.upsertClientProfile({ user_id: 'u1', chat_id: 'c1', digest_enabled: 0 });
    await rig.drain();
    assert.ok(rig.counters.minScans > 0, 'digest toggle must reconcile');

    rig.reset();
    rig.state.upsertClientProfile({ user_id: 'u1', chat_id: 'c1', digest_cadence_hours: 12 });
    await rig.drain();
    assert.ok(rig.counters.minScans > 0, 'cadence change must reconcile');
  } finally { await rig.drain(); rig.db.close(); }
});
