// Expected-output schema gate (CrewAI expected_output + A2A artifact
// pattern, architecture only). Zero-dependency JSON-Schema subset.
// A dispatch may carry expected_output_schema_ref (named schema below,
// mirrored in registry/schemas.json) or an inline expected_output_schema.
// Completion payloads must validate or dead-letter with
// reason=schema_validation_failed. Absent schema = legacy unchanged.
// Schemas are validated at dispatch: an invalid/oversized schema is a
// typed reject and is never stored. Patterns are allowlist-checked
// (no backreferences, lookaround, or nested quantifiers) to stay
// ReDoS-safe on the $0 edge.

export const MAX_SCHEMA_NODES = 128;
export const MAX_SCHEMA_DEPTH = 8;
export const MAX_SCHEMA_BYTES = 8192;
export const MAX_PATTERN_LENGTH = 128;
export const MAX_ITEMS_VALIDATED = 256;
export const MAX_PATTERN_SUBJECT_LENGTH = 4096;

export const BUILTIN_SCHEMAS = Object.freeze({
  // A success envelope: {"success":false} with no error key fails by
  // construction (enum [true]), closing the pure success-false shape
  // whenever a caller opts into this schema.
  'bridge.success-envelope.v1': Object.freeze({
    type: 'object',
    required: ['success'],
    properties: {
      success: { enum: [true] },
      result: {},
      output: { type: 'string' },
    },
    additionalProperties: true,
  }),
  'bridge.text.v1': Object.freeze({ type: 'string', minLength: 1 }),
  'bridge.verdict.v1': Object.freeze({
    type: 'object',
    required: ['status'],
    properties: {
      status: { enum: ['succeeded', 'partial'] },
      summary: { type: 'string' },
    },
    additionalProperties: true,
  }),
});

const KNOWN_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const KNOWN_KEYS = new Set([
  'type', 'required', 'properties', 'additionalProperties', 'items',
  'enum', 'const', 'pattern', 'minLength', 'maxLength', 'minimum',
  'maximum', 'minItems', 'maxItems', 'allOf', 'anyOf', 'oneOf', 'not',
  'description', 'title',
]);

function createCharSet(any = false) {
  return { asciiLow: 0n, asciiHigh: 0n, nonAscii: any, any };
}

function addCharToSet(set, code) {
  if (code < 0) return;
  if (code < 64) set.asciiLow |= (1n << BigInt(code));
  else if (code < 128) set.asciiHigh |= (1n << BigInt(code - 64));
  else set.nonAscii = true;
}

function addRangeToSet(set, from, to) {
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  if (hi < 128) {
    for (let c = lo; c <= hi; c += 1) addCharToSet(set, c);
  } else {
    for (let c = lo; c < 128; c += 1) addCharToSet(set, c);
    set.nonAscii = true;
  }
}

function mergeCharSets(a, b) {
  if (!a) return b;
  if (!b) return a;
  return {
    asciiLow: a.asciiLow | b.asciiLow,
    asciiHigh: a.asciiHigh | b.asciiHigh,
    nonAscii: a.nonAscii || b.nonAscii,
    any: a.any || b.any,
  };
}

function charSetsOverlap(a, b) {
  if (!a || !b) return true;
  if (a.any || b.any) return true;
  if ((a.asciiLow & b.asciiLow) !== 0n) return true;
  if ((a.asciiHigh & b.asciiHigh) !== 0n) return true;
  if (a.nonAscii && b.nonAscii) return true;
  return false;
}

function escapeClassCharSet(code) {
  const set = createCharSet(false);
  if (code === 'd') { addRangeToSet(set, 48, 57); return set; }
  if (code === 'w') {
    addRangeToSet(set, 48, 57);
    addRangeToSet(set, 65, 90);
    addRangeToSet(set, 97, 122);
    addCharToSet(set, 95);
    return set;
  }
  if (code === 's') {
    for (const c of [9, 10, 11, 12, 13, 32]) addCharToSet(set, c);
    set.nonAscii = true;
    return set;
  }
  if (code === 'D' || code === 'W' || code === 'S') {
    const pos = escapeClassCharSet(code.toLowerCase());
    set.asciiLow = (~pos.asciiLow) & ((1n << 64n) - 1n);
    set.asciiHigh = (~pos.asciiHigh) & ((1n << 64n) - 1n);
    set.nonAscii = true;
    return set;
  }
  set.any = true;
  return set;
}

