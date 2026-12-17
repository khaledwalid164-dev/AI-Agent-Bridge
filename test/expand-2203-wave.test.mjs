// Expand-2203 proof tests: classifier shape escapes + trigger parity,
// office depth, metering finalize/labels, skills top-level accounting,
// daemon queue idempotent retry, interconnect wiring, monolith ratchet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { FALSE_SUCCESS_TRIGGER_SQL, FALSE_SUCCESS_TRIGGER_MARKER } from '../src/false-success-trigger.mjs';
import { extractOfficeDocumentText, xmlToPlainText } from '../src/telegram-archive.mjs';
import { createQuotaMeter, sqlLabel } from '../src/metering.mjs';
import { lintSkillsDirectory } from '../scripts/bridge-doctor.mjs';
import { consumeQueuedMediaEntry } from '../local/daemon-media-queue.mjs';
import { allToAllSummary } from '../src/ecosystem-lanes.mjs';

const INVALID = [
  'success==false', 'success === false', '{"failure":"boom"}',
  '*success:* false', '<div>success: false</div>', 'success:&nbsp;false',
  'success\\x3a false', Buffer.from('success: false').toString('base64'),
  'Error occurred', 'An error occurred', 'Something went wrong',
  '[FAILED]', '[ERROR] boom', 'ERROR boom', 'fatal error: boom',
  'success: disabled', 'success: ✘', 'success: ×', 'success: ✕',
  'const result = {success: false};',
  'success,error\nfalse,boom', 'status,message\nfailed,boom',
];
const VALID = [
  'success==true', '{"failure":"none"}', '{"failure":null}',
  'error: handling is documented here', 'Error handling improved.',
  'We discussed [error] tags in the docs and shipped the fix.',
  'Something went wrong earlier; the retry succeeded and tests pass.',
  'success,error\ntrue,none', 'status,message\nok,done',
  '<div>success: true</div>', 'const result = {success: true};',
];

test('2203 classifier: shape escapes invalid, controls valid', () => {
  for (const s of INVALID) assert.equal(detectFalseSuccessOutput(s).invalid, true, s);
  for (const s of VALID) assert.equal(detectFalseSuccessOutput(s).invalid, false, s);
});

