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
export const MAX_PATTERN_LENGTH = 200;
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

// Overlapping-alternation ReDoS (P1): (a|aa)+ has no nested quantifier
// yet backtracks exponentially because the alternatives can match the
// same prefix. Reject a quantified group (or a group nested inside
// one) whose top-level alternatives overlap: same first literal, one
// alternative a literal prefix of another, an empty-matching
// alternative, or a class/dot/escape-class first token that could
// match the other alternative's first character (conservative).
function splitTopLevelAlternatives(body) {
  const parts = [];
  let depth = 0; let inClass = false; let current = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '\\') { current += body.slice(i, i + 2); i += 1; continue; }
    if (inClass) { current += ch; if (ch === ']') inClass = false; continue; }
    if (ch === '[') inClass = true;
    else if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === '|' && depth === 0) { parts.push(current); current = ''; continue; }
    current += ch;
  }
  parts.push(current);
  return parts;
}

function firstToken(alt) {
  const a = alt.replace(/^\(\?:/, '');
  if (!a) return { kind: 'empty' };
  if (a[0] === '.') return { kind: 'any' };
  if (a[0] === '[') return { kind: 'class', body: a.slice(1, a.indexOf(']') === -1 ? undefined : a.indexOf(']')) };
  if (a[0] === '\\') {
    return /[dwsDWS]/.test(a[1] ?? '') ? { kind: 'escape-class', code: a[1] } : { kind: 'literal', ch: a[1] ?? '' };
  }
  if (a[0] === '(') return { kind: 'group' };
  return { kind: 'literal', ch: a[0] };
}

function alternativesOverlap(alts) {
  for (const alt of alts) {
    if (alt === '' || /^[\s\S][?*]/.test(alt)) return true; // empty-matching alternative
  }
  for (let i = 0; i < alts.length; i += 1) {
    for (let j = i + 1; j < alts.length; j += 1) {
      const a = alts[i]; const b = alts[j];
      if (a && b && (a.startsWith(b) || b.startsWith(a))) return true;
      const ta = firstToken(a); const tb = firstToken(b);
      if (ta.kind === 'any' || tb.kind === 'any' || ta.kind === 'group' || tb.kind === 'group') return true;
      if (ta.kind === 'literal' && tb.kind === 'literal' && ta.ch === tb.ch) return true;
      const classVsLiteral = (cls, lit) => cls.kind !== 'literal' && lit.kind === 'literal';
      if (classVsLiteral(ta, tb) || classVsLiteral(tb, ta)) return true; // conservative
      if (ta.kind !== 'literal' && tb.kind !== 'literal') return true; // class vs class: conservative
    }
  }
  return false;
}

function hasOverlappingQuantifiedAlternation(pattern) {
  // Collect group spans; a group is dangerous if it is quantified
  // itself or nested inside a quantified group.
  const groups = [];
  const stack = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') { i += 1; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') inClass = true;
    else if (ch === '(') stack.push(i);
    else if (ch === ')') {
      const start = stack.pop();
      if (start === undefined) return true;
      const rest = pattern.slice(i + 1);
      const exactMatch = rest.match(/^\{(\d+)\}/);
      const quantified = /^[+*]/.test(rest) || /^\{\d+,\d*\}/.test(rest) || (exactMatch !== null && Number(exactMatch[1]) >= 2);
      groups.push({ start, end: i, quantified });
    }
  }
  const quantifiedSpans = groups.filter(g => g.quantified);
  for (const group of groups) {
    const insideQuantified = quantifiedSpans.some(q => group.start >= q.start && group.end <= q.end);
    if (!insideQuantified) continue;
    let body = pattern.slice(group.start + 1, group.end);
    body = body.replace(/^\?[:=!<]/, '');
    const alts = splitTopLevelAlternatives(body);
    if (alts.length > 1 && alternativesOverlap(alts)) return true;
  }
  return false;
}

export function isSafePattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_PATTERN_LENGTH) return false;
  if (/\\[1-9]|\(\?<?[=!]|\(\?<|\(\?P/.test(pattern)) return false; // backrefs / lookaround / named groups
  if (/(\([^)]*[+*][^)]*\))[+*]/.test(pattern)) return false; // nested quantifiers
  if (/\{\d+,\d*\}\s*[+*]|[+*]\s*[+*]/.test(pattern)) return false; // stacked quantifiers
  if (hasOverlappingQuantifiedAlternation(pattern)) return false; // (a|aa)+ class
  try { new RegExp(pattern); } catch { return false; }
  return true;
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