function parseCharClass(pattern, startIdx) {
  let i = startIdx + 1;
  let negated = false;
  if (pattern[i] === '^') { negated = true; i += 1; }
  const set = createCharSet(false);
  const tokens = [];
  let hasOverlap = false;
  const markChar = (code) => {
    const single = createCharSet(false);
    addCharToSet(single, code);
    if (charSetsOverlap(set, single)) hasOverlap = true;
    addCharToSet(set, code);
  };
  while (i < pattern.length && pattern[i] !== ']') {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) {
      const esc = pattern[i + 1];
      if (/[dwsDWS]/.test(esc)) {
        const es = escapeClassCharSet(esc);
        if (charSetsOverlap(set, es)) hasOverlap = true;
        set.asciiLow |= es.asciiLow;
        set.asciiHigh |= es.asciiHigh;
        set.nonAscii = set.nonAscii || es.nonAscii;
        set.any = set.any || es.any;
        tokens.push({ isEscapeClass: true });
        i += 2;
        continue;
      }
      const code = esc === 'n' ? 10 : esc === 'r' ? 13 : esc === 't' ? 9 : esc.charCodeAt(0);
      tokens.push({ code });
      i += 2;
    } else {
      tokens.push({ code: ch.charCodeAt(0) });
      i += 1;
    }
    if (tokens.length >= 3 && tokens[tokens.length - 2].code === 45 && !tokens[tokens.length - 2].isEscapeClass
      && tokens[tokens.length - 3].code !== undefined && tokens[tokens.length - 1].code !== undefined) {
      const from = tokens[tokens.length - 3].code;
      const to = tokens[tokens.length - 1].code;
      tokens.splice(tokens.length - 3, 3);
      const rangeSet = createCharSet(false);
      addRangeToSet(rangeSet, from, to);
      if (charSetsOverlap(set, rangeSet)) hasOverlap = true;
      addRangeToSet(set, from, to);
    }
  }
  for (const tok of tokens) {
    if (tok.code !== undefined) markChar(tok.code);
  }
  const endIdx = i < pattern.length && pattern[i] === ']' ? i + 1 : i;
  const finalSet = negated
    ? {
      asciiLow: (~set.asciiLow) & ((1n << 64n) - 1n),
      asciiHigh: (~set.asciiHigh) & ((1n << 64n) - 1n),
      nonAscii: true,
      any: set.any,
    }
    : set;
  return { endIdx, charSet: finalSet, hasOverlap };
}

function parseQuantifier(pattern, idx) {
  if (idx >= pattern.length) return null;
  const ch = pattern[idx];
  let min = 1;
  let max = 1;
  let nextIdx = idx;
  if (ch === '*') { min = 0; max = Infinity; nextIdx = idx + 1; }
  else if (ch === '+') { min = 1; max = Infinity; nextIdx = idx + 1; }
  else if (ch === '?') { min = 0; max = 1; nextIdx = idx + 1; }
  else if (ch === '{') {
    const m = pattern.slice(idx).match(/^\{(\d+)(?:,(\d*))?\}/);
    if (!m) return null;
    min = Number(m[1]);
    max = m[2] === undefined ? min : (m[2] === '' ? Infinity : Number(m[2]));
    nextIdx = idx + m[0].length;
  } else {
    return null;
  }
  if (pattern[nextIdx] === '?') nextIdx += 1;
  return { min, max, repeating: max >= 2, nullable: min === 0, nextIdx };
}

