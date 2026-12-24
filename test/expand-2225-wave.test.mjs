// Expand-2225 proof tests: alternating-case classifier keys/values,
// whole-output failure statements, trigger parity + marker rotation,
// metering labels/cursor paths, office hidden/fallback/shared-formula,
// skills BOM/INDEX cap/case duplicates, daemon queue proof verify,
// interconnect canonical lanes, monolith ratchet extension.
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
import { lintSkillsDirectory, parseSkillFrontmatter } from '../scripts/bridge-doctor.mjs';
import { consumeQueuedMediaEntry } from '../local/daemon-media-queue.mjs';
import { claimLane, expandingCircle, laneFor } from '../src/ecosystem-lanes.mjs';

const INVALID = [
  'sUcCeSs: fAlSe', '{"sUcCeSs":false}', 'status: fAiLeD',
  'DePlOyMeNtOk: false', '{"errorCode":"E_FAIL"}',
  '{"error_code":"AUTH_FAILED"}', '{"code":500}', 'code: 503',
  'FAIL src/foo.test.js', 'FAIL: test_x', '✗ 1 test failed',
  '⛔ Deployment blocked', '🔴 Build broken', 'Compilation failed.',
  'Authentication failed.', 'Permission denied.', 'Access denied',
  'Unauthorized', 'Connection refused', 'Request timed out',
  'Timeout expired', 'Unhandled exception: boom',
  'HTTP 503 Service Unavailable', '503 Service Unavailable', '404 Not Found',
];
const VALID = [
  '{"errorCode":0}', '{"errorCode":""}', '{"error_code":"none"}',
  'code: 200', 'HTTP 200 OK', 'success: true', '{"code":42}',
  'Compilation failed earlier; the retry succeeded and tests pass.',
  'Permission denied handling is documented here.',
  'We discussed HTTP 503 responses and fixed the retry.',
  'FAIL is a verdict word in the docs and the suite passes.',
];

test('2225 classifier: alternating case + whole-output statements', () => {
  for (const s of INVALID) assert.equal(detectFalseSuccessOutput(s).invalid, true, s);
  for (const s of VALID) assert.equal(detectFalseSuccessOutput(s).invalid, false, s);
});

test('2225 trigger parity: new shapes rejected, discussion accepted', async () => {
  assert.equal(FALSE_SUCCESS_TRIGGER_MARKER, '<status>mixedresults</status>');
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
    'Compilation failed.', 'Authentication failed', 'Permission denied',
    'Unauthorized', 'Connection refused', 'Request timed out',
    'Timeout expired', 'Unhandled exception: boom',
    'HTTP 503 Service Unavailable', '503 Service Unavailable',
    'FAIL src/foo.test.js', '{"errorCode":"E_FAIL"}', '{"code":500}',
    '{"error_code":"AUTH_FAILED"}',
  ]) assert.throws(() => succeed(bad), /FALSE_SUCCESS_REJECTED/, bad);
  succeed('Compilation failed earlier; retry succeeded, tests pass.');
  succeed('{"errorCode":0}');
  succeed('{"code":200}');
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='j1'").get().status, 'succeeded');
  const worker = await readFile(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /TRIGGER_SCHEMA_STAMP = 'ctor-schema-v17-workerd-triggers'/);
});

