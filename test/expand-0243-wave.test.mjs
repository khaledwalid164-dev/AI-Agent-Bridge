// Expand-0243 proof (main f1d269a audit): inconclusive/unknown/
// skipped/no-op/null verdicts, nothing-done whole-output statements,
// zero-count fractions/percents, hex exit codes, Agent-label signature
// attribution (live gemini vote signed as Antigravity), Telegram nested
// bold-italic / paren URLs / escaped markers / intraword stars,
// monolith BYTE ratchet (line ratchet alone allowed unbounded same-line
// growth), and interconnect dead-module inventory. Trigger parity +
// marker rotation. Code-only, prod 014b835.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { FALSE_SUCCESS_TRIGGER_SQL, FALSE_SUCCESS_TRIGGER_MARKER } from '../src/false-success-trigger.mjs';
import { formatTelegramChunks, markdownToTelegramHtml } from '../src/telegram-format.mjs';

const INVALID = ['status: inconclusive', '{"status":"inconclusive"}', 'status: unknown',
  '{"status":"unknown"}', 'status: indeterminate', 'status: unresolved',
  '{"verdict":"inconclusive"}', 'outcome: undetermined', 'status: not_started',
  'status: never_ran', 'status: skipped', '{"status":"skipped"}', 'status: no_op',
  'status: noop', 'result: no-op', 'status: void', 'status: null', '{"status":null}',
  'status: none', '{"result":null}', 'status: empty', '{"status":"empty"}',
  'status: missing', 'status: lost', 'status: dropped', '0 of 12 passed', '0% passed',
  'pass rate: 0%', 'success rate: 0%', '0 passed out of 12', 'successes: 0',
  '{"successes":0}', 'checks: 0/5', '0/5 checks', 'exit code: 0x1', 'exit code: 0x2.',
  'Nothing was done.', 'No work was performed.', 'No output was produced.',
  'Empty response.', 'It did not run.', 'Never executed.', 'Not executed.',
  'Execution never started.', 'Abandoned.', 'Withdrawn.', 'Reverted.', 'Undone.',
  'No changes were made.', 'Nothing changed.', 'No-op.', 'Skipped.',
  'All tests were skipped.', 'Every test skipped.', 'Inconclusive.', 'Undetermined.',
  'Unknown outcome.', 'Result unknown.', 'Outcome unknown.', 'status → failed'];
const VALID = ['{"status":"degraded"}', '{"status":"partial"}', 'status: pending',
  'status: ready', '{"success":true}', '{"successes":3}', 'exit code: 0x0',
  'Inconclusive results were re-run; all 12 tests passed.',
  'Skipped tests are documented; the suite passed.',
  'Unknown outcome handling is documented and verified.',
  'No changes were needed; the file already matched the verified target.',
  '{"error":null}', 'error: null', 'All tests passed.', '12 of 12 passed.',
  'pass rate: 100%', 'checks: 5/5', '{"success":true,"result":null}'];

test('0243 classifier: inconclusive/skipped/null/nothing-done/zero-count escapes rejected, controls valid', () => {
  for (const s of INVALID) assert.equal(detectFalseSuccessOutput(s).invalid, true, s);
  for (const s of VALID) assert.equal(detectFalseSuccessOutput(s).invalid, false, s);
});

test('0243 signature: Agent-label and bare-dash attribution mismatch rejected', () => {
  const bad = ['**GO**\n\nScope ok.\n\n**Agent:** Antigravity Cloud Engine',
    'GO\n\nAgent: Codex', 'GO\n\nAuthor: Instinct', 'GO\n\n— Antigravity Cloud Engine'];
  for (const s of bad)
    assert.equal(detectFalseSuccessOutput(s, { expectedAgent: 'gemini' }).reason,
      'signature_agent_mismatch', s);
  const good = ['**GO**\n\n**Agent:** Gemini', 'GO\n\n— Gemini',
    'The agent Antigravity said GO earlier; Gemini agrees after verification.'];
  for (const s of good)
    assert.equal(detectFalseSuccessOutput(s, { expectedAgent: 'gemini' }).invalid, false, s);
});

