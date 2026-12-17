// Expand-0144 proof: Telegram chunk splitter root defects (oversized
// tag cut=0 infinite loop, unclosed <pre>/<b>/<code> across chunks,
// stray closers) plus classifier escapes (fault/not-ready/not-verified
// verdicts, total_* zero counts, zero-passed count prose, bare
// errored/fault/unverified, gave-up, signal kill, k8s backoff states,
// FAILED!!! punctuation, bare HTTP reasons). Trigger parity + marker
// rotation, ratchet held. Code-only, prod 014b835.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { FALSE_SUCCESS_TRIGGER_SQL, FALSE_SUCCESS_TRIGGER_MARKER } from '../src/false-success-trigger.mjs';
import { formatTelegramChunks } from '../src/telegram-format.mjs';

const INVALID = ['status: fault', '{"status":"fault"}', 'status: not ready', '{"status":"not ready"}',
  'status: not verified', '{"status":"not verified"}', '<status>errored</status>', '<status>fault</status>',
  'total_tests: 0', '{"total_tests":0}', '{"tests_total":0}', '{"total_checks":0}',
  '0 passed, 0 failed', 'passed 0', 'tests: 0 passed', 'Errored.', 'Not verified.', 'Unverified.',
  'Unapproved.', 'Fault.', 'Zero success.', 'Gave up.', 'Giving up.', 'Unprocessable.',
  'Payload too large.', 'killed by signal 9', 'CrashLoopBackOff', 'ImagePullBackOff',
  'ErrImagePull', 'FAILED!!!'];
const VALID = ['0 tests failed.', 'All tests passed.', '{"status":"degraded"}', '{"status":"partial"}',
  'status: degraded', 'Passed 5 tests.', 'tests: 5 passed', '0 failed', '{"total_tests":12}',
  'Fault handling is documented.', 'Errored earlier; now all tests pass.',
  'Not verified yet, but the build passed and deployment is confirmed.',
  'CrashLoopBackOff handling is documented.', '{"success":true}', 'status: ready'];

test('0144 classifier: fault/not-ready/total-zero/bare-terminal escapes rejected, controls valid', () => {
  for (const s of INVALID) assert.equal(detectFalseSuccessOutput(s).invalid, true, s);
  for (const s of VALID) assert.equal(detectFalseSuccessOutput(s).invalid, false, s);
});

test('0144 trigger parity: new shapes rejected, discussion accepted', async () => {
  assert.equal(FALSE_SUCCESS_TRIGGER_MARKER, '<status>mixedresults</status>');
  assert.ok(FALSE_SUCCESS_TRIGGER_SQL.includes(FALSE_SUCCESS_TRIGGER_MARKER));
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, result_json TEXT, last_error TEXT, provider TEXT, exit_code INTEGER)`);
  db.exec(FALSE_SUCCESS_TRIGGER_SQL);
  db.prepare("INSERT INTO jobs VALUES ('j1','running',NULL,NULL,NULL,NULL)").run();
  const succeed = (r) => db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex', exit_code=0 WHERE id='j1'").run(JSON.stringify(r));
  for (const bad of ['Errored.', 'Fault.', 'Not verified.', 'Unverified.', 'Unapproved.', 'Zero success.',
    'Gave up.', 'Giving up.', 'FAILED!!!', 'CrashLoopBackOff', 'ImagePullBackOff', 'ErrImagePull',
    '0 passed, 0 failed', 'passed 0', 'tests: 0 passed', 'killed by signal 9', 'status: fault',
    'status: not ready', 'status: not verified', '<status>errored</status>', 'total_tests: 0',
    'Unprocessable.', 'Payload too large.', '{"status":"fault"}', '{"status":"not ready"}',
    '{"total_tests":0}', 'Tests did not pass.'])
    assert.throws(() => succeed(bad), /FALSE_SUCCESS_REJECTED/, bad);
  succeed('Errored earlier; now all tests pass and the fix is verified.');
  succeed('0 tests failed.');
  succeed('{"success":true}');
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='j1'").get().status, 'succeeded');
  const worker = await readFile(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /TRIGGER_SCHEMA_STAMP = 'ctor-schema-v17-workerd-triggers'/);
});

function assertBalancedChunks(chunks, maxChars = 3500) {
  assert.ok(chunks.length >= 1 && chunks.length <= 6, `chunk count ${chunks.length}`);
  for (const c of chunks) {
    assert.ok(c.length <= maxChars, `chunk length ${c.length}`);
    for (const tag of ['b', 'i', 's', 'code', 'pre', 'a']) {
      const open = (c.match(new RegExp(`<${tag}(\\s|>)`, 'g')) || []).length;
      const close = (c.match(new RegExp(`</${tag}>`, 'g')) || []).length;
      assert.equal(open, close, `<${tag}> balanced in chunk`);
    }
    assert.ok(!/<[^>]*$/.test(c), 'no trailing partial tag');
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(c), 'no lone surrogate');
  }
}

test('0144 telegram: oversized link tag terminates, chunks balanced and bounded', () => {
  // Pre-fix this hung forever: the <a href=...> tag is longer than a
  // chunk, so the tag-safe cut landed at 0 and the loop never advanced.
  const chunks = formatTelegramChunks(`[link](https://example.com/${'a'.repeat(5000)}) ${'word '.repeat(1000)}`);
  assertBalancedChunks(chunks);
  assert.ok(chunks.join(' ').includes('link'));
});

test('0144 telegram: long pre/bold/code spans stay balanced per chunk', () => {
  assertBalancedChunks(formatTelegramChunks(`\`\`\`\n${'code line '.repeat(3000)}\n\`\`\``));
  assertBalancedChunks(formatTelegramChunks(`\`\`\`\n${'x'.repeat(30000)}\n\`\`\``));
  assertBalancedChunks(formatTelegramChunks(`**${'x'.repeat(8000)}**`));
  assertBalancedChunks(formatTelegramChunks(`\`${'y'.repeat(8000)}\``));
  assertBalancedChunks(formatTelegramChunks('word '.repeat(6000)));
  assertBalancedChunks(formatTelegramChunks('😀'.repeat(5000)));
});

test('0144 ratchet held: classifier/worker/ingress/normalize caps unchanged', async () => {
  const lines = async (rel) => (await readFile(new URL(rel, import.meta.url), 'utf8')).split('\n').length - 1;
  assert.ok(await lines('../src/output-classifier.mjs') <= 902, 'classifier ratchet');
  assert.ok(await lines('../src/worker.mjs') <= 3841, 'worker ratchet');
  assert.ok(await lines('../src/ingress.mjs') <= 2989, 'ingress ratchet');
  assert.ok(await lines('../src/output-normalize.mjs') <= 153, 'output-normalize cap');
});