function parseRegexAst(pattern) {
  let pos = 0;
  const parseSeq = () => {
    const items = [];
    while (pos < pattern.length && pattern[pos] !== '|' && pattern[pos] !== ')') {
      const ch = pattern[pos];
      if (ch === '^' || ch === '$') {
        pos += 1;
        continue;
      }
      let atom;
      if (ch === '(') {
        pos += 1;
        if (pattern[pos] === '?') {
          if (pattern[pos + 1] !== ':') throw new Error('unsupported_group');
          pos += 2;
        }
        const branches = parseAlt();
        if (pattern[pos] !== ')') throw new Error('unclosed_group');
        pos += 1;
        atom = { kind: 'group', branches };
      } else if (ch === '[') {
        const cls = parseCharClass(pattern, pos);
        pos = cls.endIdx;
        atom = { kind: 'class', charSet: cls.charSet, hasClassOverlap: cls.hasOverlap };
      } else if (ch === '.') {
        pos += 1;
        atom = { kind: 'dot', charSet: createCharSet(true) };
      } else if (ch === '\\') {
        pos += 1;
        if (pos >= pattern.length) throw new Error('dangling_escape');
        const esc = pattern[pos];
        pos += 1;
        if (esc === 'b' || esc === 'B') continue;
        if (/[dwsDWS]/.test(esc)) {
          atom = { kind: 'class', charSet: escapeClassCharSet(esc), hasClassOverlap: false };
        } else if (esc === 'p' || esc === 'P') {
          if (pattern[pos] === '{') {
            const end = pattern.indexOf('}', pos);
            if (end === -1) throw new Error('unclosed_unicode_prop');
            pos = end + 1;
          }
          atom = { kind: 'dot', charSet: createCharSet(true) };
        } else {
          const code = esc === 'n' ? 10 : esc === 'r' ? 13 : esc === 't' ? 9 : esc.charCodeAt(0);
          const set = createCharSet(false);
          addCharToSet(set, code);
          atom = { kind: 'literal', charSet: set };
        }
      } else if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
        throw new Error('unexpected_quantifier');
      } else {
        pos += 1;
        const set = createCharSet(false);
        addCharToSet(set, ch.charCodeAt(0));
        atom = { kind: 'literal', charSet: set };
      }
      const quant = parseQuantifier(pattern, pos);
      if (quant) {
        pos = quant.nextIdx;
        if (parseQuantifier(pattern, pos)) throw new Error('stacked_quantifier');
      }
      items.push({ atom, quant });
    }
    return items;
  };
  const parseAlt = () => {
    const branches = [parseSeq()];
    while (pos < pattern.length && pattern[pos] === '|') {
      pos += 1;
      branches.push(parseSeq());
    }
    return branches;
  };
  const branches = parseAlt();
  if (pos !== pattern.length) throw new Error('trailing_tokens');
  return branches;
}

function analyzeSeq(items, underRepeating = false) {
  let hasRepeating = false;
  let canMatchEmpty = true;
  let leading = createCharSet(false);
  let trailing = createCharSet(false);
  let canLead = true;
  const itemInfos = [];
  for (const item of items) {
    const q = item.quant;
    const itemRepeating = Boolean(q?.repeating);
    const childUnderRepeating = itemRepeating || underRepeating;
    const atomInfo = item.atom.kind === 'group'
      ? analyzeAlt(item.atom.branches, childUnderRepeating)
      : {
        unsafe: Boolean(childUnderRepeating && item.atom.hasClassOverlap),
        hasRepeating: false,
        canMatchEmpty: false,
        leading: item.atom.charSet,
        trailing: item.atom.charSet,
      };
    if (atomInfo.unsafe) return { unsafe: true };
    if (itemRepeating && (atomInfo.hasRepeating || atomInfo.canMatchEmpty)) return { unsafe: true };
    const itemEmpty = Boolean(q?.nullable || atomInfo.canMatchEmpty);
    if (itemRepeating) hasRepeating = true;
    if (atomInfo.hasRepeating) hasRepeating = true;
    if (canLead) leading = mergeCharSets(leading, atomInfo.leading);
    if (!itemEmpty) canLead = false;
    trailing = itemEmpty ? mergeCharSets(trailing, atomInfo.trailing) : atomInfo.trailing;
    if (!itemEmpty) canMatchEmpty = false;
    itemInfos.push({
      repeating: itemRepeating || atomInfo.hasRepeating,
      nullable: itemEmpty,
      leading: atomInfo.leading,
      trailing: atomInfo.trailing,
      fullSet: itemCharSet(item.atom),
    });
  }

  // Reject sequential repeating items reachable across nullable gaps whose char sets overlap.
  for (let i = 0; i < itemInfos.length; i += 1) {
    const leftInfo = itemInfos[i];
    if (!leftInfo.repeating) continue;
    const leftSet = mergeCharSets(leftInfo.trailing, leftInfo.fullSet);
    for (let j = i + 1; j < itemInfos.length; j += 1) {
      const rightInfo = itemInfos[j];
      const rightSet = mergeCharSets(rightInfo.leading, rightInfo.fullSet);
      if (rightInfo.repeating && charSetsOverlap(leftSet, rightSet)) {
        return { unsafe: true };
      }
      if (!rightInfo.nullable) break;
    }
  }

  return { unsafe: false, hasRepeating, canMatchEmpty, leading, trailing };
}

