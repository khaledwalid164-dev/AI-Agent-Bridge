// I+E+B proof tests (expand-1906, base main 377422e).
// I: 5 parsers accept only own bot username / bare. E: metering UTC
// rotation in snapshot + cursor day attribution. B narrow-honest:
// XLSX numbers/sharedStrings, DOCX headers/footers/footnotes,
// explicit truncation marker (no silent 65536 cut).
import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { commandSuffixAllowed, parseTelegramAgentCommand, parseTelegramAgentsCommand, parseTelegramBothCommand } from '../src/telegram-agents.mjs';
import { classifyTelegramFastPath } from '../src/telegram-fast-path.mjs';
import { parseConsensusCommand } from '../src/dual-consensus.mjs';
import { createQuotaMeter } from '../src/metering.mjs';
import { extractOfficeDocumentText } from '../src/ingress.mjs';

function zip(files) {
  const parts = [];
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const content = Buffer.from(f.content, 'utf8');
    const deflated = f.deflate !== false;
    const data = deflated ? deflateRawSync(content) : content;
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4);
    h.writeUInt16LE(deflated ? 8 : 0, 8);
    h.writeUInt32LE(data.length, 18); h.writeUInt32LE(content.length, 22);
    h.writeUInt16LE(name.length, 26);
    parts.push(h, name, data);
  }
  return Buffer.concat(parts);
}

test('I: all 5 parsers reject @other_bot, accept own (case-insens.) and bare', () => {
  assert.equal(parseTelegramAgentsCommand('/agents@other_bot'), false);
  assert.equal(parseTelegramAgentsCommand('/agents@khaled_bridge_2026_bot'), true);
  assert.equal(parseTelegramAgentsCommand('/agents@KHALED_BRIDGE_2026_BOT'), true);
  assert.equal(parseTelegramAgentsCommand('/agents'), true);
  assert.equal(parseTelegramAgentsCommand('/agents@OurBot', 'OurBot'), true);
  assert.equal(parseTelegramAgentsCommand('/agents@other_bot', ''), false); // explicit empty = fail closed
  assert.deepEqual(parseTelegramAgentCommand('/muse@khaled_bridge_2026_bot do x'), { agent: 'muse', task: 'do x' });
  assert.equal(parseTelegramAgentCommand('/muse@other_bot do x'), null);
  assert.deepEqual(parseTelegramAgentCommand('/dot ping'), { agent: 'dot', task: 'ping' });
  assert.equal(parseTelegramBothCommand('/both@other_bot x'), null);
  assert.deepEqual(parseTelegramBothCommand('/both@khaled_bridge_2026_bot x'), { agents: ['muse', 'instinct'], task: 'x' });
  assert.equal(parseConsensusCommand('/trio@other_bot x'), null);
  assert.equal(parseConsensusCommand('/quad@other_bot x'), null);
  assert.deepEqual(parseConsensusCommand('/quad@khaled_bridge_2026_bot x'), { mode: 'quad', word: 'quad', task: 'x' });
  assert.deepEqual(parseConsensusCommand('/trio x'), { mode: 'trio', word: 'trio', task: 'x' });
  assert.equal(classifyTelegramFastPath('/help@other_bot'), null);
  assert.deepEqual(classifyTelegramFastPath('/help@khaled_bridge_2026_bot'), { intent: 'help' });
  assert.deepEqual(classifyTelegramFastPath('/help'), { intent: 'help' });
  assert.equal(commandSuffixAllowed('other_bot', '@OurBot'), false);
  assert.equal(commandSuffixAllowed(undefined), true);
});

test('E: snapshot rolls UTC day when idle across midnight', async () => {
  let now = Date.UTC(2026, 11, 14, 23, 59, 0);
  const meter = createQuotaMeter({ now: () => now });
  const exec = meter.wrapExec(() => ({ rowsRead: 5, rowsWritten: 1, toArray: () => [1] }));
  exec('SELECT * FROM jobs').toArray();
  await new Promise(r => setImmediate(r));
  let snap = meter.snapshot();
  assert.equal(snap.utc_day, '2026-12-14');
  assert.equal(snap.totals_utc_today.rows_read, 5);
  now = Date.UTC(2026, 11, 15, 0, 1, 0); // idle across midnight, no records
  snap = meter.snapshot();
  assert.equal(snap.utc_day, '2026-12-15');
  assert.equal(snap.totals_utc_today.rows_read, 0);
  assert.equal(snap.totals_utc_today_window, 'utc_day:2026-12-15');
  assert.equal(snap.totals_since_boot.rows_read, 5); // since-boot preserved
});

