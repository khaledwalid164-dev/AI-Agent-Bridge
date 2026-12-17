// Wave-0040 proof: SSRF redirect hops, Telegram oversized chunk,
// classifier canonical escapes + trigger parity, office entry-cap
// marker, daemon lock steal, skills lint crash isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { FALSE_SUCCESS_TRIGGER_SQL, FALSE_SUCCESS_TRIGGER_MARKER } from '../src/false-success-trigger.mjs';
import { formatTelegramChunks } from '../src/telegram-format.mjs';
import { buildTelegramLinkQueueEntry } from '../src/telegram-media.mjs';
import { downloadQueuedTelegramLink, validateQueueEntry } from '../local/telegram-media-consumer.mjs';
import { extractZipEntries, extractOfficeDocumentText } from '../src/telegram-archive.mjs';
import { acquireDaemonInstanceLock } from '../local/daemon.mjs';
import { lintSkillsDirectory } from '../scripts/bridge-doctor.mjs';

test('0040 SSRF: private link entries refused, redirect hop refused before fetch', async () => {
  assert.equal(buildTelegramLinkQueueEntry({ url: 'https://localhost/admin' }), null);
  assert.equal(buildTelegramLinkQueueEntry({ url: 'https://127.0.0.1/x.bin' }), null);
  assert.equal(buildTelegramLinkQueueEntry({ url: 'https://10.0.0.5/x.bin' }), null);
  assert.ok(buildTelegramLinkQueueEntry({ url: 'https://example.com/big.bin' }));
  const entry = buildTelegramLinkQueueEntry({ url: 'https://example.com/big.bin' });
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    return { status: 302, ok: false, headers: { get: (h) => (h === 'location' ? 'https://127.0.0.1/internal' : null) } };
  };
  await assert.rejects(
    downloadQueuedTelegramLink({ entry, fetchImpl, sink: async () => {} }),
    /queue_link_refused/,
  );
  assert.deepEqual(fetched, ['https://example.com/big.bin']);
  assert.throws(() => validateQueueEntry({
    kind: 'telegram_link_reference', status: 'queued_unread', explicit_unread: true,
    reference: { url: 'https://localhost/admin' },
  }), /queue_link_refused/);
});

test('0040 Telegram: no chunk exceeds cap, truncation marked', () => {
  const chunks = formatTelegramChunks('word '.repeat(6000));
  assert.ok(chunks.length <= 6);
  for (const c of chunks) assert.ok(c.length <= 3500, `chunk ${c.length}`);
  assert.ok(chunks.at(-1).endsWith('…'));
  const pre = formatTelegramChunks('```\n' + 'x'.repeat(30000) + '\n```');
  for (const c of pre) assert.ok(c.length <= 3500, `pre chunk ${c.length}`);
});

const INVALID = ['Command failed with exit code 1', 'command failed (exit code 1)', 'CI failed', 'Workflow failed', 'Test run failed', 'Process exited with non-zero status', 'exited with code -1', '{"delivered":false}', '{"sent":false}', '{"published":false}', '{"merged":false}', '{"deployed":false}', '{"message":"Internal server error"}', 'HTTP error 500', 'status code 500', 'OOMKilled', 'No space left on device', 'DNS resolution failed'];
const VALID = ['Task completed successfully.', '{"delivered":true}', '{"success":true}', 'All tests passed.', 'CI passed', 'status code 200', 'HTTP error handling was added and tests pass.'];
test('0040 classifier: canonical escapes rejected, controls valid', () => {
  for (const s of INVALID) assert.equal(detectFalseSuccessOutput(s).invalid, true, s);
  for (const s of VALID) assert.equal(detectFalseSuccessOutput(s).invalid, false, s);
});