function itemCharSet(atom) {
  if (atom.kind !== 'group') return atom.charSet;
  let set = createCharSet(false);
  for (const branch of atom.branches) {
    for (const item of branch) {
      set = mergeCharSets(set, itemCharSet(item.atom));
    }
  }
  return set;
}

function analyzeAlt(branches, quantifiedRepeating) {
  let hasRepeating = false;
  let canMatchEmpty = false;
  let leading = createCharSet(false);
  let trailing = createCharSet(false);
  const branchInfos = [];
  for (const seq of branches) {
    const info = analyzeSeq(seq, quantifiedRepeating);
    if (info.unsafe) return { unsafe: true };
    if (info.hasRepeating) hasRepeating = true;
    if (info.canMatchEmpty) canMatchEmpty = true;
    leading = mergeCharSets(leading, info.leading);
    trailing = mergeCharSets(trailing, info.trailing);
    branchInfos.push(info);
  }
  if (quantifiedRepeating && branches.length > 1) {
    if (canMatchEmpty) return { unsafe: true };
    for (let i = 0; i < branchInfos.length; i += 1) {
      for (let j = i + 1; j < branchInfos.length; j += 1) {
        if (charSetsOverlap(branchInfos[i].leading, branchInfos[j].leading)) {
          return { unsafe: true };
        }
      }
    }
  }
  return { unsafe: false, hasRepeating, canMatchEmpty, leading, trailing };
}