test('2203 trigger parity: new shapes rejected in SQLite, prose accepted', () => {
  assert.equal(FALSE_SUCCESS_TRIGGER_MARKER, '<status>mixedresults</status>'); // expand-2225 rotation
  assert.ok(FALSE_SUCCESS_TRIGGER_SQL.includes(FALSE_SUCCESS_TRIGGER_MARKER));
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, result_json TEXT,
    last_error TEXT, provider TEXT, exit_code INTEGER)`);
  db.exec(FALSE_SUCCESS_TRIGGER_SQL);
  db.prepare("INSERT INTO jobs VALUES ('j1','running',NULL,NULL,NULL,NULL)").run();
  const succeed = (result) => db.prepare(
    "UPDATE jobs SET status='succeeded', result_json=?, provider='codex', exit_code=0 WHERE id='j1'",
  ).run(JSON.stringify(result));
  for (const bad of [
    'success==false', 'success === false', '{"failure":"boom"}',
    '[ERROR] boom', '[FAILED]', 'Error occurred', 'Something went wrong',
    'fatal error: boom', 'success: disabled', '*success:* false',
    '<div>success: false</div>', 'success:&nbsp;false',
    'const result = {success: false};',
    'success,error\nfalse,boom', 'status,message\nfailed,boom',
  ]) assert.throws(() => succeed(bad), /FALSE_SUCCESS_REJECTED/, bad);
  // Consolidated digit enumerations still reject (raw direct-write form).
  assert.throws(() => db.prepare(
    "UPDATE jobs SET status='succeeded', result_json='{\"exit_code\":3}', provider='codex', exit_code=0 WHERE id='j1'",
  ).run(), /FALSE_SUCCESS_REJECTED/);
  assert.throws(() => succeed('{"errors_found":2}'), /FALSE_SUCCESS_REJECTED/);
  succeed('We discussed [error] tags and something went wrong earlier; fixed, tests pass.');
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='j1'").get().status, 'succeeded');
  // Marker/stamp coupling: trigger check lives inside the ctor stamp
  // gate, so a marker rotation without a stamp bump never applies.
  return readFile(new URL('../src/worker.mjs', import.meta.url), 'utf8').then((worker) => {
    assert.match(worker, /TRIGGER_SCHEMA_STAMP = 'ctor-schema-v17-workerd-triggers'/);
  });
});

// Minimal stored-method zip with central directory.
function makeZip(entries) {
  const enc = new TextEncoder();
  const chunks = []; const central = []; let offset = 0;
  for (const [name, text, method = 0] of entries) {
    const nameB = enc.encode(name); const data = enc.encode(text);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(8, method, true);
    local.setUint32(18, data.length, true); local.setUint32(22, data.length, true);
    local.setUint16(26, nameB.length, true);
    chunks.push(new Uint8Array(local.buffer), nameB, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true); cen.setUint16(10, method, true);
    cen.setUint32(20, data.length, true); cen.setUint32(24, data.length, true);
    cen.setUint16(28, nameB.length, true); cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameB);
    offset += 30 + nameB.length + data.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, entries.length, true); eocd.setUint16(10, entries.length, true);
  eocd.setUint32(12, centralSize, true); eocd.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(eocd.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let at = 0; for (const c of all) { out.set(c, at); at += c.length; }
  return out;
}

test('2203 office: deleted/field text excluded, entities safe, phonetic dedup', async () => {
  const docx = makeZip([['word/document.xml',
    '<w:document><w:p><w:r><w:t>Kept &#8212; text &amp;lt;tag&amp;gt;</w:t></w:r>'
    + '<w:del><w:r><w:delText>DELETED_SECRET</w:delText></w:r></w:del>'
    + '<w:r><w:instrText> HYPERLINK "http://x" </w:instrText></w:r>'
    + '<w:r><w:t>bad entity &#99999999; survives</w:t></w:r></w:p></w:document>']]);
  const text = await extractOfficeDocumentText(docx, 'a.docx');
  assert.match(text, /Kept — text &lt;tag&gt;/);
  assert.doesNotMatch(text, /DELETED_SECRET|HYPERLINK/);
  assert.match(text, /bad entity &#99999999; survives/);
  assert.equal(xmlToPlainText('<w:p>a<w:tab/>b<w:br/>c</w:p>'), 'a b\nc');

  const xlsx = makeZip([
    ['xl/sharedStrings.xml', "<sst><si><t>Tokyo</t><rPh><t>PHONETIC</t></rPh></si></sst>"],
    ['xl/workbook.xml', "<workbook><sheets><sheet name='Data' r:id='rId1'/></sheets></workbook>"],
    ['xl/_rels/workbook.xml.rels', "<Relationships><Relationship Id='rId1' Target='worksheets/sheet1.xml'/></Relationships>"],
    ['xl/worksheets/sheet1.xml', "<worksheet><sheetData><row><c r='A1' t='s'><v>0</v></c><c r='B1'><v>42</v></c></row></sheetData></worksheet>"],
  ]);
  const sheet = await extractOfficeDocumentText(xlsx, 'a.xlsx');
  assert.match(sheet, /Data!A1=Tokyo/);
  assert.match(sheet, /Data!B1=42/);
  assert.doesNotMatch(sheet, /PHONETIC/);

  // Unsupported compression method: honest empty, not garbled text.
  const bzip = makeZip([['word/document.xml', 'garbage-not-bzip2', 12]]);
  assert.equal(await extractOfficeDocumentText(bzip, 'a.docx'), '');
});

test('2203 metering: partial iteration + throw finalize, labels, destructure', async () => {
  assert.equal(sqlLabel('/* c */ SELECT * FROM jobs'), 'select:jobs');
  assert.equal(sqlLabel('-- note\nDELETE FROM jobs WHERE x=1'), 'delete:jobs');
  assert.equal(sqlLabel('WITH t AS (SELECT 1) INSERT INTO jobs VALUES (1)'), 'insert:jobs');
  assert.equal(sqlLabel("SELECT * FROM jobs WHERE note='a;b;c'"), 'select:jobs');
  assert.equal(sqlLabel('PRAGMA table_info(jobs)'), 'pragma:jobs');

  const meter = createQuotaMeter();
  const { wrapExec } = meter; // destructured: must not depend on `this`
  const cursor = {
    rowsRead: 0, rowsWritten: 0,
    *[Symbol.iterator]() { this.rowsRead = 5; yield { a: 1 }; yield { a: 2 }; yield { a: 3 }; },
    one() { this.rowsRead = 7; throw new Error('no rows'); },
  };
  const exec = wrapExec(() => cursor);
  const wrapped = exec('SELECT * FROM jobs');
  for (const _row of wrapped) break; // partial iteration
  assert.throws(() => exec('SELECT * FROM jobs').one(), /no rows/);
  await new Promise((r) => setTimeout(r, 5));
  const snap = meter.snapshot();
  assert.equal(snap.by_label['select:jobs'].queries, 2);
  assert.ok(snap.by_label['select:jobs'].rows_read >= 5, JSON.stringify(snap.by_label));
});

test('2203 skills: top-level files counted, non-INDEX errors', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'skills-2203-'));
  const root = path.join(tmp, 'skills');
  await mkdir(path.join(root, 'alpha'), { recursive: true });
  await writeFile(path.join(root, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Concise.\n---\nBody\n');
  await writeFile(path.join(root, 'INDEX.md'), '# index\n');
  await writeFile(path.join(root, 'hidden-bloat.bin'), 'x'.repeat(5000));
  const report = await lintSkillsDirectory(root);
  assert.equal(report.ok, false);
  assert.ok(report.budgetErrors.some((e) => e.includes('top_level_skill_file_not_allowed (hidden-bloat.bin)')));
  assert.equal(report.topLevelFiles.length, 2);
  assert.ok(report.totalBytes >= 5000);
  assert.equal(report.totalFiles, 3);
});

test('2203 daemon queue: retry reuses completed download, no EEXIST', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'queue-2203-'));
  const entry = {
    status: 'queued_unread', explicit_unread: true, kind: 'telegram_link_reference',
    reference: { url: 'https://example.com/big.txt', file_name: 'big.txt' },
  };
  let downloads = 0;
  const downloaders = {
    link: async ({ sink }) => {
      downloads += 1;
      const bytes = new TextEncoder().encode('hello queued world');
      await sink(bytes);
      const { createHash } = await import('node:crypto');
      return { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    },
  };
  const first = await consumeQueuedMediaEntry({ entry, jobKey: 'job1', outputDir: tmp, downloaders });
  const second = await consumeQueuedMediaEntry({ entry, jobKey: 'job1', outputDir: tmp, downloaders });
  assert.equal(downloads, 1, 'retry must reuse, not re-download or EEXIST');
  assert.equal(second.reused_existing, true);
  assert.equal(second.sha256, first.sha256);
  assert.equal(second.local_path, first.local_path);
});

test('2203 interconnect wiring + monolith ratchet', async () => {
  const summary = allToAllSummary({});
  assert.equal(summary.fully_live, false);
  assert.ok(summary.ordered_pairs > 0);
  const mcp = await readFile(new URL('../src/mcp.mjs', import.meta.url), 'utf8');
  assert.match(mcp, /ecosystem: allToAllSummary\(env\)/);
  assert.match(mcp, /agent_mesh_routing: agentMeshRoutingStatus\(env\)/);
  // Ratchet: monoliths may only shrink from the 2fad352 sizes; wiring
  // goes in modules. (Ingress was <3300 loose, worker uncapped.)
  const lines = async (f) => (await readFile(new URL(f, import.meta.url), 'utf8')).split('\n').length - 1;
  assert.ok(await lines('../src/worker.mjs') <= 3841, 'worker ratchet');
  assert.ok(await lines('../src/ingress.mjs') <= 3149, 'ingress ratchet');
});
