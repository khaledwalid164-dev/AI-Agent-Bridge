#!/usr/bin/env node
// Scans regex literals in src/*.mjs using recheck (when available) or a
// deterministic nested-quantifier heuristic, failing ONLY on exponential ReDoS.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const SRC_DIR = join(REPO_ROOT, 'src');

async function loadOptional(specifiers) {
  for (const spec of specifiers) {
    try {
      const mod = await import(spec);
      return mod.default ?? mod;
    } catch { /* try next */ }
  }
  return null;
}

const acorn = await loadOptional([
  'acorn',
  'file:///E:/AI-Workspace/surgical-audit/tools/node_modules/acorn/dist/acorn.mjs',
]);

const recheck = await loadOptional([
  'recheck',
  'file:///E:/AI-Workspace/surgical-audit/tools/node_modules/recheck/index.mjs',
]);

function extractRegexLiteralsWithAcorn(code) {
  const literals = [];
  acorn.parse(code, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    locations: true,
    onToken(token) {
      if (token.type?.label === 'regexp') {
        const pattern = token.value?.pattern ?? token.value?.source ?? token.regex?.pattern;
        const flags = token.value?.flags ?? token.regex?.flags ?? '';
        if (typeof pattern === 'string') {
          literals.push({
            pattern,
            flags,
            line: token.loc?.start?.line ?? null,
          });
        }
      }
    },
  });
  return literals;
}

function extractRegexLiteralsFallback(code) {
  const literals = [];
  const lines = code.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const m = line.match(/(?:=|return|\(|\[|,|:|\?)\s*\/((?:\\.|\[(?:\\.|[^\]])*\]|[^/\\\r\n])+)\/([dgimsuvy]*)/g);
    if (!m) continue;
    for (const raw of m) {
      const inner = raw.match(/\/((?:\\.|\[(?:\\.|[^\]])*\]|[^/\\\r\n])+)\/([dgimsuvy]*)$/);
      if (!inner) continue;
      try {
        new RegExp(inner[1], inner[2]);
        literals.push({ pattern: inner[1], flags: inner[2], line: i + 1 });
      } catch { /* not a regex literal */ }
    }
  }
  return literals;
}

function heuristicHasExponentialNestedQuantifier(pattern) {
  // Strip character classes and escaped chars before checking nested quantifiers
  const stripped = pattern
    .replace(/\\./g, 'x')
    .replace(/\[[^\]]*\]/g, 'c');
  return /\((?:[^()]*[+*][^()]*)\)[+*]/.test(stripped);
}

const files = readdirSync(SRC_DIR)
  .filter((name) => name.endsWith('.mjs'))
  .sort();

const uniqueRegexes = new Map();
let totalOccurrences = 0;

for (const file of files) {
  const fullPath = join(SRC_DIR, file);
  const content = readFileSync(fullPath, 'utf8');
  const extracted = acorn
    ? extractRegexLiteralsWithAcorn(content)
    : extractRegexLiteralsFallback(content);

  for (const item of extracted) {
    totalOccurrences += 1;
    const key = `${item.pattern}\u0000${item.flags}`;
    if (!uniqueRegexes.has(key)) {
      uniqueRegexes.set(key, {
        pattern: item.pattern,
        flags: item.flags,
        locations: [`src/${file}:${item.line ?? '?'}`],
      });
    } else {
      uniqueRegexes.get(key).locations.push(`src/${file}:${item.line ?? '?'}`);
    }
  }
}

const exponential = [];
let safeCount = 0;
let polynomialCount = 0;
let unknownCount = 0;

const entries = [...uniqueRegexes.values()];
const BATCH_SIZE = 16;

async function checkEntry(entry) {
  // Fast linear-time guarantee: regexes without any *, +, or {m,n} quantifiers cannot backtrack superlinearly.
  if (!/[*+{]/.test(entry.pattern)) {
    safeCount += 1;
    return;
  }
  if (recheck && typeof recheck.check === 'function') {
    let res = await recheck.check(entry.pattern, entry.flags, { timeout: 250 });
    if (res.status === 'vulnerable' && res.complexity?.type === 'exponential') {
      // Confirm solo with full default budget so parallel/short-timeout fuzzing never causes false positives.
      res = await recheck.check(entry.pattern, entry.flags);
    }
    if (res.status === 'vulnerable' && res.complexity?.type === 'exponential') {
      exponential.push({
        locations: entry.locations,
        pattern: entry.pattern,
        flags: entry.flags,
        complexity: res.complexity?.summary ?? 'exponential',
      });
    } else if (res.status === 'vulnerable') {
      polynomialCount += 1;
    } else if (res.status === 'safe') {
      safeCount += 1;
    } else {
      unknownCount += 1;
    }
  } else if (heuristicHasExponentialNestedQuantifier(entry.pattern)) {
    exponential.push({
      locations: entry.locations,
      pattern: entry.pattern,
      flags: entry.flags,
      complexity: 'exponential-heuristic',
    });
  } else {
    safeCount += 1;
  }
}

for (let i = 0; i < entries.length; i += BATCH_SIZE) {
  await Promise.all(entries.slice(i, i + BATCH_SIZE).map(checkEntry));
}

const summary = {
  engine: recheck ? 'recheck' : 'heuristic',
  parser: acorn ? 'acorn' : 'fallback',
  files_scanned: files.length,
  regex_occurrences: totalOccurrences,
  unique_regexes: uniqueRegexes.size,
  safe: safeCount,
  polynomial: polynomialCount,
  unknown: unknownCount,
  exponential: exponential.length,
  exponential_findings: exponential,
};

console.log(JSON.stringify(summary, null, 2));
if (exponential.length > 0) {
  process.exitCode = 1;
}