test('0243 trigger parity: new shapes rejected, discussion accepted', async () => {
  assert.equal(FALSE_SUCCESS_TRIGGER_MARKER, '<status>mixedresults</status>');
  assert.ok(FALSE_SUCCESS_TRIGGER_SQL.includes(FALSE_SUCCESS_TRIGGER_MARKER));
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, result_json TEXT, last_error TEXT, provider TEXT, exit_code INTEGER)`);
  db.exec(FALSE_SUCCESS_TRIGGER_SQL);
  db.prepare("INSERT INTO jobs VALUES ('j1','running',NULL,NULL,NULL,NULL)").run();
  const succeed = (r) => db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='gemini', exit_code=0 WHERE id='j1'").run(JSON.stringify(r));
  for (const bad of ['Inconclusive.', 'Skipped.', 'Nothing was done.', 'No output was produced.',
    'Never executed.', 'Unknown outcome.', 'All tests were skipped.', '0% passed.',
    'pass rate: 0%', 'successes: 0', '0 of 12 passed', 'checks: 0/5', 'exit code: 0x1',
    'status: inconclusive', 'status: skipped', '{"status":"unknown"}', '{"status":null}',
    '{"result":null}', '{"status":"no_op"}'])
    assert.throws(() => succeed(bad), /FALSE_SUCCESS_REJECTED/, bad);
  succeed('Inconclusive results were re-run; all 12 tests passed.');
  succeed('{"success":true}');
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='j1'").get().status, 'succeeded');
  const worker = await readFile(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /TRIGGER_SCHEMA_STAMP = 'ctor-schema-v17-workerd-triggers'/);
});

test('0243 telegram: nested bold-italic, paren URL, escapes, intraword stars', () => {
  assert.equal(markdownToTelegramHtml('**bold *italic* end**'), '<b>bold <i>italic</i> end</b>');
  assert.equal(markdownToTelegramHtml('[x](https://example.com/a_(b)) done'),
    '<a href="https://example.com/a_(b)">x</a> done');
  assert.equal(markdownToTelegramHtml('\\*not italic\\*'), '*not italic*');
  assert.equal(markdownToTelegramHtml('2*3*4 math'), '2*3*4 math');
  assert.equal(markdownToTelegramHtml('use snake_case_name here'), 'use snake_case_name here');
  assert.equal(markdownToTelegramHtml('an _italic_ word'), 'an <i>italic</i> word');
  const chunks = formatTelegramChunks(`**bold *italic* ${'word '.repeat(2000)}**`);
  for (const c of chunks) {
    assert.ok(c.length <= 3500, `chunk length ${c.length}`);
    for (const tag of ['b', 'i']) {
      assert.equal((c.match(new RegExp(`<${tag}>`, 'g')) || []).length,
        (c.match(new RegExp(`</${tag}>`, 'g')) || []).length, `<${tag}> balanced`);
    }
  }
});

test('0243 ratchet: line caps held and byte caps added for monoliths', async () => {
  // Line-only ratchet let a single line grow without bound (classifier:
  // 892 lines / 153KB at f1d269a). Byte caps pin post-wave sizes; any
  // growth must extract or compact, not append to a mega-line.
  const caps = [
    ['../src/output-classifier.mjs', 902, 138521],
    ['../src/classifier-tables.mjs', 57, 21205],
    ['../src/worker.mjs', 3841, 261784],
    ['../src/ingress.mjs', 2989, 194210],
    ['../src/output-normalize.mjs', 153, 11327],
    ['../src/telegram-format.mjs', 229, 12947],
    ['../src/false-success-trigger.mjs', 455, 73605],
  ];
  for (const [rel, maxLines, maxBytes] of caps) {
    const buf = await readFile(new URL(rel, import.meta.url));
    assert.ok(buf.toString('utf8').split('\n').length - 1 <= maxLines, `${rel} line ratchet`);
    assert.ok(buf.length <= maxBytes, `${rel} byte ratchet: ${buf.length} > ${maxBytes}`);
  }
});

test('0243 interconnect: dead-module inventory is exact, no silent accretion', async () => {
  // Modules with zero production importers (tests only). agent-mesh /
  // providers / registry / protocol are code-only gated libraries
  // (docs state this honestly); wiring one in or adding a new dead
  // module must update this inventory deliberately. skill-patterns
  // added 2026-12-16 (Track B): pure offline default-off, deliberately
  // unwired; see docs/skill-patterns.md. cost-estimator.mjs &
  // handoff-lint.mjs (W24, 2026-12-26) are standalone zero-dep CLI/browser
  // OSS developer utilities deliberately kept out of the Worker bundle.
  const srcDir = new URL('../src/', import.meta.url);
  const modules = (await readdir(srcDir)).filter((f) => f.endsWith('.mjs'));
  const prodDirs = ['../src/', '../local/', '../scripts/', '../deploy/', '../evals/'];
  const prodTexts = [];
  for (const dir of prodDirs) {
    const walk = async (url) => {
      for (const e of await readdir(url, { withFileTypes: true })) {
        if (e.isDirectory()) await walk(new URL(`${e.name}/`, url));
        else if (e.name.endsWith('.mjs'))
          prodTexts.push([`${dir}${e.name}`, await readFile(new URL(e.name, url), 'utf8')]);
      }
    };
    await walk(new URL(dir, import.meta.url));
  }
  const dead = modules.filter((mod) => {
    if (mod === 'worker.mjs') return false; // wrangler entry point
    const re = new RegExp(`(?:from|import\\()\\s*['"][^'"]*/${mod.replace('.', '\\.')}['"]`);
    return !prodTexts.some(([path, text]) => !path.endsWith(`/src/${mod}`) && re.test(text));
  }).sort();
  assert.deepEqual(dead, [
    'agent-mesh.mjs',
    'cost-estimator.mjs',
    'handoff-lint.mjs',
    'protocol.mjs',
    'providers.mjs',
    'registry.mjs',
    'skill-patterns.mjs',
  ]);
});
