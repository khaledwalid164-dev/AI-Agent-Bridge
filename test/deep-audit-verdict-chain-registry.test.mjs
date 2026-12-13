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

const { BridgeState } = await import('../src/worker.mjs');
const { detectFalseSuccessOutput, VALID_TARGET_AGENTS } = await import('../src/cloud-executor.mjs');
const { parseStructuredVerdict, validateStructuredVerdict, structuredVerdictGate } = await import('../src/verdict.mjs');
// Union dedup: chain retargeted to sole implementation in resilience.mjs
const { sha256HexSync, auditEntryHash, verifyAuditChain: verifyAuditChainRows, AUDIT_CHAIN_GENESIS } = await import('../src/resilience.mjs');
const { validateAgentRegistry, validateAccessMatrix, canAccess } = await import('../src/registry.mjs');
const { dispatchGitHubCloudRunner } = await import('../src/antigravity-adapter.mjs');
const { validateRunnerEnvironment } = await import('../deploy/cloud-runner-contract.mjs');

function createRig(db = new DatabaseSync(':memory:')) {
  const pending = [];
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
    const result = stmt.run(...params);
    return { rowsRead: 0, rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil(promise) { pending.push(promise); },
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        db.exec('SAVEPOINT deep_audit_test');
        try {
          const result = fn();
          db.exec('RELEASE deep_audit_test');
          return result;
        } catch (error) {
          db.exec('ROLLBACK TO deep_audit_test');
          db.exec('RELEASE deep_audit_test');
          throw error;
        }
      },
      async getAlarm() { return null; },
      async setAlarm() {},
    },
  };
  return { db, state: new BridgeState(ctx, {}), ctx };
}

// ---- Structured verdict v1 ----

test('verdict: valid succeeded with evidence passes gate and classifier', () => {
  const out = JSON.stringify({ verdict_version: 1, agent: 'muse', status: 'succeeded', evidence: [{ kind: 'commit', ref: 'abc1234' }, { kind: 'test', ref: '800/789' }] });
  assert.equal(structuredVerdictGate(out), 'structured_ok');
  assert.equal(detectFalseSuccessOutput(out).invalid, false);
  const fenced = 'Done.\n```json\n' + out + '\n```';
  assert.equal(parseStructuredVerdict(fenced).kind, 'structured');
  assert.equal(detectFalseSuccessOutput(fenced).invalid, false);
});

test('verdict: succeeded without evidence / with error / unknown keys fail closed', () => {
  for (const bad of [
    { verdict_version: 1, status: 'succeeded' },
    { verdict_version: 1, status: 'succeeded', evidence: [], },
    { verdict_version: 1, status: 'succeeded', evidence: [{ kind: 'commit', ref: 'x' }], error: { code: 'E' } },
    { verdict_version: 1, status: 'succeeded', evidence: [{ kind: 'commit', ref: 'x' }], extra: 1 },
    { verdict_version: 2, status: 'succeeded', evidence: [{ kind: 'commit', ref: 'x' }] },
    { verdict_version: 1, status: 'great', evidence: [{ kind: 'commit', ref: 'x' }] },
    { verdict_version: 1, status: 'failed' },
  ]) {
    assert.equal(validateStructuredVerdict(bad).ok, false, JSON.stringify(bad));
    const res = detectFalseSuccessOutput(JSON.stringify(bad));
    assert.equal(res.invalid, true, JSON.stringify(bad));
    assert.equal(res.reason, 'structured_verdict_invalid');
  }
});

test('verdict: failed/blocked/unknown structured verdicts are never success', () => {
  for (const [status, reason] of [['failed', 'structured_verdict_failed'], ['blocked', 'structured_verdict_failed'], ['unknown', 'structured_verdict_unknown']]) {
    const out = JSON.stringify({ verdict_version: 1, status, error: { code: 'X', retryable: false } });
    const res = detectFalseSuccessOutput(`All good!\n${out}`);
    assert.equal(res.invalid, true);
    assert.equal(res.reason, reason);
  }
  const partial = JSON.stringify({ verdict_version: 1, status: 'partial', evidence: [{ kind: 'file', ref: 'a.md' }] });
  assert.equal(structuredVerdictGate(partial), 'structured_verdict_partial'); // partial is never success
});