test('0040 trigger parity: new shapes rejected in SQLite', async () => {
  assert.equal(FALSE_SUCCESS_TRIGGER_MARKER, '<status>mixedresults</status>');
  assert.ok(FALSE_SUCCESS_TRIGGER_SQL.includes(FALSE_SUCCESS_TRIGGER_MARKER));
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, result_json TEXT, last_error TEXT, provider TEXT, exit_code INTEGER)');
  db.exec(FALSE_SUCCESS_TRIGGER_SQL);
  db.prepare("INSERT INTO jobs VALUES ('j1','running',NULL,NULL,NULL,NULL)").run();
  const succeed = (r) => db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex', exit_code=0 WHERE id='j1'").run(JSON.stringify(r));
  for (const bad of ['CI failed', 'Command failed with exit code 1', '{"delivered":false}', '{"merged":false}', 'HTTP error 500', 'OOMKilled'])
    assert.throws(() => succeed(bad), /FALSE_SUCCESS_REJECTED/, bad);
  succeed('{"delivered":true}');
  succeed('All tests passed.');
  const worker = await readFile(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /TRIGGER_SCHEMA_STAMP = 'ctor-schema-v17-workerd-triggers'/);
});

function makeZip(entries) {
  // Stored (method 0) zip with central directory.
  const enc = new TextEncoder();
  const parts = []; const central = []; let offset = 0;
  for (const [name, text] of entries) {
    const nameB = enc.encode(name); const data = enc.encode(text);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(8, 0, true);
    local.setUint32(18, data.length, true); local.setUint32(22, data.length, true);
    local.setUint16(26, nameB.length, true);
    parts.push(new Uint8Array(local.buffer), nameB, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true); cen.setUint16(10, 0, true);
    cen.setUint32(20, data.length, true); cen.setUint32(24, data.length, true);
    cen.setUint16(28, nameB.length, true); cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameB);
    offset += 30 + nameB.length + data.length;
  }
  const centralStart = offset;
  let centralSize = 0; for (const c of central) centralSize += c.length;
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, entries.length, true); eocd.setUint16(10, entries.length, true);
  eocd.setUint32(12, centralSize, true); eocd.setUint32(16, centralStart, true);
  const all = [...parts, ...central, new Uint8Array(eocd.buffer)];
  const out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
  let at = 0; for (const p of all) { out.set(p, at); at += p.length; }
  return out;
}

test('0040 office: entry cap truncation is marked, never silent', async () => {
  const entries = [['word/document.xml', '<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>']];
  for (let i = 0; i < 70; i += 1) entries.push([`word/header${i}.xml`, `<w:hdr><w:p><w:r><w:t>H${i}</w:t></w:r></w:p></w:hdr>`]);
  const zip = makeZip(entries);
  const got = await extractZipEntries(zip, 60);
  assert.equal(got.length, 60);
  assert.equal(got.totalEntries, 71);
  assert.equal(got.entriesTruncated, true);
  const text = await extractOfficeDocumentText(zip, 'doc.docx');
  assert.match(text, /\[truncated: archive has 71 entries; only first 60 read\]/);
});

test('0040 daemon lock: empty lock not stolen, same-pid refused', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wave0040-'));
  const lockPath = path.join(dir, 'daemon.lock');
  await writeFile(lockPath, '');
  await assert.rejects(acquireDaemonInstanceLock({ lockPath, pid: 424242 }), /daemon_already_running/);
  await writeFile(lockPath, `${process.pid}\n`);
  await assert.rejects(acquireDaemonInstanceLock({ lockPath, pid: process.pid }), /already holds/);
  await writeFile(lockPath, '999999999\n');
  const lock = await acquireDaemonInstanceLock({ lockPath, pid: process.pid, isAlive: () => false });
  await lock.release();
});

test('0040 skills lint: one malformed skill does not crash the report', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wave0040-skills-'));
  await mkdir(path.join(dir, 'bad', 'SKILL.md'), { recursive: true });
  await mkdir(path.join(dir, 'good'), { recursive: true });
  await writeFile(path.join(dir, 'good', 'SKILL.md'), '---\nname: good\ndescription: A good skill for testing purposes here.\n---\nBody.\n');
  const report = await lintSkillsDirectory(dir);
  assert.equal(report.total, 2);
  const bad = report.items.find((i) => i.skill === 'bad');
  assert.equal(bad.status, 'error');
  assert.ok(report.items.find((i) => i.skill === 'good'));
});
