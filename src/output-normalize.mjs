// Output normalization (expand-2323 monolith extraction from
// output-classifier.mjs, verbatim): escape decoding, markdown-line
// normalization, shape canonicalization, fence handling. The
// classifier imports these back; verdict table stays there.

// ---- Normalization -------------------------------------------------------

export function decodeEscapes(text) {
  return text
    // F5: NFKC folds fullwidth separators/letters (success\uFF1Afalse)
    // to ASCII; numeric/colon HTML entities decode to the separator.
    .normalize('NFKC')
    // Round6: Cyrillic/Greek homoglyphs cannot launder a key
    // (suc\u0441ess:false); fold lookalikes to Latin for matching only.
    .replace(/[\u0430\u0435\u043e\u0440\u0441\u0445\u0443\u0456\u0458\u04bb\u0410\u0412\u0415\u041a\u041c\u041d\u041e\u0420\u0421\u0422\u0425\u03b1\u03b5\u03b9\u03ba\u03bd\u03bf\u03c1\u03c4\u03c5\u03c7\u0391\u0392\u0395\u0397\u0399\u039a\u039c\u039d\u039f\u03a1\u03a4\u03a7\u0396]/g,
      c => ({'\u0430':'a','\u0435':'e','\u043e':'o','\u0440':'p','\u0441':'c','\u0445':'x','\u0443':'y','\u0456':'i','\u0458':'j','\u04bb':'h','\u0410':'A','\u0412':'B','\u0415':'E','\u041a':'K','\u041c':'M','\u041d':'H','\u041e':'O','\u0420':'P','\u0421':'C','\u0422':'T','\u0425':'X','\u03b1':'a','\u03b5':'e','\u03b9':'i','\u03ba':'k','\u03bd':'v','\u03bf':'o','\u03c1':'p','\u03c4':'t','\u03c5':'u','\u03c7':'x','\u0391':'A','\u0392':'B','\u0395':'E','\u0397':'H','\u0399':'I','\u039a':'K','\u039c':'M','\u039d':'N','\u039f':'O','\u03a1':'P','\u03a4':'T','\u03a7':'X','\u0396':'Z'}[c] ?? c))
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = Number(dec);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/&#[xX]([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/(?:%[0-9a-fA-F]{2})+/g, m => { try { return decodeURIComponent(m); } catch { return m; } }) // expand-2051 percent-encoded envelope
    .replace(/&colon;/gi, ':')
    .replace(/&nbsp;/gi, ' ').replace(/&Tab;/g, '\t').replace(/&NewLine;/gi, '\n') // expand-2203 html-space entities cannot launder a pair
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))) // expand-2203 \x3a separator escape
    .replace(/&equals;/gi, '=')
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    // Round4: zero-width/bidi chars are stripped, not spaced, so a
    // split key (suc<ZWSP>cess: false) cannot launder a verdict;
    // NBSP remains a word separator.
    .replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, '') // trackr4: soft-hyphen/word-joiner/invisible operators too
    .normalize('NFD') // round5: decompose so composed accents expose combining marks
    .replace(/[\u0300-\u036f\ufe00-\ufe0f]/g, '') // round5: combining marks + variation selectors split keys too
    .replace(/\\"/g, "'") // trackr4: stringified-envelope parity (single-quote so outer string token cannot swallow the inner key)
    .replace(/\u00a0/g, ' ');
}