test('verdict: malformed marker fails closed; no marker keeps legacy behavior', () => {
  assert.equal(detectFalseSuccessOutput('{"verdict_version": 1, "status": "succeeded",').invalid, true);
  assert.equal(detectFalseSuccessOutput('verdict_version: 1 but prose only, trust me').reason, 'structured_verdict_invalid');
  assert.equal(parseStructuredVerdict('plain success prose').kind, 'absent');
  assert.equal(detectFalseSuccessOutput('Task complete, all checks passed.').invalid, false);
  // Valid structured success does NOT bypass the legacy scan.
  const sneaky = JSON.stringify({ verdict_version: 1, status: 'succeeded', evidence: [{ kind: 'commit', ref: 'x' }] }) + '\n{"error": "boom"}';
  assert.equal(detectFalseSuccessOutput(sneaky).invalid, true);
});

// ---- Audit hash-chain ----

test('audit-chain: sync SHA-256 matches known vectors and crypto.subtle', async () => {
  assert.equal(sha256HexSync(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256HexSync('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const long = 'x'.repeat(5000) + '✓'.repeat(100);
  const subtle = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(long)))]
    .map(b => b.toString(16).padStart(2, '0')).join('');
  assert.equal(sha256HexSync(long), subtle);
});

test('audit-chain: worker rows chain, verify, and tamper/delete is detected', () => {
  const { db, state } = createRig();
  for (let i = 0; i < 5; i += 1) {
    state.recordHopTelemetry(null, `chain_probe_${i}`, { agent: 'test', status: 'ok', source: 'test' }, 1_700_000_000_000 + i);
  }
  const page = state.listAudits({ limit: 5 });
  assert.match(page.chain.head_hash, /^[0-9a-f]{64}$/);
  assert.equal(page.audits[0].entry_hash, page.chain.head_hash);
  const ok = state.verifyAuditWindow();
  assert.equal(ok.ok, true);
  assert.equal(ok.checked, 5);
  assert.equal(ok.anchored, false); assert.equal(ok.head_hash, page.chain.head_hash);

  // Edit a middle row -> entry hash mismatch.
  db.prepare("UPDATE audit_events SET detail='{\"job_id\":null,\"event\":\"forged\"}' WHERE seq=3").run();
  const edited = state.verifyAuditWindow();
  assert.equal(edited.ok, false);
  assert.equal(edited.first_bad_seq, 3);
  assert.equal(edited.reason, 'entry_hash_mismatch');
});

test('audit-chain: deleted middle row breaks linkage; legacy rows counted', () => {
  const mk = (seq, prev, detail) => ({
    seq, event_type: 'e', source: 's', detail, recorded_at: seq,
    prev_hash: prev, entry_hash: auditEntryHash({ prevHash: prev, eventType: 'e', source: 's', detail, recordedAt: seq }),
  });
  const r1 = mk(1, AUDIT_CHAIN_GENESIS, '{}');
  const r2 = mk(2, r1.entry_hash, '{}');
  const r3 = mk(3, r2.entry_hash, '{}');
  assert.equal(verifyAuditChainRows([r1, r2, r3]).ok, true);
  const deleted = verifyAuditChainRows([r1, r3]);
  assert.equal(deleted.ok, false);
  assert.equal(deleted.reason, 'prev_hash_mismatch');
  const legacy = verifyAuditChainRows([{ seq: 0, event_type: 'e', source: 's', detail: '{}', recorded_at: 0, prev_hash: null, entry_hash: null }, r1]);
  assert.equal(legacy.ok, true);
  assert.equal(legacy.legacy_prefix, 1);
  // Pruned window: first retained row anchors on its prev_hash.
  assert.equal(verifyAuditChainRows([r2, r3]).ok, true);
});

// ---- Registry / access matrix / templates ----