test('E: cursor opened pre-midnight, consumed post-midnight, does not inflate new day', async () => {
  let now = Date.UTC(2026, 11, 14, 23, 59, 59);
  const meter = createQuotaMeter({ now: () => now });
  const cursor = { rowsRead: 0, rowsWritten: 0, toArray: () => [1, 2, 3] };
  const exec = meter.wrapExec(() => cursor);
  const wrapped = exec('SELECT * FROM jobs');
  await new Promise(r => setImmediate(r)); // microtask finalize rowsRead=0 pre-midnight
  now = Date.UTC(2026, 11, 15, 0, 0, 30);
  cursor.rowsRead = 7; // delta lands post-midnight
  wrapped.toArray();
  const snap = meter.snapshot();
  assert.equal(snap.utc_day, '2026-12-15');
  assert.equal(snap.totals_since_boot.rows_read, 7);
  assert.equal(snap.totals_utc_today.rows_read, 0); // pre-midnight work, not new day
});

test('B: numbers-only XLSX (no sharedStrings) extracts numbers with sheet+address', async () => {
  const xlsx = zip([
    { name: 'xl/workbook.xml', content: '<workbook><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', content: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>' },
    { name: 'xl/worksheets/sheet1.xml', content: '<worksheet><sheetData><row r="1"><c r="A1"><v>42</v></c><c r="B1"><v>3.5</v></c></row><row r="2"><c r="A2" t="b"><v>1</v></c><c r="B2"><f>SUM(A1:B1)</f><v>45.5</v></c></row></sheetData></worksheet>' },
  ]);
  const text = await extractOfficeDocumentText(xlsx, 'nums.xlsx');
  assert.match(text, /Data!A1=42/);
  assert.match(text, /Data!B1=3\.5/);
  assert.match(text, /Data!A2=TRUE/);
  assert.match(text, /Data!B2==SUM\(A1:B1\) \(45\.5\)/);
});

test('B: mixed XLSX resolves sharedStrings + inlineStr alongside numbers', async () => {
  const xlsx = zip([
    { name: 'xl/sharedStrings.xml', content: '<sst><si><t>Revenue</t></si><si><r><t>Q4 </t></r><r><t>Total</t></r></si></sst>' },
    { name: 'xl/worksheets/sheet1.xml', content: '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1"><v>1500000</v></c><c r="C1" t="inlineStr"><is><t>note</t></is></c><c r="D1" t="s"><v>1</v></c></row></sheetData></worksheet>' },
  ]);
  const text = await extractOfficeDocumentText(xlsx, 'mixed.xlsx');
  assert.match(text, /Sheet1!A1=Revenue/);
  assert.match(text, /Sheet1!B1=1500000/);
  assert.match(text, /Sheet1!C1=note/);
  assert.match(text, /Sheet1!D1=Q4 Total/);
});

test('B: DOCX headers/footers/footnotes extracted labelled', async () => {
  const docx = zip([
    { name: 'word/document.xml', content: '<w:document><w:body><w:p><w:t>Body text</w:t></w:p></w:body></w:document>' },
    { name: 'word/header1.xml', content: '<w:hdr><w:p><w:t>HeaderTitle</w:t></w:p></w:hdr>' },
    { name: 'word/footer1.xml', content: '<w:ftr><w:p><w:t>FooterPage</w:t></w:p></w:ftr>' },
    { name: 'word/footnotes.xml', content: '<w:footnotes><w:footnote><w:p><w:t>FootnoteNote</w:t></w:p></w:footnote></w:footnotes>' },
  ]);
  const text = await extractOfficeDocumentText(docx, 'doc.docx');
  assert.match(text, /Body text/);
  assert.match(text, /\[header1\][\s\S]*HeaderTitle/);
  assert.match(text, /\[footer1\][\s\S]*FooterPage/);
  assert.match(text, /\[footnotes\][\s\S]*FootnoteNote/);
});

test('B: >64KiB deflated part reads past 64KiB; >256KiB part carries explicit marker', async () => {
  const filler = 'x'.repeat(100000);
  const docx = zip([{ name: 'word/document.xml', content: `<w:document><w:body><w:p><w:t>${filler}ENDMARKER</w:t></w:p></w:body></w:document>` }]);
  const text = await extractOfficeDocumentText(docx, 'big.docx');
  assert.match(text, /ENDMARKER/); // beyond old silent 65536 cap
  assert.doesNotMatch(text, /\[truncated/);
  const huge = 'y'.repeat(300000);
  const docx2 = zip([{ name: 'word/document.xml', content: `<w:document><w:body><w:p><w:t>${huge}</w:t></w:p></w:body></w:document>` }]);
  const text2 = await extractOfficeDocumentText(docx2, 'huge.docx');
  assert.match(text2, /\[truncated: part exceeded 262144 bytes\]/);
});
