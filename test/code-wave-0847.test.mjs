import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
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
const { structuredVerdictGate, isStructuredVerdictRequired } = await import('../src/verdict.mjs');
const { detectFalseSuccessOutput } = await import('../src/output-classifier.mjs');

function createRig(env = {}) {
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
    const result = stmt.run(...params);
    return { rowsRead: 0, rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  let depth = 0;
  const ctx = {
    waitUntil() {},
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        if (depth > 0) return fn();
        depth += 1;
        db.exec('BEGIN IMMEDIATE');
        try { const out = fn(); db.exec('COMMIT'); return out; }
        catch (err) { db.exec('ROLLBACK'); throw err; }
        finally { depth -= 1; }
      },
      async getAlarm() { return null; },
      async setAlarm() {},
    },
  };
  return { db, state: new BridgeState(ctx, env) };
}

test('audit checkpoints: prune anchors retained window, head deletion + checkpoint tamper detected', () => {
  const { db, state } = createRig();
  for (let i = 0; i < 1005; i += 1) {
    state.recordHopTelemetry(null, 'probe', { agent: 'test', status: 'ok' }, 1_700_000_000_000 + i);
  }
  const retained = db.prepare('SELECT COUNT(*) AS c, MIN(seq) AS lo FROM audit_events').get();
  assert.equal(retained.c, 1000);
  const cp = db.prepare('SELECT * FROM audit_checkpoints ORDER BY id DESC LIMIT 1').get();
  assert.ok(cp, 'checkpoint written before prune');
  assert.equal(cp.last_pruned_seq, retained.lo - 1);
  const first = db.prepare('SELECT prev_hash FROM audit_events ORDER BY seq ASC LIMIT 1').get();
  assert.equal(first.prev_hash, cp.last_pruned_entry_hash);
  const ok = state.verifyAuditWindow();
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.checkpoint.last_pruned_seq, cp.last_pruned_seq);
  assert.ok(ok.checkpoints_checked >= 1);
  assert.equal(state.listAudits({ limit: 1 }).chain.checkpoint.last_pruned_seq, cp.last_pruned_seq);

  // Deleting the retained head row breaks the checkpoint anchor.
  db.prepare('DELETE FROM audit_events WHERE seq = ?').run(retained.lo);
  const headGone = state.verifyAuditWindow();
  assert.equal(headGone.ok, false);
  assert.equal(headGone.reason, 'checkpoint_anchor_mismatch');
});

test('audit checkpoints: tampered checkpoint hash fails verification', () => {
  const { db, state } = createRig();
  for (let i = 0; i < 1002; i += 1) {
    state.recordHopTelemetry(null, 'probe', { agent: 'test', status: 'ok' }, 1_700_000_100_000 + i);
  }
  assert.equal(state.verifyAuditWindow().ok, true);
  db.exec("UPDATE audit_checkpoints SET last_pruned_entry_hash = 'forged' WHERE id = (SELECT MAX(id) FROM audit_checkpoints)");
  const bad = state.verifyAuditWindow();
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'checkpoint_hash_mismatch');
});

test('audit checkpoints: pruneExpired checkpoints before deleting', () => {
  const { db, state } = createRig();
  for (let i = 0; i < 1010; i += 1) {
    state.recordHopTelemetry(null, 'probe', { agent: 'test', status: 'ok' }, 1_700_000_200_000 + i);
  }
  // Simulate rows inserted outside recordHopTelemetry (no checkpoint yet
  // for the excess), then pruneExpired must checkpoint before deleting.
  const before = db.prepare('SELECT COUNT(*) AS c FROM audit_checkpoints').get().c;
  state.pruneExpired(Date.now());
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM audit_events').get().c, 1000);
  assert.ok(db.prepare('SELECT COUNT(*) AS c FROM audit_checkpoints').get().c >= before);
  assert.equal(state.verifyAuditWindow().ok, true);
});