test('registry: agents.json validates and matches VALID_TARGET_AGENTS exactly', () => {
  const registry = JSON.parse(readFileSync(new URL('../registry/agents.json', import.meta.url), 'utf8'));
  assert.deepEqual(validateAgentRegistry(registry), { ok: true, issues: [] });
  assert.deepEqual(
    registry.agents.map(a => a.name).sort(),
    [...VALID_TARGET_AGENTS].sort(),
  );
  const trio = registry.agents.filter(a => ['muse', 'instinct', 'dot'].includes(a.name));
  assert.ok(trio.every(a => a.fallback === false && a.plane === 'trio'));
});

test('registry: access matrix validates, hard rules hold, canAccess fail-closed', () => {
  const matrix = JSON.parse(readFileSync(new URL('../registry/access-matrix.json', import.meta.url), 'utf8'));
  assert.deepEqual(validateAccessMatrix(matrix), { ok: true, issues: [] });
  assert.equal(canAccess(matrix, 'khaled', 'deploy'), true);
  for (const actor of ['muse', 'instinct', 'dot', 'codex', 'daemon', 'github_runner', 'oauth_control_client']) {
    assert.equal(canAccess(matrix, actor, 'deploy'), false, actor);
    assert.equal(canAccess(matrix, actor, 'secret_admin'), false, actor);
  }
  assert.equal(canAccess(matrix, 'oauth_read_client', 'dispatch'), false);
  assert.equal(canAccess(matrix, 'nobody', 'read_status'), false);
  assert.equal(canAccess(matrix, 'khaled', 'unknown_capability'), false);
  assert.equal(canAccess(null, 'khaled', 'deploy'), false);
  // Templates parse and the verdict template shape validates once filled.
  const verdictTemplate = JSON.parse(readFileSync(new URL('../templates/verdict-v1.json', import.meta.url), 'utf8'));
  assert.equal(verdictTemplate.verdict_version, 1);
  JSON.parse(readFileSync(new URL('../templates/task-envelope.json', import.meta.url), 'utf8'));
});

// ---- workflow_dispatch secret-scope prep ----

test('dispatch: workflow_dispatch mode uses Actions endpoint with string inputs; default unchanged', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { status: 204 }; };
  const job = { idempotency_key: 'job-1', target_agent: 'goose', task: 'do it', mode: 'router' };
  const env = { GITHUB_DISPATCH_TOKEN: 'test-token', GITHUB_REPO: 'owner/repo' };

  const legacy = await dispatchGitHubCloudRunner({ job, leaseToken: 7, env, fetchImpl });
  assert.equal(legacy.asyncDispatched, true);
  assert.equal(calls[0].url, 'https://api.github.com/repos/owner/repo/dispatches');
  assert.equal(JSON.parse(calls[0].init.body).event_type, 'bridge_cloud_job');

  const wf = await dispatchGitHubCloudRunner({ job, leaseToken: 7, env: { ...env, GITHUB_DISPATCH_MODE: 'workflow_dispatch' }, fetchImpl });
  assert.equal(wf.dispatchMode, 'workflow_dispatch');
  assert.equal(calls[1].url, 'https://api.github.com/repos/owner/repo/actions/workflows/cloud-agent-runner.yml/dispatches');
  const body = JSON.parse(calls[1].init.body);
  assert.equal(body.ref, 'main');
  assert.deepEqual(body.inputs, { task: 'do it', target_agent: 'goose', idempotency_key: 'job-1', lease_token: '7', mode: 'router' });
});

test('dispatch: runner contract treats workflow_dispatch with job key+lease as bridge job', () => {
  const base = { TARGET_AGENT: 'goose', TASK_TEXT: 't', GEMINI_API_KEY: 'k' };
  assert.equal(validateRunnerEnvironment({ ...base, GITHUB_EVENT_NAME: 'workflow_dispatch' }).bridgeJob, false);
  assert.throws(() => validateRunnerEnvironment({
    ...base, GITHUB_EVENT_NAME: 'workflow_dispatch', JOB_KEY: 'j', LEASE_TOKEN: '7',
  }), /CF_WEBHOOK_SHARED_SECRET/);
  const ok = validateRunnerEnvironment({
    ...base, GITHUB_EVENT_NAME: 'workflow_dispatch', JOB_KEY: 'j', LEASE_TOKEN: '7', CF_WEBHOOK_SHARED_SECRET: 'abcDEF123',
  });
  assert.equal(ok.bridgeJob, true);
});