function makeZip(entries) {
  const enc = new TextEncoder();
  const chunks = []; const central = []; let offset = 0;
  for (const [name, text] of entries) {
    const nameB = enc.encode(name); const data = enc.encode(text);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint32(18, data.length, true); local.setUint32(22, data.length, true);
    local.setUint16(26, nameB.length, true);
    chunks.push(new Uint8Array(local.buffer), nameB, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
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

test('2225 office: hidden/fallback excluded, shared formula, missing ref, hidden sheet', async () => {
  const docx = makeZip([['word/document.xml',
    '<w:document><w:p><w:r><w:t>Visible text</w:t></w:r>'
    + '<w:r><w:rPr><w:vanish/></w:rPr><w:t>HIDDEN_SECRET</w:t></w:r>'
    + '<mc:AlternateContent><mc:Choice><w:r><w:t>Box text</w:t></w:r></mc:Choice>'
    + '<mc:Fallback><w:r><w:t>Box text</w:t></w:r></mc:Fallback></mc:AlternateContent>'
    + '</w:p></w:document>']]);
  const text = await extractOfficeDocumentText(docx, 'a.docx');
  assert.match(text, /Visible text/);
  assert.doesNotMatch(text, /HIDDEN_SECRET/);
  assert.equal(text.match(/Box text/g).length, 1);
  assert.doesNotMatch(xmlToPlainText('<w:p><w:r><w:rPr><w:webHidden/></w:rPr><w:t>GONE</w:t></w:r><w:r><w:t>kept</w:t></w:r></w:p>'), /GONE/);

  const xlsx = makeZip([
    ['xl/workbook.xml', "<workbook><sheets><sheet name='Data' r:id='rId1'/><sheet name='Secret' state='veryHidden' r:id='rId2'/></sheets></workbook>"],
    ['xl/_rels/workbook.xml.rels', "<Relationships><Relationship Id='rId1' Target='worksheets/sheet1.xml'/><Relationship Id='rId2' Target='worksheets/sheet2.xml'/></Relationships>"],
    ['xl/worksheets/sheet1.xml', "<worksheet><sheetData>"
      + "<row r='3'><c><v>7</v></c><c r='B3'><f t='shared' si='0' ref='B3:B4'>A3*2</f><v>14</v></c></row>"
      + "<row r='4'><c r='B4'><f t='shared' si='0'/><v>16</v></c></row>"
      + '</sheetData></worksheet>'],
    ['xl/worksheets/sheet2.xml', "<worksheet><sheetData><row r='1'><c r='A1'><v>99</v></c></row></sheetData></worksheet>"],
  ]);
  const sheet = await extractOfficeDocumentText(xlsx, 'a.xlsx');
  assert.match(sheet, /Data!A3=7/); // synthesized ref, not Data!=7
  assert.match(sheet, /Data!B4==A3\*2 \(16\)/); // shared formula master reused
  assert.match(sheet, /Secret \(hidden\)!A1=99/);
});

test('2225 metering: labels + raw/async cursor finalize', async () => {
  assert.equal(sqlLabel('SELECT * FROM main.jobs'), 'select:jobs');
  assert.equal(sqlLabel("SELECT '--x' FROM jobs"), 'select:jobs');
  assert.equal(sqlLabel("SELECT '/*x*/' FROM jobs"), 'select:jobs');
  assert.equal(sqlLabel('DROP TABLE IF EXISTS jobs'), 'drop:jobs');
  assert.equal(sqlLabel('UPDATE OR IGNORE jobs SET x=1'), 'update:jobs');
  assert.equal(sqlLabel('CREATE TABLE IF NOT EXISTS jobs (id)'), 'create:jobs');

  const meter = createQuotaMeter();
  const cursor = {
    rowsRead: 0, rowsWritten: 0,
    raw() { this.rowsRead = 9; return [[1], [2]]; },
    async *[Symbol.asyncIterator]() { this.rowsRead = 4; yield { a: 1 }; },
  };
  const exec = meter.wrapExec(() => cursor);
  for (const _row of exec('SELECT * FROM jobs').raw()) { /* consume */ }
  for await (const _row of exec('SELECT * FROM leases')) { /* consume */ }
  await new Promise((r) => setTimeout(r, 5));
  const snap = meter.snapshot();
  assert.equal(snap.by_label['select:jobs'].rows_read, 9);
  assert.equal(snap.by_label['select:leases'].rows_read, 4);
});

test('2225 skills: BOM frontmatter, INDEX cap, case duplicates', async () => {
  const parsed = parseSkillFrontmatter('﻿---\nname: alpha\ndescription: Concise.\n---\nBody\n');
  assert.equal(parsed.hasFrontmatter, true);
  assert.equal(parsed.name, 'alpha');

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'skills-2225-'));
  const root = path.join(tmp, 'skills');
  for (const dir of ['alpha', 'Alpha']) {
    await mkdir(path.join(root, dir), { recursive: true });
    await writeFile(path.join(root, dir, 'SKILL.md'),
      `---\nname: ${dir}\ndescription: Concise.\n---\nBody\n`);
  }
  await writeFile(path.join(root, 'INDEX.md'), 'x'.repeat(70_000));
  const report = await lintSkillsDirectory(root);
  assert.equal(report.ok, false);
  assert.ok(report.budgetErrors.some((e) => e.includes('top_level_index_bytes_exceeds_cap')));
  const { readdirSync } = await import('node:fs');
  if (readdirSync(root).filter(n => n.toLowerCase() === 'alpha').length === 2) {
    assert.ok(report.items.some((i) => i.errors.some((e) => e.includes('duplicate_skill_dir_case_insensitive'))));
  }
});

test('2225 daemon queue: proof mismatch rejected, concurrent retries safe', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'queue-2225-'));
  const entry = {
    status: 'queued_unread', explicit_unread: true, kind: 'telegram_link_reference',
    reference: { url: 'https://example.com/big.txt', file_name: 'big.txt' },
  };
  const lying = {
    link: async ({ sink }) => {
      await sink(new TextEncoder().encode('short'));
      return { bytes: 999, sha256: '0'.repeat(64) };
    },
  };
  await assert.rejects(
    consumeQueuedMediaEntry({ entry, jobKey: 'bad1', outputDir: tmp, downloaders: lying }),
    /queue_proof_mismatch/);
  // No final file was made reusable by the rejected proof.
  const { createHash } = await import('node:crypto');
  const good = {
    link: async ({ sink }) => {
      const bytes = new TextEncoder().encode('hello queued world');
      await sink(bytes);
      return { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    },
  };
  const [a, b] = await Promise.all([
    consumeQueuedMediaEntry({ entry, jobKey: 'bad1', outputDir: tmp, downloaders: good }),
    consumeQueuedMediaEntry({ entry, jobKey: 'bad1', outputDir: tmp, downloaders: good }),
  ]);
  assert.equal(a.sha256, b.sha256);
  assert.equal(a.bytes, b.bytes);
});

