// Archive/office document extraction extracted verbatim from
// src/ingress.mjs (expand-next monolith shrink): pure byte->text
// helpers, zero imports, no env/fetch/state, so behaviour is
// identical by construction. ingress.mjs imports + re-exports
// these names for compatibility with existing callers/tests.

export function uint8ToBase64(bytes) {
  if (!bytes || bytes.byteLength === 0) return '';
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x4000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

export async function extractZipEntries(bytes, maxEntries = 50) {
  if (!bytes || bytes.byteLength < 30) { const empty = []; empty.totalEntries = 0; empty.entriesTruncated = false; return empty; }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = [];
  // N150: parse central directory (handles data-descriptor entries).
  let eocd = -1;
  for (let i = bytes.byteLength - 22; i >= Math.max(0, bytes.byteLength - 22 - 65536); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd >= 0) {
    const count = view.getUint16(eocd + 10, true);
    let off = view.getUint32(eocd + 16, true);
    for (let n = 0; n < count && entries.length < maxEntries && off + 46 <= bytes.byteLength; n++) {
      if (view.getUint32(off, true) !== 0x02014b50) break;
      const method = view.getUint16(off + 10, true);
      const compressedSize = view.getUint32(off + 20, true);
      const uncompressedSize = view.getUint32(off + 24, true);
      const nameLen = view.getUint16(off + 28, true);
      const extraLen = view.getUint16(off + 30, true);
      const commentLen = view.getUint16(off + 32, true);
      const localOff = view.getUint32(off + 42, true);
      if (off + 46 + nameLen > bytes.byteLength) break;
      const fileName = new TextDecoder().decode(bytes.subarray(off + 46, off + 46 + nameLen));
      // Resolve data via local header at localOff.
      if (localOff + 30 <= bytes.byteLength && view.getUint32(localOff, true) === 0x04034b50) {
        const lName = view.getUint16(localOff + 26, true);
        const lExtra = view.getUint16(localOff + 28, true);
        const dataStart = localOff + 30 + lName + lExtra;
        const dataEnd = dataStart + compressedSize;
        if (dataEnd <= bytes.byteLength) {
          entries.push({ fileName, method, compressedSize, uncompressedSize, data: bytes.subarray(dataStart, dataEnd) });
        }
      }
      off += 46 + nameLen + extraLen + commentLen;
    }
    if (entries.length) { entries.totalEntries = count; entries.entriesTruncated = count > entries.length; return entries; }
  }
  // Fallback: local-header scan (legacy zips without central directory).
  let offset = 0;
  while (offset + 30 <= bytes.byteLength && entries.length < maxEntries) {
    if (view.getUint32(offset, true) !== 0x04034b50) break;
    const flags = view.getUint16(offset + 6, true);
    const method = view.getUint16(offset + 8, true);
    const compressedSize = view.getUint32(offset + 18, true);
    const uncompressedSize = view.getUint32(offset + 22, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    if (flags & 0x08) break; // data descriptor: sizes unknown locally
    if (offset + 30 + nameLen + extraLen > bytes.byteLength) break;
    const fileName = new TextDecoder().decode(bytes.subarray(offset + 30, offset + 30 + nameLen));
    const dataStart = offset + 30 + nameLen + extraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.byteLength) break;
    entries.push({ fileName, method, compressedSize, uncompressedSize, data: bytes.subarray(dataStart, dataEnd) });
    offset = dataEnd;
  }
  entries.totalEntries = entries.length;
  entries.entriesTruncated = entries.length >= maxEntries && offset + 30 <= bytes.byteLength;
  return entries;
}
export async function decompressDeflateRawWithMeta(compressedBytes, limit = 65536, format = 'deflate-raw') {
  if (!compressedBytes || compressedBytes.byteLength === 0) return { text: '', truncated: false };
  try {
    if (typeof DecompressionStream === 'function') {
      const ds = new DecompressionStream(format);
      const writer = ds.writable.getWriter();
      writer.write(compressedBytes).catch(() => {});
      writer.close().catch(() => {});
      const reader = ds.readable.getReader();
      const parts = [];
      let total = 0;
      let truncated = false;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        if (total + value.byteLength > limit) {
          if (total < limit) {
            parts.push(value.subarray(0, limit - total));
            total = limit;
          }
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        parts.push(value);
        total += value.byteLength;
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.byteLength;
      }
      return { text: new TextDecoder().decode(out), truncated };
    }
  } catch { /* non-fatal: return null on corrupt or truncated deflate stream */ }
  return null;
}
export async function decompressDeflateRaw(compressedBytes, limit = 65536, format = 'deflate-raw') {
  const res = await decompressDeflateRawWithMeta(compressedBytes, limit, format);
  return res ? res.text : null;
}

export function xmlToPlainText(xml) {
  if (!xml || typeof xml !== 'string') return '';
  // Expand-2203 DOCX depth: tracked deletions (w:del/w:delText) and
  // field instructions (w:instrText) are NOT document text — including
  // them presented deleted/field-code content as if present.
  const cleaned = xml
    .replace(/<w:del\b[^>]*>[\s\S]*?<\/w:del>/gi, ' ')
    .replace(/<w:(?:delText|instrText)\b[^>]*>[\s\S]*?<\/w:(?:delText|instrText)>/gi, ' ')
    // Expand-2225: mc:Fallback duplicates the mc:Choice content
    // (text boxes/shapes read twice); hidden runs (w:vanish /
    // w:webHidden) are not visible document text.
    .replace(/<mc:Fallback\b[^>]*>[\s\S]*?<\/mc:Fallback>/gi, ' ')
    .replace(/<w:r\b[^>]*>(?:(?!<\/w:r>)[\s\S])*?<w:(?:vanish|webHidden)\b[^>]*\/>[\s\S]*?<\/w:r>/gi, ' ')
    .replace(/<w:tab\b[^>]*\/>/gi, '\t')
    .replace(/<w:br\b[^>]*\/>/gi, '\n')
    .replace(/<a:br\b[^>]*\/>/gi, '\n');
  return decodeXmlEntities(cleaned
    .replace(/<w:p(?:\s+[^>]*)?>/gi, '\n')
    .replace(/<row(?:\s+[^>]*)?>/gi, '\n')
    .replace(/<a:p(?:\s+[^>]*)?>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Office part cap: parity across deflated/stored and docx/xlsx/pptx/odf/
// epub (was silent 65536 for deflated office parts). Truncation is ALWAYS
// marked explicitly — never a silent cut presented as a full read.
export const OFFICE_PART_MAX_BYTES = 262144;
const TRUNC_MARK = `\n[truncated: part exceeded ${OFFICE_PART_MAX_BYTES} bytes]`;

async function readZipEntryText(entry) {
  if (!entry) return { text: '', truncated: false };
  let truncated = Number(entry.uncompressedSize) > OFFICE_PART_MAX_BYTES
    || (entry.method !== 8 && entry.data.byteLength > OFFICE_PART_MAX_BYTES);
  // Expand-2203: non-deflate compression (bzip2/lzma/...) decoded as
  // stored produced garbled text presented as a read; honest empty.
  if (entry.method !== 0 && entry.method !== 8) return { text: '', truncated: false, unsupportedMethod: entry.method };
  if (entry.method === 8) {
    const res = await decompressDeflateRawWithMeta(entry.data, OFFICE_PART_MAX_BYTES);
    if (!res) return { text: '', truncated };
    return { text: res.text ?? '', truncated: Boolean(truncated || res.truncated) };
  }
  const text = new TextDecoder().decode(entry.data.subarray(0, OFFICE_PART_MAX_BYTES));
  return { text: text ?? '', truncated };
}
function withTruncMark(plain, truncated) {
  return truncated && plain ? `${plain}${TRUNC_MARK}` : plain;
}
function decodeXmlEntities(s) {
  return String(s ?? '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    // Expand-2203: one invalid numeric entity must not kill the whole
    // extraction (fromCodePoint throws >0x10FFFF); keep it literal.
    // &amp; decodes LAST so &amp;lt; stays the literal text &lt;.
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => { const cp = parseInt(h, 16); return cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m; })
    .replace(/&#(\d+);/g, (m, d) => { const cp = Number(d); return cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m; })
    .replace(/&amp;/g, '&');
}
function xmlAttr(tag, name) {
  const m = String(tag).match(new RegExp(`\\b${name}="([^"]*)"`))
    || String(tag).match(new RegExp(`\\b${name}='([^']*)'`)); // expand-2203 single-quoted attrs are valid XML
  return m ? decodeXmlEntities(m[1]) : null;
}
// All <t> run texts inside an XML fragment, joined (rich-text runs).
function xmlRunText(fragment) {
  // Expand-2203: phonetic guide runs (rPh) duplicate the base text.
  const noPhonetic = String(fragment).replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/gi, '');
  return [...noPhonetic.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi)]
    .map(m => decodeXmlEntities(m[1])).join('');
}

// XLSX narrow-honest: sheet names/order from workbook.xml (+rels),
// sharedStrings indexed, worksheet cells as Sheet!A1=value incl.
// numbers/bools/errors/formulas/inlineStr — a numbers-only workbook
// (no sharedStrings part) extracts its numbers instead of ''.
async function extractXlsxText(entries, fileName) {
  const byName = new Map(); for (const e of entries) if (!byName.has(e.fileName)) byName.set(e.fileName, e); // expand-2203 first-wins, matching docx find()
  const sheetEntries = entries.filter(e => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.fileName));
  const sharedEntry = byName.get('xl/sharedStrings.xml');
  if (!sheetEntries.length && !sharedEntry) return '';
  let shared = [];
  let truncatedAny = false;
  if (sharedEntry) {
    const { text, truncated } = await readZipEntryText(sharedEntry);
    truncatedAny ||= truncated;
    shared = [...text.matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/gi)].map(m => xmlRunText(m[1]));
  }
  // Sheet name -> worksheet part via workbook.xml + rels; fallback sheetN order.
  const sheets = [];
  const wb = byName.get('xl/workbook.xml');
  if (wb && sheetEntries.length) {
    const { text: wbXml, truncated } = await readZipEntryText(wb);
    truncatedAny ||= truncated;
    const relsEntry = byName.get('xl/_rels/workbook.xml.rels');
    const rels = new Map();
    if (relsEntry) {
      const { text: relsXml } = await readZipEntryText(relsEntry);
      for (const m of relsXml.matchAll(/<Relationship\b[^>]*>/gi)) {
        const id = xmlAttr(m[0], 'Id'); const target = xmlAttr(m[0], 'Target');
        if (id && target) rels.set(id, target.replace(/^\//, '').replace(/^xl\//, ''));
      }
    }
    for (const m of wbXml.matchAll(/<sheet\b[^>]*>/gi)) {
      const rawName = xmlAttr(m[0], 'name') ?? `Sheet${sheets.length + 1}`;
      const sheetState = xmlAttr(m[0], 'state');
      const name = sheetState && sheetState !== 'visible' ? `${rawName} (hidden)` : rawName; // expand-2225 honesty
      const rid = xmlAttr(m[0], 'r:id');
      const target = rid ? rels.get(rid) : null;
      const entry = (target && byName.get(`xl/${target}`)) || sheetEntries[sheets.length];
      if (entry) sheets.push({ name, entry });
    }
  }
  if (!sheets.length) {
    sheetEntries
      .sort((a, b) => a.fileName.localeCompare(b.fileName, undefined, { numeric: true }))
      .forEach((entry, i) => sheets.push({ name: `Sheet${i + 1}`, entry }));
  }
  const lines = [];
  const MAX_CELLS = 2000;
  let cellCount = 0;
  for (const { name, entry } of sheets) {
    const { text: xml, truncated } = await readZipEntryText(entry);
    truncatedAny ||= truncated;
    const sharedFormulas = new Map(); // expand-2225 si -> master formula text
    let rowIndex = 0;
    for (const rowM of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/gi)) {
      rowIndex += 1;
      const rowNum = Number(xmlAttr(rowM[1], 'r')) || rowIndex;
      const cells = [];
      let colIndex = 0;
      for (const cM of rowM[2].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>|<c\b([^>]*)\/>/gi)) {
        colIndex += 1;
        if (cellCount >= MAX_CELLS) break;
        const attrs = cM[1] ?? cM[3] ?? '';
        const inner = cM[2] ?? '';
        // Expand-2225: cells without r= get a synthesized A1 ref
        // from row/column position instead of "Sheet!=value".
        let ref = xmlAttr(attrs, 'r') ?? '';
        if (!ref) {
          let col = colIndex; let letters = '';
          while (col > 0) { const rem = (col - 1) % 26; letters = String.fromCharCode(65 + rem) + letters; col = Math.floor((col - 1) / 26); }
          ref = `${letters}${rowNum}`;
        }
        const type = xmlAttr(attrs, 't');
        const v = inner.match(/<v>([\s\S]*?)<\/v>/i)?.[1];
        const fTag = inner.match(/<f\b([^>]*)>([\s\S]*?)<\/f>|<f\b([^>]*)\/>/i);
        let formula = fTag ? (fTag[2] ?? '') : null;
        if (fTag) {
          const fAttrs = fTag[1] ?? fTag[3] ?? '';
          const si = xmlAttr(fAttrs, 'si');
          if (formula && si != null) sharedFormulas.set(si, formula);
          else if (!formula && si != null && sharedFormulas.has(si)) formula = sharedFormulas.get(si);
          else if (!formula && si != null) formula = 'shared-formula';
        }
        let value = null;
        if (type === 's' && v != null) value = shared[Number(v)] ?? '';
        else if (type === 'inlineStr') value = xmlRunText(inner);
        else if (type === 'b') value = v === '1' ? 'TRUE' : 'FALSE';
        else if (v != null) value = decodeXmlEntities(v); // number / str / e (error)
        if (formula != null) {
          const f = `=${decodeXmlEntities(formula)}`;
          value = value != null && value !== '' ? `${f} (${value})` : f;
        }
        if (value == null || value === '') continue;
        cells.push(`${name}!${ref}=${value}`);
        cellCount += 1;
      }
      if (cells.length) lines.push(cells.join(' | '));
      if (cellCount >= MAX_CELLS) { lines.push(`[truncated: cell cap ${MAX_CELLS} reached]`); break; }
    }
    if (cellCount >= MAX_CELLS) break;
  }
  // Shared-strings-only workbook (no worksheet parts): keep legacy read.
  if (!lines.length && shared.length) lines.push(...shared.filter(Boolean));
  if (!lines.length) return '';
  return `[XLSX: ${fileName || 'spreadsheet.xlsx'}]\n${withTruncMark(lines.join('\n'), truncatedAny)}`;
}

export async function extractOfficeDocumentText(bytes, fileName = '', mimeType = '', env = {}, prompt = null) {
  const entries = await extractZipEntries(bytes, 60).catch(() => []);
  const text = await extractOfficeDocumentTextInner(bytes, fileName, mimeType, env, prompt, entries);
  // wave-0040: entry cap must never silently drop sheets/parts.
  if (text && entries.entriesTruncated) {
    return `${text}\n[truncated: archive has ${entries.totalEntries} entries; only first ${entries.length} read]`;
  }
  return text;
}
async function extractOfficeDocumentTextInner(bytes, fileName, mimeType, env, prompt, entries) {
  try {
    if (entries.length > 0) {
      const docxEntry = entries.find(e => e.fileName === 'word/document.xml');
      if (docxEntry) {
        const { text: xml, truncated } = await readZipEntryText(docxEntry);
        const sections = [];
        if (xml) {
          const plain = xmlToPlainText(xml);
          if (plain) sections.push(withTruncMark(plain, truncated));
        }
        // Headers/footers/footnotes/endnotes/comments: labelled, bounded.
        const aux = entries
          .filter(e => /^word\/(header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/i.test(e.fileName))
          .sort((a, b) => a.fileName.localeCompare(b.fileName));
        for (const e of aux) {
          const part = await readZipEntryText(e);
          const plain = part.text ? xmlToPlainText(part.text) : '';
          if (plain) sections.push(`[${e.fileName.replace(/^word\//, '').replace(/\.xml$/, '')}]\n${withTruncMark(plain, part.truncated)}`);
        }
        if (sections.length) return `[DOCX: ${fileName || 'document.docx'}]\n${sections.join('\n\n')}`;
      }
      const xlsxText = await extractXlsxText(entries, fileName);
      if (xlsxText) return xlsxText;
      const slideEntries = entries.filter(e => /^ppt\/slides\/slide\d+\.xml$/i.test(e.fileName))
        .sort((a, b) => a.fileName.localeCompare(b.fileName, undefined, { numeric: true }));
      if (slideEntries.length > 0) {
        const slideTexts = [];
        for (let i = 0; i < Math.min(slideEntries.length, 10); i++) {
          const { text: xml, truncated } = await readZipEntryText(slideEntries[i]);
          if (xml) {
            const plain = xmlToPlainText(xml);
            if (plain) slideTexts.push(`Slide ${i + 1}: ${withTruncMark(plain, truncated)}`);
          }
        }
        if (slideEntries.length > 10) slideTexts.push(`[truncated: ${slideEntries.length - 10} more slide(s) not read]`);
        if (slideTexts.length > 0) return `[PPTX: ${fileName || 'presentation.pptx'}]\n${slideTexts.join('\n\n')}`;
      }
      const odfEntry = entries.find(e => e.fileName === 'content.xml');
      if (odfEntry) {
        const { text: xml, truncated } = await readZipEntryText(odfEntry);
        if (xml) { const plain = xmlToPlainText(xml); if (plain) return `[ODF: ${fileName || 'document'}]\n${withTruncMark(plain, truncated)}`; }
      }
      const epubEntries = entries.filter(e => /\.(xhtml|html|htm)$/i.test(e.fileName) && !/nav|toc/i.test(e.fileName)).slice(0, 10);
      if (epubEntries.length) {
        const texts = [];
        for (const e of epubEntries) {
          const { text: xml, truncated } = await readZipEntryText(e);
          if (xml) { const plain = xmlToPlainText(xml); if (plain) texts.push(withTruncMark(plain, truncated)); }
        }
        if (texts.length) return `[EPUB: ${fileName || 'book.epub'}]\n${texts.join('\n\n')}`;
      }
    }
  } catch { /* non-fatal: return empty string when office XML extraction fails */ }
  return ''; // extraction failed: caller marks media_unreadable, no fabricated excerpt
}

export function extractTarEntries(bytes, maxEntries = 40) {
  const entries = [];
  if (!bytes || bytes.byteLength < 512) return entries;
  let off = 0;
  const dec = new TextDecoder();
  while (off + 512 <= bytes.byteLength && entries.length < maxEntries) {
    const name = dec.decode(bytes.subarray(off, off + 100)).replace(/\0.*$/, '').trim();
    if (!name) break;
    const sizeText = dec.decode(bytes.subarray(off + 124, off + 136)).replace(/\0.*$/, '').trim();
    const size = Number.parseInt(sizeText, 8);
    if (!Number.isFinite(size) || size < 0) break;
    const prefix = dec.decode(bytes.subarray(off + 345, off + 500)).replace(/\0.*$/, '').trim();
    entries.push({ fileName: prefix ? `${prefix}/${name}` : name, uncompressedSize: size });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

export async function extractArchiveSummary(bytes, fileName = '') {
  try {
    const entries = await extractZipEntries(bytes, 40);
    const list = entries.length ? entries : extractTarEntries(bytes, 40);
    if (list.length > 0) {
      const fileList = list.map(e => `${e.fileName} (${e.uncompressedSize || e.compressedSize} bytes)`).join('\n');
      const capNote = list.length >= 40 ? '\n[truncated: listing capped at 40 entries; more may exist]' : '';
      return `[Archive: ${fileName || 'archive'} (${list.length} files listed; contents not extracted)]:\n${fileList}${capNote}`;
    }
  } catch { /* non-fatal: return empty string when archive header listing fails */ }
  return ''; // unreadable archive: caller marks media_unreadable, never a fake summary
}

// Legacy binary Office (.doc/.xls/.ppt) and RTF: bounded printable-string
// extraction only, honestly labeled; empty result => unreadable.
export function extractLegacyDocumentStrings(bytes, fileName = '') {
  if (!bytes?.byteLength) return '';
  const runs = [];
  let totalLen = 0;
  const pushRun = (run) => {
    runs.push(run);
    totalLen += (runs.length > 1 ? 1 : 0) + run.length;
  };
  const isPrintable = c => c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127) || c >= 0xa0;
  // UTF-16LE runs (dominant in legacy Office).
  let cur = '';
  for (let i = 0; i + 1 < bytes.byteLength && totalLen < 12000; i += 2) {
    const lo = bytes[i], hi = bytes[i + 1];
    if (hi === 0 && isPrintable(lo)) cur += String.fromCharCode(lo);
    else {
      const trimmed = cur.trim();
      if (trimmed.length >= 4) pushRun(trimmed);
      cur = '';
    }
  }
  {
    const trimmed = cur.trim();
    if (trimmed.length >= 4) pushRun(trimmed);
  }
  if (totalLen < 40) {
    cur = '';
    for (let i = 0; i < bytes.byteLength && totalLen < 12000; i++) {
      if (isPrintable(bytes[i]) && bytes[i] < 127) cur += String.fromCharCode(bytes[i]);
      else {
        const trimmed = cur.trim();
        if (trimmed.length >= 6 && /[a-zA-Z]{3,}/.test(cur)) pushRun(trimmed);
        cur = '';
      }
    }
    const trimmed = cur.trim();
    if (trimmed.length >= 6) pushRun(trimmed);
  }
  const text = runs.join(' ').replace(/\s+/g, ' ').trim().slice(0, 12000);
  return text.length >= 20 ? `[Legacy document strings: ${fileName || 'document'} (partial extraction)]\n${text}` : '';
}
