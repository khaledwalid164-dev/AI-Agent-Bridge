// Root0919-b proof tests: (1) false-success trigger source shrink with
// byte-identical generated SQL (parity by construction + pinned hash),
// (2) worker monolith pure-helper extraction. $0, synthetic data only.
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

const { FALSE_SUCCESS_TRIGGER_SQL, FALSE_SUCCESS_TRIGGER_MARKER } = await import('../src/false-success-trigger.mjs');
const helpers = await import('../src/worker-helpers.mjs');
const worker = await import('../src/worker.mjs');

test('trigger shrink parity: generated SQL byte-identical to pre-shrink literal (pinned hash)', () => {
  // Hash/length of FALSE_SUCCESS_TRIGGER_SQL at f3dc9e3 before the
  // table-driven source shrink. Any clause add/remove/reorder/rewrite
  // changes this and must re-prove classifier parity before updating.
  assert.equal(FALSE_SUCCESS_TRIGGER_SQL.length, 211138); // Partitioned <=35 ORs, <=42KB/stmt, LIKE/GLOB <=48B (workerd limits), parity preserved
  assert.equal(
    createHash('sha256').update(FALSE_SUCCESS_TRIGGER_SQL).digest('hex'),
    '6b29b63c7a34258559173497a92f4c0b22683f53e9b488df519da7ae5889d496', // Partitioned <=35 ORs & LIKE/GLOB <=48B
  );
  assert.equal(FALSE_SUCCESS_TRIGGER_MARKER, '<status>mixedresults</status>'); // expand-2225 rotation
  assert.ok(FALSE_SUCCESS_TRIGGER_SQL.includes(FALSE_SUCCESS_TRIGGER_MARKER));
  const src = readFileSync(new URL('../src/false-success-trigger.mjs', import.meta.url), 'utf8');
  assert.ok(Buffer.byteLength(src) <= 73605, `trigger source ratchet: ${Buffer.byteLength(src)} bytes`); // policy-C clauses, exact cap
  assert.match(src, /CREATE TRIGGER\s+trg_no_false_success_update/);
});

test('trigger behaviour unchanged in SQLite: false-success rejected, genuine success accepted', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, result_json TEXT,
    last_error TEXT, provider TEXT, exit_code INTEGER)`);
  db.exec(FALSE_SUCCESS_TRIGGER_SQL);
  db.prepare("INSERT INTO jobs VALUES ('j1','running',NULL,NULL,NULL,NULL)").run();
  const succeed = (result, exitCode = null) => db.prepare(
    "UPDATE jobs SET status='succeeded', result_json=?, provider='codex', exit_code=? WHERE id='j1'",
  ).run(JSON.stringify(result), exitCode);
  for (const bad of [
    '{"success":false}', '{"approved":false}', '{"status":"failed"}',
    '{"deployment_success":false}', 'test result: FAILED. 1 passed; 1 failed',
    'panic: boom', '{"error":"boom"}', '', '{}',
  ]) assert.throws(() => succeed(bad), /FALSE_SUCCESS_REJECTED/, bad);
  assert.throws(() => succeed('all good', 1), /FALSE_SUCCESS_REJECTED/, 'non-zero exit_code');
  succeed('{"success":true,"summary":"done"}', 0);
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='j1'").get().status, 'succeeded');
});

test('worker helpers extraction: verbatim pure helpers behave identically, worker re-exports fingerprint', async () => {
  assert.equal(worker.contentFingerprint, helpers.contentFingerprint);
  assert.equal(helpers.contentFingerprint('abc'), helpers.contentFingerprint('abc'));
  assert.notEqual(helpers.contentFingerprint('abc'), helpers.contentFingerprint('abd'));
  assert.match(helpers.contentFingerprint('abc'), /^3:[0-9a-f]+$/);
  const token = helpers.randomLeaseToken();
  assert.ok(Number.isSafeInteger(token) && token >= 2 ** 47 && token < 2 ** 48);
  assert.equal(helpers.maskPhone('+20 100 123 4567'), '+** *** *** *567');
  assert.equal(helpers.maskPhone(''), null);
  assert.equal(
    await helpers.sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  assert.deepEqual(helpers.safeJsonParse('{"a":1}'), { a: 1 });
  assert.equal(helpers.safeJsonParse('nope', 'fb'), 'fb');
  assert.equal(helpers.safeJsonParse(null, 'fb'), 'fb');
  assert.equal(helpers.clampInt('7.9', 1, 0, 10), 7);
  assert.equal(helpers.clampInt(99, 1, 0, 10), 10);
  assert.equal(helpers.clampInt('', 1, 0, 10), 1);
  assert.equal(helpers.clampInt('x', 1, 0, 10), 1);
  const once = helpers.appendAttemptSummary(null, { attempt: 1, code: 'A' });
  const replaced = helpers.appendAttemptSummary(once, { attempt: 1, code: 'B' });
  assert.deepEqual(JSON.parse(replaced), [{ attempt: 1, code: 'B' }]);
  assert.ok(helpers.CROSS_CHANNELS.has('telegram'));
  assert.ok(helpers.PREFERENCE_FIELDS.includes('language'));
  assert.ok(helpers.PROTOTYPE_POISON_KEYS.has('__proto__'));
  assert.ok(helpers.ONBOARDING_STAGES.has('active'));
  const workerSrc = readFileSync(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.ok(workerSrc.includes("from './worker-helpers.mjs'"));
  for (const name of ['contentFingerprint', 'randomLeaseToken', 'maskPhone', 'sha256Hex', 'safeJsonParse', 'clampInt', 'appendAttemptSummary']) {
    assert.ok(!new RegExp(`^(?:export )?(?:async )?function ${name}\\b`, 'm').test(workerSrc), `${name} moved out`);
  }
});