export function isSafePattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_PATTERN_LENGTH) return false;
  if (/\\[1-9]|\(\?<?[=!]|\(\?<|\(\?P/.test(pattern)) return false; // backrefs / lookaround / named groups
  try { new RegExp(pattern); } catch { return false; }
  try {
    const ast = parseRegexAst(pattern);
    const analysis = analyzeAlt(ast, false);
    return !analysis.unsafe;
  } catch {
    return false;
  }
}

// Validate a schema document itself. Returns {ok, errors[]}.
export function validateSchema(schema) {
  const errors = [];
  let nodes = 0;
  let bytes = 0;
  try { bytes = JSON.stringify(schema ?? null).length; } catch { return { ok: false, errors: ['schema_not_serializable'] }; }
  if (bytes > MAX_SCHEMA_BYTES) return { ok: false, errors: ['schema_too_large'] };
  const walk = (node, depth, path) => {
    nodes += 1;
    if (nodes > MAX_SCHEMA_NODES) { errors.push('schema_too_many_nodes'); return; }
    if (depth > MAX_SCHEMA_DEPTH) { errors.push(`schema_too_deep:${path}`); return; }
    if (node === true || node === false) return;
    if (!node || typeof node !== 'object' || Array.isArray(node)) { errors.push(`schema_not_object:${path}`); return; }
    for (const key of Object.keys(node)) {
      if (!KNOWN_KEYS.has(key)) errors.push(`unknown_schema_key:${path}.${key}`);
    }
    if (node.type !== undefined) {
      const types = Array.isArray(node.type) ? node.type : [node.type];
      if (!types.length || types.some(t => !KNOWN_TYPES.has(t))) errors.push(`bad_type:${path}`);
    }
    if (node.required !== undefined && (!Array.isArray(node.required) || node.required.some(r => typeof r !== 'string'))) {
      errors.push(`bad_required:${path}`);
    }
    if (node.pattern !== undefined && !isSafePattern(node.pattern)) errors.push(`unsafe_pattern:${path}`);
    if (node.enum !== undefined && (!Array.isArray(node.enum) || node.enum.length === 0 || node.enum.length > 64)) {
      errors.push(`bad_enum:${path}`);
    }
    if (node.properties !== undefined) {
      if (!node.properties || typeof node.properties !== 'object' || Array.isArray(node.properties)) errors.push(`bad_properties:${path}`);
      else for (const [k, v] of Object.entries(node.properties)) walk(v, depth + 1, `${path}.${k}`);
    }
    if (node.items !== undefined) walk(node.items, depth + 1, `${path}[]`);
    if (node.additionalProperties !== undefined && typeof node.additionalProperties === 'object') {
      walk(node.additionalProperties, depth + 1, `${path}.*`);
    }
    for (const comb of ['allOf', 'anyOf', 'oneOf']) {
      if (node[comb] !== undefined) {
        if (!Array.isArray(node[comb]) || node[comb].length === 0 || node[comb].length > 16) errors.push(`bad_${comb}:${path}`);
        else node[comb].forEach((sub, i) => walk(sub, depth + 1, `${path}.${comb}[${i}]`));
      }
    }
    if (node.not !== undefined) walk(node.not, depth + 1, `${path}.not`);
    for (const numKey of ['minLength', 'maxLength', 'minItems', 'maxItems']) {
      if (node[numKey] !== undefined && (!Number.isInteger(node[numKey]) || node[numKey] < 0)) errors.push(`bad_${numKey}:${path}`);
    }
    for (const numKey of ['minimum', 'maximum']) {
      if (node[numKey] !== undefined && !Number.isFinite(node[numKey])) errors.push(`bad_${numKey}:${path}`);
    }
  };
  walk(schema, 0, '$');
  return { ok: errors.length === 0, errors: [...new Set(errors)].slice(0, 16) };
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

// Canonical equality (P1): JSON.stringify is key-order sensitive, so
// enum/const object values falsely mismatched on key order alone.
function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  return keysA.length === keysB.length
    && keysA.every((key, i) => key === keysB[i] && deepEqual(a[key], b[key]));
}

// Validate a value against a (pre-validated) schema. Bounded recursion.
export function validateAgainstSchema(value, schema, path = '$', depth = 0) {
  const errors = [];
  if (depth > MAX_SCHEMA_DEPTH + 8) return { ok: false, errors: [`value_too_deep:${path}`] };
  if (schema === true || schema === undefined) return { ok: true, errors };
  if (schema === false) return { ok: false, errors: [`forbidden:${path}`] };
  if (!schema || typeof schema !== 'object') return { ok: false, errors: [`bad_schema:${path}`] };
  if (schema.const !== undefined && !deepEqual(value, schema.const)) errors.push(`const_mismatch:${path}`);
  if (schema.enum !== undefined && !schema.enum.some(e => deepEqual(value, e))) errors.push(`enum_mismatch:${path}`);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = typeOf(value);
    const matches = types.some(t => t === actual || (t === 'number' && actual === 'integer'));
    if (!matches) { errors.push(`type_mismatch:${path}:expected_${types.join('|')}_got_${actual}`); return { ok: false, errors }; }
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`too_short:${path}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`too_long:${path}`);
    if (schema.pattern !== undefined && isSafePattern(schema.pattern)) {
      // Fail closed instead of truncating (P1): an anchored pattern
      // tested on a 4096-char prefix could false-pass/false-fail.
      if (value.length > MAX_PATTERN_SUBJECT_LENGTH) errors.push(`pattern_subject_too_long:${path}`);
      else if (!new RegExp(schema.pattern).test(value)) errors.push(`pattern_mismatch:${path}`);
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`below_minimum:${path}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`above_maximum:${path}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`too_few_items:${path}`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`too_many_items:${path}`);
    if (schema.items !== undefined) {
      // Fail closed instead of validating only a prefix (P1): items
      // past the bound were previously unchecked entirely.
      if (value.length > MAX_ITEMS_VALIDATED) errors.push(`too_many_items_to_validate:${path}`);
      else value.forEach((item, i) => errors.push(...validateAgainstSchema(item, schema.items, `${path}[${i}]`, depth + 1).errors));
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const req of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, req)) errors.push(`missing_required:${path}.${req}`);
    }
    const props = schema.properties ?? {};
    for (const [key, sub] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        errors.push(...validateAgainstSchema(value[key], sub, `${path}.${key}`, depth + 1).errors);
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) errors.push(`additional_property:${path}.${key}`);
      }
    } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) {
          errors.push(...validateAgainstSchema(value[key], schema.additionalProperties, `${path}.${key}`, depth + 1).errors);
        }
      }
    }
  }
  for (const sub of schema.allOf ?? []) errors.push(...validateAgainstSchema(value, sub, path, depth + 1).errors);
  if (schema.anyOf && !schema.anyOf.some(sub => validateAgainstSchema(value, sub, path, depth + 1).ok)) errors.push(`anyof_mismatch:${path}`);
  if (schema.oneOf && schema.oneOf.filter(sub => validateAgainstSchema(value, sub, path, depth + 1).ok).length !== 1) errors.push(`oneof_mismatch:${path}`);
  if (schema.not && validateAgainstSchema(value, schema.not, path, depth + 1).ok) errors.push(`not_mismatch:${path}`);
  return { ok: errors.length === 0, errors: errors.slice(0, 16) };
}

// Extract the candidate value from a completion output: object passes
// through; string tries direct JSON, then a fenced JSON block, then
// prose+fenced; otherwise the raw string (for type:string schemas).
export function extractOutputValue(output) {
  if (output && typeof output === 'object') return { value: output, shape: 'object' };
  const text = String(output ?? '');
  const trimmed = text.trim();
  try { return { value: JSON.parse(trimmed), shape: 'json' }; } catch { /* fall through */ }
  const fenced = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)```/i);
  if (fenced) {
    try { return { value: JSON.parse(fenced[1].trim()), shape: trimmed.startsWith('```') ? 'fenced' : 'prose_fenced' }; } catch { /* fall through */ }
  }
  return { value: text, shape: 'text' };
}

// Resolve the schema a dispatch carries, if any. Returns
// {present, schema, ref, error} — error is a typed dispatch reject.
export function resolveExpectedOutputSchema(payload, decision) {
  const ref = payload?.expected_output_schema_ref ?? decision?.expected_output_schema_ref ?? null;
  const inline = payload?.expected_output_schema ?? decision?.expected_output_schema ?? null;
  if (ref == null && inline == null) return { present: false, schema: null, ref: null, error: null };
  if (ref != null) {
    if (typeof ref !== 'string' || !Object.prototype.hasOwnProperty.call(BUILTIN_SCHEMAS, ref)) {
      return { present: true, schema: null, ref: typeof ref === 'string' ? ref.slice(0, 128) : null, error: 'unknown_expected_output_schema_ref' };
    }
    return { present: true, schema: BUILTIN_SCHEMAS[ref], ref, error: null };
  }
  const check = validateSchema(inline);
  if (!check.ok) return { present: true, schema: null, ref: null, error: 'invalid_expected_output_schema', details: check.errors };
  return { present: true, schema: inline, ref: null, error: null };
}

// Completion gate. No schema => {applies:false, ok:true} (legacy).
export function checkExpectedOutput(output, payload, decision) {
  const resolved = resolveExpectedOutputSchema(payload, decision);
  if (!resolved.present) return { applies: false, ok: true, reason: null, errors: [] };
  if (resolved.error) {
    // A stored job should never carry an invalid schema (dispatch
    // rejects it); if one slips through, fail closed.
    return { applies: true, ok: false, reason: 'schema_validation_failed', errors: [resolved.error] };
  }
  const { value, shape } = extractOutputValue(output);
  const result = validateAgainstSchema(value, resolved.schema);
  return {
    applies: true,
    ok: result.ok,
    reason: result.ok ? null : 'schema_validation_failed',
    errors: result.errors,
    shape,
    ref: resolved.ref,
  };
}