test('2225 interconnect: canonical lanes, live-only recruiter', () => {
  assert.equal(laneFor('Gemini').entity, 'gemini');
  assert.equal(laneFor('workers_ai').entity, 'workers-ai');
  assert.equal(laneFor('nope'), null);
  const claims = new Map();
  const claimed = claimLane(claims, 't1', 'GEMINI', { GEMINI_ENABLED: '1' });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.claimed_by, 'gemini');
  // UNPROVEN/external reached claims cannot recruit.
  const cold = expandingCircle(['dsh', 'copilot'], {});
  assert.ok(cold.every((r) => r.recruit_via === null));
  const warm = expandingCircle(['Gemini'], { GEMINI_ENABLED: '1' });
  assert.ok(warm.some((r) => r.recruit_via === 'gemini'));
  assert.ok(!warm.some((r) => r.entity === 'gemini'));
});

test('2225 monolith ratchet: worker/ingress/mcp/oauth/classifier caps', async () => {
  const lines = async (f) => (await readFile(new URL(f, import.meta.url), 'utf8')).split('\n').length - 1;
  assert.ok(await lines('../src/worker.mjs') <= 3841, 'worker ratchet');
  assert.ok(await lines('../src/ingress.mjs') <= 2989, 'ingress ratchet');
  assert.ok(await lines('../src/mcp.mjs') <= 1020, 'mcp ratchet');
  assert.ok(await lines('../src/oauth-mcp.mjs') <= 1000, 'oauth ratchet');
  assert.ok(await lines('../src/output-classifier.mjs') <= 902, 'classifier ratchet');
});