// Strip markdown decoration that hides a label at line start:
// "> - **ERROR_CODE:** x", "### STATUS: FAIL", "`success: false`".
export function normalizeLines(text) {
  return text.split(/\r?\n/).map(line => {
    let s = line;
    s = s.replace(/^\s*(?:>\s*)+/, ''); // blockquote
    s = s.replace(/^\s*#{1,6}\s+/, ''); // heading
    s = s.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ''); // list marker
    s = s.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1');
    s = s.replace(/\*([A-Za-z_][\w-]*\s*[:=][^*]*)\*/g, '$1'); // expand-2203 *success:* false
    s = s.replace(/`([^`\n]+)`/g, '$1');
    return s;
  }).join('\n');
}

// Expand-2051 D root: shape-dependence came from each syntax (:=, ->,
// "is", table rows, query strings, CSV/semicolon/pipe rows, paren or
// {value:...} wrapped values, leading ( [ < " wrappers) needing its own
// kin rule. Canonicalize pair syntax ONCE, generically, before the one
// verdict table — a new wrapper/separator then cannot change the verdict.
export function canonicalizeShapes(text) {
  // Expand-2203 CSV header+row: "success,error\nfalse,boom" is the
  // same verdict table transposed; emit key: value lines generically.
  const rawLines = text.split(/\r?\n/);
  const expanded = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    // Expand-2323 markdown-table transpose: header|separator|row is
    // the verdict table transposed (CSV kin below); emit pairs.
    const tbl = /^\s*\|(.+)\|\s*$/.exec(rawLines[i]);
    if (tbl && /^\s*\|[\s:|-]+\|\s*$/.test(rawLines[i + 1] ?? '') && /^\s*\|/.test(rawLines[i + 2] ?? '')) {
      const keys = tbl[1].split('|').map(k => k.trim().replace(/^"|"$/g, ''));
      const vals = rawLines[i + 2].trim().replace(/^\||\|$/g, '').split('|').map(v => v.trim().replace(/^"|"$/g, ''));
      if (keys.length === vals.length && keys.every(k => /^[A-Za-z_][\w-]*$/.test(k)) && vals.every(v => /^[A-Za-z0-9_.!-]+$/.test(v))) {
        keys.forEach((k, j) => expanded.push(`${k}: ${vals[j]}`)); i += 2; continue;
      }
    }
    const header = /^\s*"?([A-Za-z_][\w-]*)"?(?:\s*,\s*"?[A-Za-z_][\w-]*"?)+\s*$/.exec(rawLines[i]);
    const next = rawLines[i + 1];
    if (header && typeof next === 'string' && next.includes(',')) {
      const keys = rawLines[i].split(',').map(k => k.trim().replace(/^"|"$/g, ''));
      const vals = next.split(',').map(v => v.trim().replace(/^"|"$/g, ''));
      if (keys.length === vals.length && vals.every(v => /^[A-Za-z0-9_.!-]+$/.test(v))) {
        keys.forEach((k, j) => expanded.push(`${k}: ${vals[j]}`));
        i += 1;
        continue;
      }
    }
    expanded.push(rawLines[i]);
  }
  return expanded.map(line => {
    let s = line;
    // HTML presentation wrappers cannot launder a pair (<div>success:
    // false</div>); verdict XML tags are NOT in this list, so the XML
    // envelope rules below still see them.
    s = s.replace(/<\/?(?:div|span|p|b|i|strong|em|code|pre|section|article|li|ul|ol|table|thead|tbody|tr|td|th|br|hr|blockquote|small|sub|sup)\b[^>]*>/gi, ' ');
    // JS declaration assignment: const result = {success: false};
    s = s.replace(/^\s*(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?=[{[])/, '').replace(/;\s*$/, '');
    // Markdown table row: | success | false | -> success: false
    const table = /^\s*\|\s*"?([A-Za-z_][\w-]*)"?\s*\|\s*"?([^|"]+?)"?\s*\|?\s*$/.exec(s);
    if (table && !/^-+$/.test(table[2].trim())) s = `${table[1]}: ${table[2].trim()}`;
    // Whole-line CSV/semicolon/pipe/tab pair: success,false / success|false
    else {
      const row = /^\s*"?([A-Za-z_][\w-]*)"?\s*[,;|\t]\s*"?([A-Za-z0-9_.!-]+)"?\s*$/.exec(s);
      if (row) s = `${row[1]}: ${row[2]}`;
    }
    // Leading wrappers before a pair: (success: false) / "success: false"
    s = s.replace(/^(\s*)[([<"'`]+(?=[A-Za-z_][\w-]*\s*(?::=|=>|->|[:=]))/, '$1');
    // Query-string pair: ?success=false / &status=failed
    s = s.replace(/(^|[\s?&])([A-Za-z_][\w-]*)=/g, '$1$2=');
    if (/^\s*[?&]/.test(s)) s = s.replace(/^\s*[?&]/, '');
    // Alternative separators: success:=false, success -> false, success is false
    s = s.replace(/\b([A-Za-z_][\w-]*)\s*(?::=|->|===|==)\s*/g, '$1: '); // expand-2203 ==/=== comparison shape
    s = s.replace(/\b([A-Za-z_][\w-]*)\s+is\s+(false|true|failed|failure|error|denied|rejected|blocked|down|unavailable|ok|passed|succeeded)\b/gi, '$1: $2');
    // Slash/backslash pair + label-dash verdict, whole-line only.
    s = s.replace(/^\s*"?([A-Za-z_][\w-]*)"?\s*[/\\]\s*"?([A-Za-z0-9_.!-]+)"?\s*$/, '$1: $2');
    s = s.replace(/^\s*(result|status|verdict|outcome)\s*[-\u2013\u2014]\s*(failed|failure|error|denied|rejected|blocked|down|unavailable|passed|succeeded|ok)\s*[.!]?\s*$/i, '$1: $2');
    // Multiword code keys: status code: 500 / http status: 500
    s = s.replace(/\b(status|http|response|exit|return|error)\s+(code|status)\s*[:=]\s*/gi, '$1_$2: ');
    // Expand-2323: dotted bare keys (result.success: false), YAML
    // tag/anchor values (!!bool false, &a false), space flag keys
    // (success flag: false, health check: failed) are the same pairs.
    s = s.replace(/(^|[{,;\s])"?[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*\.(success|ok|status|verdict|result|outcome|state|health|error|failed|failure|passed|completed|approved|healthy|ready|valid|available|alive|online|connected|reachable|operational|working|functional|responsive|verified|confirmed|accepted|resolved|done|finished|complete|error_code|exit_code|return_code|status_code|code)"?\s*(?::=|[:=])\s*/gi, (m, pre, last) => `${pre}${last.toLowerCase()}: `); // last segment verdict-key only: main.c:5:1: error: stays a compiler report
    s = s.replace(/([A-Za-z_][\w-]*"?\s*[:=]\s*)(?:!!\w+|!\w+|&[\w-]+)\s+/g, '$1');
    s = s.replace(/\b(success|ok|passed|succeeded|health)\s+(?:flag|check)\s*[:=]\s*/gi, (m, k) => k.toLowerCase() === 'health' ? 'health: ' : `${k.toLowerCase()}_flag: `);
    // Cross-mark / negated-true values are false verdicts in any syntax.
    s = s.replace(/([A-Za-z_][\w-]*"?\s*[:=]\s*)[\u2717\u2716\u274c\u2718\u2715\u00d7]/g, '$1false');
    s = s.replace(/([A-Za-z_][\w-]*"?\s*[:=]\s*)not\s+true\b/gi, '$1false'); s = s.replace(/\b(status|result|verdict|outcome|state|phase|health|conclusion|decision|overall|success|ok|passed|completed|succeeded|approved)"?\s*[:=]\s*"?(not ok|did not succeed|did not complete|not successful|not completed|no success|not working|not responding|not ready|not verified)\b/gi, (m, k, v) => `${k.toLowerCase()}: ${v.toLowerCase().replace(/\s+/g, '_')}`); s = s.replace(/"?(passed|pass|success|successful|completed|succeeded|approved|checks_passed|tests_passed)_count"?\s*[:=]\s*"?0\b/gi, '$1: false'); s = s.replace(/"?(?:(?:tests|checks|jobs|tasks)_(?:run|executed|completed|total)|total_(?:tests|checks|jobs|tasks))"?\s*[:=]\s*"?0\b/gi, 'tests_passed: false'); s = s.replace(/"?(?:failing|broken|errored|failed)_(?:tests|checks|jobs|tasks)"?\s*[:=]\s*"?[1-9]\d*\b/gi, 'failed: true'); s = s.replace(/"?(?:all_skipped|no_tests_run|all_tests_skipped|nothing_ran)"?\s*[:=]\s*"?(?:true|yes|1)\b/gi, 'success: false'); // expand-0051 multiword verdict + generic zero/failing count keys
    s = s.replace(/([A-Za-z_][\w-]*"?\s*[:=]\s*)~(?=\s*(?:$|[,}\]]))/g, '$1null');
    s = s.replace(/^\s*([A-Za-z_][\w-]*)\s*[:=]\s*[nf]\s*$/i, '$1: false');
    // Wrapped values: success: (false), {"success":{"value":false}}, status: {value: failed}
    s = s.replace(/([A-Za-z_][\w-]*"?\s*[:=]\s*)\(\s*([^()\n]+?)\s*\)/g, '$1$2');
    s = s.replace(/("[A-Za-z_][\w-]*"|[A-Za-z_][\w-]*)\s*[:=]\s*\{\s*"?(?:value|result|state|status|verdict|outcome)"?\s*[:=]\s*("[^"]*"|'[^']*'|[^}\n]+?)\s*\}/g, '$1: $2');
    return s;
  }).join('\n');
}

export function stripFences(text) {
  return text.replace(/```[^\n]*\r?\n[\s\S]*?\r?\n```/g, '');
}

export function fencedBlocks(text) {
  const blocks = [];
  const re = /```(?:[a-zA-Z0-9_-]+)?[ \t]*\r?\n([\s\S]*?)\r?\n```/g;
  let m;
  while ((m = re.exec(text)) !== null) blocks.push(m[1]);
  return blocks;
}
