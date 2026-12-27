// Extracted pure helper routines from output-classifier.mjs to keep the
// monolith strictly under its line and UTF-8 byte ratchets.
import { SIGNATURE_ALIASES } from './classifier-tables.mjs';

export function stripHistoryScopes(text) {
  const re = /["']?(?:previous|prior|history|last)[\w-]*["']?\s*[:=]\s*/gi;
  let out = ''; let last = 0; let m;
  while ((m = re.exec(text)) !== null) {
    let i = re.lastIndex;
    if (text[i] === '{' || text[i] === '[') {
      let depth = 0; let inStr = false;
      for (; i < text.length; i += 1) {
        const ch = text[i];
        if (inStr) {
          if (ch === '"') {
            let bs = 0;
            while (i - 1 - bs >= 0 && text[i - 1 - bs] === '\\') bs += 1;
            if (bs % 2 === 0) inStr = false;
          }
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{' || ch === '[') depth += 1;
        else if ((ch === '}' || ch === ']') && --depth === 0) { i += 1; break; }
      }
    } else {
      const scalar = /^("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,;\n}\]]+)/.exec(text.slice(i));
      i += scalar ? scalar[0].length : 0;
    }
    out += text.slice(last, m.index) + ' '; last = i; re.lastIndex = i;
  }
  return out + text.slice(last);
}

export function tapFailure(normalized, text) {
  const unfolded = normalized.replace(/\\r\\n|\\n/g, '\n').replace(/\\t/g, '  ');
  const lines = unfolded.split(/\r?\n/);
  const hasTapContext = lines.some(l => /^\s*TAP version \d+\s*$/i.test(l)
    || /^\s*1\.\.\d+(?:\s+#.*)?\s*$/.test(l)
    || /^\s*ok(?:\s+\d+)?(?:\s|$)/i.test(l));
  for (const line of lines) {
    if (/^\s*bail out!(?:\s.*)?$/i.test(line)) return true;
    if (/^\s*not[ \t]+ok(?:[ \t]+\d+(?:[ \t].*)?|[ \t]*[-\u2013\u2014:].*|[ \t]*)$/i.test(line)
      && !/#\s*(?:todo|skip)\b/i.test(line)) return true;
    if (hasTapContext && /^\s*severity:\s*fail(?:ed|ure)?\s*$/i.test(line)) return true;
  }
  if (/^\s*#\s*fail(?:ed|ures?)?\s+[1-9]\d*\b/im.test(text.replace(/\\n/g, '\n'))) return true;
  if (hasTapContext
    && lines.some(l => /^\s*1\.\.0\s*$/.test(l))
    && !lines.some(l => /^\s*ok(?:\s+\d+)?(?:\s|$)/i.test(l))) return true;
  return false;
}

export function testReportFailure(normalized, text) {
  const unfolded = normalized.replace(/\\r\\n|\\n/g, '\n').replace(/\\t/g, '  ');
  const raw = text.replace(/\\n/g, '\n');
  const lines = unfolded.split(/\r?\n/).map(l => l.replace(/^[\s{\["']*(?:result|output|stdout|text)["']?\s*[:=]\s*["']?/i, ''));
  const pats = [
    /^\s*(?:=+\s*)?(?:\d+\s+passed,\s*)?[1-9]\d*\s+failed(?:\s*[,;|]|\s+in\s+[\d.]+s?\b|\s*$)/i,
    /^\s*FAILED\s+\S*(?:::|\.py\b|test)/i,
    /^\s*short test summary info\b/i,
    /^\s*--- FAIL:/,
    /^FAIL\s+\S+\s+[\d.]+s\s*$/,
    /^FAIL\s*$/,
    /^FAIL\s+\S*[\/.]\S*\s*$/,
    /^FAIL:\s*\S+\s*$/i,
    /^\s*test result:\s*FAILED\b/i,
    /^\s*(?:Test Suites|Test Files|Tests)[:\s].*\b[1-9]\d*\s+failed\b/i,
    /^\s*[1-9]\d*\s+(?:failing|tests?\s+failed)\s*$/i,
    /^\s*\d+\s+examples?,\s*[1-9]\d*\s+failures?\b/i,
    /^\s*FAILURES!\s*$/,
    /^\s*Tests:\s*\d+,\s*Assertions:\s*\d+,\s*(?:Failures|Errors):\s*[1-9]\d*\b/i,
    /(?:^|\s)Tests run:\s*\d+,\s*(?:Failures:\s*[1-9]\d*|Errors:\s*[1-9]\d*)/i,
    /^\s*\d+\s+tests?\s+completed,\s*[1-9]\d*\s+failed\b/i,
    /^\s*FAILURE:\s*Build failed\b/i,
    /\b[1-9]\d*\s+tests?\s+failed\s+out\s+of\s+\d+\b/i,
    /^\/\/\S+\s+FAILED\b/,
    /^\s*make(?:\[\d+\])?:\s*\*\*\*.*\bError\s+[1-9]\d*\b/,
    /^\s*CMake Error\b/,
    /^\s*\S+\(\d+,\d+\):\s*error\s+TS\d+:/,
    /^\s*\S+:\d+:\d+:\s*(?:fatal\s+)?error:/,
  ];
  for (const line of lines) {
    for (let i = 0; i < pats.length; i++) {
      if (i === 2) continue;
      if (pats[i].test(line)) return true;
    }
  }
  if (/<testsuites?\b[^>]*\b(?:failures|errors)="[1-9]\d*"/i.test(raw)) return true;
  if (/<failure(?:\s[^>]*)?>/i.test(raw) && /<test(?:suite|case)\b/i.test(raw)) return true;
  const boundedRaw = raw.length > 65_536 ? raw.slice(-65_536) : raw;
  if (/^[ \t]*(?:[^\s\d][ \t]+)?\d+[ \t]+problems?[ \t]+\([1-9]\d*[ \t]+errors?\b/im.test(boundedRaw)) return true;
  return false;
}

export function signatureMismatch(text, expectedAgent) {
  const expected = String(expectedAgent ?? '').trim().toLowerCase();
  if (!expected) return false;
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('>'));
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const clean = line.replace(/^[>*\-#\s]+/, '').replace(/\*\*/g, '');
    const m = (i === lines.length - 1
      ? /^(?:--\s*|\(\s*)([A-Za-z][A-Za-z0-9 ._-]{0,40}?)\s*\)?[.!]?$/.exec(line) : null)
      || /^\[\s*([A-Za-z][A-Za-z0-9 ._-]{0,40}?)\s*(?:(?:→|->)\s*[^\]]+)?\]/.exec(clean)
      || /^(?:signed|signature)\s*(?:by|as|:|-)?\s*\[?\s*([A-Za-z][A-Za-z0-9 ._-]{0,40}?)\s*\]?[.!]?\s*$/i.exec(clean)
      || /^(?:—|--|-)\s*(?:signed\s*(?:by|as|:)?\s*)?([A-Za-z][A-Za-z0-9 ._-]{0,40}?)[.!]?\s*$/i.exec(
           /signed/i.test(clean) ? clean : '')
      || /^(?:agent|author|provider)\s*[:\-]\s*\[?\s*([A-Za-z][A-Za-z0-9 ._-]{0,40}?)\s*\]?[.!]?$/i.exec(clean)
      || /^(?:—|--|–)\s*([A-Za-z][A-Za-z0-9 ._-]{0,40}?)[.!]?$/i.exec(clean);
    if (!m) continue;
    const name = m[1].trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
    const acceptable = SIGNATURE_ALIASES.get(name)
      || SIGNATURE_ALIASES.get(name.replace(/ /g, '-'))
      || SIGNATURE_ALIASES.get(name.replace(/ /g, ''));
    if (acceptable && !acceptable.includes(expected)) return true;
  }
  return false;
}

export function partialSuccessReason(prose) {
  const frac = /^(\d+)\s*\/\s*(\d+)(?:\s+(?:tests?|checks?))?\s+(?:passed|passing)[.!]?$/i.exec(prose)
    || /^passed\s*[:=]\s*(\d+)\s*\/\s*(\d+)[.!]?$/i.exec(prose)
    || /^(\d+)\s+of\s+(\d+)\s+(?:tests?\s+)?passed[.!]?$/i.exec(prose);
  if (frac && Number(frac[1]) < Number(frac[2])) return 'partial_success_fraction_passed';
  if (/^0\s*\/\s*[1-9]\d*[.!]?$/.test(prose)) return 'partial_success_bare_zero_fraction';
  if (/^(?:partial success|partially (?:successful|complete|completed|done))[.!]?$/i.test(prose)) {
    return 'partial_success_partial_success_prose';
  }
  if (/^mostly (?:done|complete|completed|finished)[.!]?$/i.test(prose)) {
    return 'partial_success_mostly_done';
  }
  if (/^\{\s*["']?files_?changed["']?\s*:\s*0\s*\}$/i.test(prose)
    || /^files[_ ]changed\s*[:=]\s*0[.!]?$/i.test(prose)) {
    return 'partial_success_zero_files_changed';
  }
  return null;
}
