#!/usr/bin/env node
// Hard Algorithmic / Competitive Programming Stress-Test & Differential Verifier (MIT).
// Designed for multi-trial randomized differential testing (candidate vs brute force)
// on hard problems (combinatorics, graphs, trees, number theory, DP, interactive-style
// checkers — beyond Codeforces 2291 difficulty).
// Features:
//  - Deterministic seeded PRNG (Mulberry32) with array/perm/tree/graph/BigInt helpers
//  - Built-in hard edge-case corpus builder
//  - JS / Python / C++ runner wrappers with compile caching, time limits, and output caps
//  - Whitespace-tolerant token comparator + custom checker support
//  - Automatic counterexample minimizer (custom or default line/token/int shrinker)

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function createRng(seed = 20261223) {
  let state = (Number(seed) >>> 0) || 0x9e3779b9;
  const nextUint32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const nextFloat = () => nextUint32() / 4294967296;
  const nextInt = (lo, hi) => {
    const a = Math.trunc(lo);
    const b = Math.trunc(hi);
    if (b < a) throw new Error(`invalid range [${a}, ${b}]`);
    const span = b - a + 1;
    if (span <= 0x100000000) {
      return a + Math.floor(nextFloat() * span);
    }
    return a + Number(nextBigInt(BigInt(a), BigInt(b)) - BigInt(a));
  };
  const nextBigInt = (lo, hi) => {
    const a = BigInt(lo);
    const b = BigInt(hi);
    if (b < a) throw new Error(`invalid BigInt range [${a}, ${b}]`);
    const span = b - a + 1n;
    const bits = span.toString(2).length;
    const words = Math.ceil(bits / 32);
    while (true) {
      let val = 0n;
      for (let i = 0; i < words; i += 1) {
        val = (val << 32n) | BigInt(nextUint32());
      }
      const mask = (1n << BigInt(bits)) - 1n;
      val &= mask;
      if (val < span) return a + val;
    }
  };
  const pick = (arr) => arr[nextInt(0, arr.length - 1)];
  const shuffle = (arr) => {
    const out = [...arr];
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = nextInt(0, i);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
  const nextPerm = (n, start = 1) => shuffle(Array.from({ length: n }, (_, i) => start + i));
  const nextArray = (n, lo, hi) => Array.from({ length: n }, () => nextInt(lo, hi));
  const nextString = (len, alphabet = 'abcdefghijklmnopqrstuvwxyz') =>
    Array.from({ length: len }, () => alphabet[nextInt(0, alphabet.length - 1)]).join('');
  const nextTree = (n, { oneIndexed = true } = {}) => {
    if (n <= 1) return [];
    const offset = oneIndexed ? 1 : 0;
    const labels = shuffle(Array.from({ length: n }, (_, i) => i + offset));
    const edges = [];
    for (let i = 1; i < n; i += 1) {
      const p = nextInt(0, i - 1);
      edges.push(nextInt(0, 1) === 0 ? [labels[p], labels[i]] : [labels[i], labels[p]]);
    }
    return shuffle(edges);
  };
  const nextGraph = (n, m, { directed = false, connected = false, oneIndexed = true } = {}) => {
    const offset = oneIndexed ? 1 : 0;
    const edges = [];
    const seen = new Set();
    const keyOf = (u, v) => (directed ? `${u}->${v}` : (u < v ? `${u}-${v}` : `${v}-${u}`));
    const addEdge = (u, v) => {
      if (u === v) return false;
      const k = keyOf(u, v);
      if (seen.has(k)) return false;
      seen.add(k);
      edges.push([u, v]);
      return true;
    };
    if (connected && n > 1) {
      for (const [u, v] of nextTree(n, { oneIndexed })) addEdge(u, v);
    }
    const maxEdges = directed ? n * (n - 1) : (n * (n - 1)) / 2;
    const target = Math.min(m, maxEdges);
    let guard = 0;
    while (edges.length < target && guard < Math.max(200, target * 20)) {
      guard += 1;
      addEdge(nextInt(offset, n - 1 + offset), nextInt(offset, n - 1 + offset));
    }
    return edges;
  };
  return {
    seed: state,
    nextUint32,
    nextFloat,
    nextInt,
    nextBigInt,
    pick,
    shuffle,
    nextPerm,
    nextArray,
    nextString,
    nextTree,
    nextGraph,
  };
}

export function generateEdgeCases({ minVal = -10, maxVal = 10, maxN = 8 } = {}) {
  const cases = [];
  cases.push({ kind: 'single_min', arr: [minVal] });
  cases.push({ kind: 'single_max', arr: [maxVal] });
  cases.push({ kind: 'pair_equal', arr: [minVal, minVal] });
  cases.push({ kind: 'pair_inc', arr: [minVal, maxVal] });
  cases.push({ kind: 'pair_dec', arr: [maxVal, minVal] });
  cases.push({ kind: 'all_zero', arr: Array(maxN).fill(0) });
  cases.push({ kind: 'all_max', arr: Array(maxN).fill(maxVal) });
  cases.push({ kind: 'all_min', arr: Array(maxN).fill(minVal) });
  cases.push({ kind: 'strict_inc', arr: Array.from({ length: maxN }, (_, i) => minVal + i) });
  cases.push({ kind: 'strict_dec', arr: Array.from({ length: maxN }, (_, i) => maxVal - i) });
  cases.push({ kind: 'alternating_extremes', arr: Array.from({ length: maxN }, (_, i) => (i % 2 === 0 ? minVal : maxVal)) });
  return cases;
}

export function tokenizeOutput(text) {
  return String(text ?? '').trim().split(/\s+/).filter(Boolean);
}

export function defaultCompare(actual, expected) {
  const a = tokenizeOutput(actual);
  const b = tokenizeOutput(expected);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function makeFloatCompare(eps = 1e-6) {
  return (actual, expected) => {
    const a = tokenizeOutput(actual);
    const b = tokenizeOutput(expected);
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      const na = Number(a[i]);
      const nb = Number(b[i]);
      if (Number.isFinite(na) && Number.isFinite(nb)) {
        const tol = eps * Math.max(1, Math.abs(nb));
        if (Math.abs(na - nb) > tol) return false;
      } else if (a[i] !== b[i]) {
        return false;
      }
    }
    return true;
  };
}

export function defaultShrinkInput(input) {
  const text = String(input ?? '');
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const candidates = [];

  if (lines.length > 2) {
    candidates.push(lines.slice(0, -1).join('\n'));
    const mid = Math.floor(lines.length / 2);
    if (mid > 0) candidates.push(lines.slice(0, mid).join('\n'));
  }

  for (let li = 0; li < lines.length; li += 1) {
    const tokens = lines[li].trim().split(/\s+/).filter(Boolean);
    if (tokens.length > 1) {
      const dropLast = [...lines];
      dropLast[li] = tokens.slice(0, -1).join(' ');
      candidates.push(dropLast.join('\n'));
      const half = Math.max(1, Math.floor(tokens.length / 2));
      if (half < tokens.length - 1) {
        const halved = [...lines];
        halved[li] = tokens.slice(0, half).join(' ');
        candidates.push(halved.join('\n'));
      }
    }
    for (let ti = 0; ti < tokens.length; ti += 1) {
      if (/^-?\d+$/.test(tokens[ti])) {
        const n = BigInt(tokens[ti]);
        if (n !== 0n && n !== 1n && n !== -1n) {
          const reduced = [...lines];
          const next = [...tokens];
          next[ti] = (n / 2n).toString();
          reduced[li] = next.join(' ');
          candidates.push(reduced.join('\n'));
        }
      }
    }
  }
  return [...new Set(candidates)].filter((c) => c !== text && c.trim().length > 0);
}

export function minimizeCounterexample({
  failingInput,
  shrinkFn = defaultShrinkInput,
  validateFn = null,
  runAndCheck,
  maxSteps = 40,
}) {
  let best = failingInput;
  let steps = 0;
  while (steps < maxSteps) {
    const candidates = shrinkFn(best);
    let improved = false;
    for (const cand of candidates) {
      if (typeof validateFn === 'function' && !validateFn(cand)) continue;
      steps += 1;
      const res = runAndCheck(cand);
      if (!res.ok) {
        best = cand;
        improved = true;
        break;
      }
      if (steps >= maxSteps) break;
    }
    if (!improved) break;
  }
  return { minimizedInput: best, shrinkSteps: steps };
}

function runSubprocessRunner(cmd, args, input, { timeLimitMs = 2000, maxOutputBytes = 1024 * 1024 } = {}) {
  const start = performance.now();
  const res = spawnSync(cmd, args, {
    input: String(input ?? ''),
    encoding: 'utf8',
    timeout: timeLimitMs,
    maxBuffer: maxOutputBytes,
    windowsHide: true,
    shell: false,
  });
  const elapsedMs = performance.now() - start;
  if (res.error) {
    if (res.error.code === 'ETIMEDOUT') {
      return { ok: false, verdict: 'TLE', output: '', error: `time limit exceeded (${timeLimitMs}ms)`, elapsedMs };
    }
    return { ok: false, verdict: 'RE', output: '', error: res.error.message, elapsedMs };
  }
  if (res.status !== 0) {
    return { ok: false, verdict: 'RE', output: res.stdout ?? '', error: (res.stderr ?? '').slice(0, 1024), elapsedMs };
  }
  return { ok: true, verdict: 'OK', output: res.stdout ?? '', error: null, elapsedMs };
}

export function createRunner({ lang, target, timeLimitMs = 2000, maxOutputBytes = 1024 * 1024, compiler = 'auto' } = {}) {
  if (typeof target === 'function') {
    return {
      lang: 'js-fn',
      run(input) {
        const start = performance.now();
        try {
          const out = target(input);
          const elapsedMs = performance.now() - start;
          if (elapsedMs > timeLimitMs) {
            return { ok: false, verdict: 'TLE', output: String(out ?? ''), error: `exceeded ${timeLimitMs}ms`, elapsedMs };
          }
          return { ok: true, verdict: 'OK', output: String(out ?? ''), error: null, elapsedMs };
        } catch (err) {
          return { ok: false, verdict: 'RE', output: '', error: err?.message ?? String(err), elapsedMs: performance.now() - start };
        }
      },
      dispose() {},
    };
  }
  const normalizedLang = String(lang ?? '').trim().toLowerCase();
  if (normalizedLang === 'js' || normalizedLang === 'node' || normalizedLang === 'mjs') {
    return {
      lang: 'js',
      run: (input) => runSubprocessRunner(process.execPath, [target], input, { timeLimitMs, maxOutputBytes }),
      dispose() {},
    };
  }
  if (normalizedLang === 'python' || normalizedLang === 'py') {
    const pyBin = process.platform === 'win32' ? 'python' : 'python3';
    return {
      lang: 'python',
      run: (input) => runSubprocessRunner(pyBin, [target], input, { timeLimitMs, maxOutputBytes }),
      dispose() {},
    };
  }
  if (normalizedLang === 'cpp' || normalizedLang === 'c++') {
    const dir = mkdtempSync(path.join(tmpdir(), 'cp-stress-'));
    const exe = path.join(dir, process.platform === 'win32' ? 'sol.exe' : 'sol');
    const compilers = compiler === 'auto' ? ['g++', 'clang++'] : [compiler];
    const standards = ['-std=c++20', '-std=c++17'];
    let compiled = false;
    let lastErr = '';
    for (const cc of compilers) {
      for (const stdFlag of standards) {
        const compile = spawnSync(cc, ['-O2', stdFlag, target, '-o', exe], {
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
          shell: false,
        });
        if (compile.status === 0) {
          compiled = true;
          break;
        }
        lastErr = `${cc} (${stdFlag}): ${(compile.stderr || compile.error?.message || '').slice(0, 1024)}`;
      }
      if (compiled) break;
    }
    if (!compiled) {
      rmSync(dir, { recursive: true, force: true });
      throw new Error(`C++ compile failed for ${target}: ${lastErr}`);
    }
    return {
      lang: 'cpp',
      run: (input) => runSubprocessRunner(exe, [], input, { timeLimitMs, maxOutputBytes }),
      dispose() {
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }
  throw new Error(`unsupported runner lang '${lang}' (expected: js, python, cpp, or function)`);
}

export function runStressTest({
  trials = 200,
  seed = 20261223,
  generator,
  edgeCases = [],
  solve,
  brute,
  compare = defaultCompare,
  timeLimitMs = 2000,
  minimize = true,
  shrinkFn = defaultShrinkInput,
  validateFn = null,
  maxShrinkSteps = 40,
} = {}) {
  if (typeof generator !== 'function') throw new Error('generator function is required');
  const solveRunner = typeof solve?.run === 'function' ? solve : createRunner({ target: solve, timeLimitMs });
  const bruteRunner = typeof brute?.run === 'function' ? brute : createRunner({ target: brute, timeLimitMs });
  const rng = createRng(seed);

  const startedAt = performance.now();
  let maxTrialMs = 0;
  let totalTrialMs = 0;
  let executed = 0;

  const evalCase = (input) => {
    const s = solveRunner.run(input);
    if (!s.ok) return { ok: false, verdict: s.verdict, actual: s.output, expected: '', error: s.error, ms: s.elapsedMs };
    const b = bruteRunner.run(input);
    if (!b.ok) return { ok: false, verdict: `BRUTE_${b.verdict}`, actual: s.output, expected: b.output, error: b.error, ms: s.elapsedMs + b.elapsedMs };
    const match = Boolean(compare(s.output, b.output, input));
    return {
      ok: match,
      verdict: match ? 'AC' : 'WA',
      actual: s.output,
      expected: b.output,
      error: match ? null : 'output mismatch vs brute-force oracle',
      ms: s.elapsedMs,
    };
  };

  const allCases = [];
  for (let i = 0; i < edgeCases.length; i += 1) {
    allCases.push({ kind: 'edge', index: i, make: () => edgeCases[i] });
  }
  for (let i = 0; i < trials; i += 1) {
    allCases.push({ kind: 'random', index: i, make: () => generator(rng, i) });
  }

  for (const tc of allCases) {
    const input = tc.make();
    const res = evalCase(input);
    executed += 1;
    maxTrialMs = Math.max(maxTrialMs, res.ms);
    totalTrialMs += res.ms;
    if (!res.ok) {
      let minimizedInput = input;
      let shrinkSteps = 0;
      if (minimize && res.verdict === 'WA') {
        const shrunk = minimizeCounterexample({
          failingInput: input,
          shrinkFn,
          validateFn,
          runAndCheck: evalCase,
          maxSteps: maxShrinkSteps,
        });
        minimizedInput = shrunk.minimizedInput;
        shrinkSteps = shrunk.shrinkSteps;
      }
      return {
        ok: false,
        verdict: res.verdict,
        seed,
        source: tc.kind,
        trial: tc.index,
        trialsExecuted: executed,
        totalPlanned: allCases.length,
        input,
        minimizedInput,
        shrinkSteps,
        expected: res.expected,
        actual: res.actual,
        error: res.error,
        elapsedMs: performance.now() - startedAt,
        maxTrialMs,
      };
    }
  }

  return {
    ok: true,
    verdict: 'AC',
    seed,
    edgeCasesRun: edgeCases.length,
    randomTrialsRun: trials,
    totalTrials: executed,
    elapsedMs: performance.now() - startedAt,
    maxTrialMs,
    avgTrialMs: executed > 0 ? totalTrialMs / executed : 0,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--self-test') || args.length === 0) {
    // Demonstrate both AC (correct fast prefix-sum solver) and WA+minimizer (buggy solver).
    const brute = (raw) => {
      const lines = raw.trim().split('\n');
      const arr = lines[0].split(/\s+/).map(Number);
      let best = -Infinity;
      for (let i = 0; i < arr.length; i += 1) {
        let sum = 0;
        for (let j = i; j < arr.length; j += 1) {
          sum += arr[j];
          if (sum > best) best = sum;
        }
      }
      return String(best);
    };
    const kadane = (raw) => {
      const arr = raw.trim().split(/\s+/).map(Number);
      let cur = arr[0];
      let best = arr[0];
      for (let i = 1; i < arr.length; i += 1) {
        cur = Math.max(arr[i], cur + arr[i]);
        if (cur > best) best = cur;
      }
      return String(best);
    };
    const okRes = runStressTest({
      trials: 100,
      seed: 42,
      edgeCases: generateEdgeCases({ minVal: -100, maxVal: 100, maxN: 10 }).map((c) => c.arr.join(' ')),
      generator: (rng) => rng.nextArray(rng.nextInt(1, 20), -100, 100).join(' '),
      solve: kadane,
      brute,
    });
    console.log(JSON.stringify({ selfTest: 'cp-stress-harness', ...okRes }, null, 2));
    process.exit(okRes.ok ? 0 : 1);
  }
  console.error('Usage: node scripts/cp-stress-harness.mjs --self-test');
  process.exit(1);
}
