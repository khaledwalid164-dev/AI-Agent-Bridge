#!/usr/bin/env node
// Scans regex literals in src/*.mjs using recheck (when available) or a
// deterministic nested-quantifier heuristic, failing ONLY on exponential ReDoS.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveWorkspaceRoot } from '../local/lib/job-sandbox.mjs';

const REPO_ROOT = resolve(join(fileURLToPath(new URL('.', import.meta.url)), '..'));
const SRC_DIR = join(REPO_ROOT, 'src');

function collectToolDirs() {
  const dirs = [];
  if (process.env.SURGICAL_AUDIT_TOOLS_DIR) {
    dirs.push(resolve(process.env.SURGICAL_AUDIT_TOOLS_DIR));
  }
  dirs.push(resolve(REPO_ROOT, 'node_modules'));
  try {
    const wsRoot = resolveWorkspaceRoot();
    if (wsRoot) {
      dirs.push(resolve(wsRoot, 'surgical-audit', 'tools', 'node_modules'));
    }
  } catch { /* portable CI fallback when workspace root is unavailable */ }
  return [...new Set(dirs.filter((dir) => existsSync(dir)))];
}

const TOOL_DIRS = collectToolDirs();

async function loadOptional(specifiers) {
  for (const spec of specifiers) {
    try {
      const mod = await import(spec);
      return mod.default ?? mod;
    } catch { /* try next */ }
  }
  return null;
}

function buildToolSpecifiers(pkgName, relParts) {
  const specs = [];
  for (const dir of TOOL_DIRS) {
    const candidate = resolve(dir, ...relParts);
    if (existsSync(candidate)) {
      specs.push(pathToFileURL(resolve(dir, ...relParts)).href);
    }
  }
  specs.push(pkgName);
  return [...new Set(specs)];
}

const acorn = await loadOptional(buildToolSpecifiers('acorn', ['acorn', 'dist', 'acorn.mjs']));

const recheck = await loadOptional(buildToolSpecifiers('recheck', ['recheck', 'index.mjs']));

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

function scanRegexLiteralAt(line, startSlash) {
  let i = startSlash + 1;
  let inClass = false;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\') {
      if (i + 1 >= line.length) return null;
      i += 2;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      i += 1;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      i += 1;
      continue;
    }
    if (ch === '/') {
      const pattern = line.slice(startSlash + 1, i);
      if (!pattern) return null;
      let j = i + 1;
      while (j < line.length && /[dgimsuvy]/.test(line[j])) j += 1;
      return { pattern, flags: line.slice(i + 1, j), end: j };
    }
    i += 1;
  }
  return null;
}

function extractRegexLiteralsFallback(code) {
  const literals = [];
  const lines = code.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (let pos = 0; pos < line.length; pos += 1) {
      if (line[pos] !== '/') continue;
      let prev = pos - 1;
      while (prev >= 0 && (line[prev] === ' ' || line[prev] === '\t')) prev -= 1;
      if (prev >= 0 && !'=(:,?[!&|;{}'.includes(line[prev]) && line.slice(Math.max(0, prev - 5), prev + 1) !== 'return') {
        continue;
      }
      const parsed = scanRegexLiteralAt(line, pos);
      if (!parsed) continue;
      try {
        new RegExp(parsed.pattern, parsed.flags);
        literals.push({ pattern: parsed.pattern, flags: parsed.flags, line: i + 1 });
        pos = parsed.end - 1;
      } catch { /* not a regex literal */ }
    }
  }
  return literals;
}

function heuristicHasExponentialNestedQuantifier(pattern) {
  // Preserve escaped literal delimiters ('L') and pure separator classes ('D')
  // separately from character classes ('C') so delimiter-separated repeats like
  // (?:\s*,\s*\d+)* or (?:[A-Za-z0-9]+[_-])* are not false-flagged while genuine
  // unseparated nested quantifiers like (a+)+, ([a-z]+)*, (\w+\s?)+, (.*)+ are caught.
  const stripped = pattern
    .replace(/\\[dDwWsS]/g, 'C')
    .replace(/\\./g, 'L')
    .replace(/\[[_\-:.,/\\ ]+\]/g, 'D')
    .replace(/\[[^\]]*\]/g, 'C')
    .replace(/\./g, 'C');
  return /\((?:\?:)?(?:[C][+*?]?)*[C][+*]\??(?:[C][+*?]?)*\)[+*]/.test(stripped)
    || /\((?:\?:)?([A-Za-z0-9])[+*]\)[+*]/.test(stripped);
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