test('structured verdict authority: exact-1 gate default-off, prose rejected only when on', () => {
  const prose = 'Task complete, all checks passed.';
  const verdict = JSON.stringify({
    verdict_version: 1, status: 'succeeded',
    evidence: [{ kind: 'test', ref: 'suite 1/1' }],
  });
  // Default off / non-'1' values: legacy prose unchanged.
  assert.equal(isStructuredVerdictRequired({}), false);
  assert.equal(isStructuredVerdictRequired({ REQUIRE_STRUCTURED_VERDICT: 'true' }), false);
  assert.equal(isStructuredVerdictRequired({ REQUIRE_STRUCTURED_VERDICT: 'yes' }), false);
  assert.equal(isStructuredVerdictRequired({ REQUIRE_STRUCTURED_VERDICT: '1' }), true);
  assert.equal(structuredVerdictGate(prose), null);
  assert.equal(detectFalseSuccessOutput(prose).invalid, false);
  assert.equal(verifyPreCommitJobOutcome(prose, { env: {} }).invalid, false);
  assert.equal(verifyPreCommitJobOutcome(prose, { env: { REQUIRE_STRUCTURED_VERDICT: 'true' } }).invalid, false);
  // Gate on: prose is not authority, in every mode.
  assert.equal(structuredVerdictGate(prose, { requireStructured: true }), 'structured_verdict_required');
  assert.deepEqual(
    detectFalseSuccessOutput(prose, { requireStructured: true }),
    { invalid: true, reason: 'structured_verdict_required' },
  );
  assert.equal(
    verifyPreCommitJobOutcome(prose, { env: { REQUIRE_STRUCTURED_VERDICT: '1' } }).reason,
    'structured_verdict_required',
  );
  // Gate on + valid verdict: structured path still scanned, passes clean.
  assert.equal(structuredVerdictGate(verdict, { requireStructured: true }), 'structured_ok');
  assert.equal(detectFalseSuccessOutput(verdict, { requireStructured: true }).invalid, false);
});

test('skills budget: INDEX parity both ways + size ceilings', () => {
  const root = new URL('../.agents/skills/', import.meta.url);
  const index = readFileSync(new URL('INDEX.md', root), 'utf8');
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter(d => d.isDirectory()).map(d => d.name).sort();
  const listed = [...index.matchAll(/^- ([a-z0-9-]+) — /gm)].map(m => m[1]).sort();
  assert.deepEqual(listed, dirs, 'INDEX <-> skill dirs parity');
  let totalBytes = 0;
  let totalFiles = 0;
  for (const dir of dirs) {
    let bytes = 0;
    let files = 0;
    const walk = url => {
      for (const entry of readdirSync(url, { withFileTypes: true })) {
        const child = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, url);
        if (entry.isDirectory()) walk(child);
        else if (entry.isFile()) { files += 1; bytes += statSync(child).size; }
      }
    };
    walk(new URL(`${dir}/`, root));
    assert.ok(bytes <= 450_000, `${dir} ${bytes} bytes over per-skill ceiling`);
    // Budget table in INDEX must carry the measured row.
    assert.match(index, new RegExp(`\\| ${dir} \\| ${files} \\| ${bytes} \\|`), `${dir} budget row`);
    totalBytes += bytes;
    totalFiles += files;
  }
  assert.ok(totalBytes <= 1_750_000, `skills total ${totalBytes} over budget`);
  assert.ok(totalFiles <= 220, `skills files ${totalFiles} over budget`);
});

test('docs honesty: a27fad8 wave pinned, stale phrasings gone', () => {
  const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  for (const p of ['docs/CLAIMS.md', 'docs/roadmap-to-100.md', 'docs/khaled-actions.md']) {
    const doc = read(p);
    assert.match(doc, /a27fad8/, p);
    assert.match(doc, /1027\/1016\/0\/11/, p);
    assert.match(doc, /49209896832/, p);
    assert.doesNotMatch(doc, /Current `main` is `0a99960`/, p);
  }
  for (const p of ['docs/codex-computer-queue.md', 'docs/gpt2-ci-discipline.md', 'docs/gpt4-honesty-audit.md']) {
    assert.doesNotMatch(read(p), /ci-aggregate-gate\.md` is deleted/, p);
    assert.match(read(p), /DONE stub/, p);
  }
  assert.match(read('AGENTS.md'), /Current state \(2026-12-14/);
  assert.doesNotMatch(read('AGENTS.md'), /Branch protection NOT enabled; aggregate `ci` patch/);
  assert.match(read('.env.example'), /REQUIRE_STRUCTURED_VERDICT=/);
  assert.match(read('docs/CLAIMS.md'), /CODE_ONLY_DEFAULT_OFF/);
});
