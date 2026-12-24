// Clean-room DWSIM adapter interface (MIT).
// Contains zero GPL/AGPL code and never bundles DWSIM binaries or
// Patreon-gated DWSIM 10 MCP code. Detection is strictly read-only;
// execution against an optional standalone `dwsim-mcp` stdio binary
// requires explicit opt-in (`optIn: true`).

import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

export const DWSIM_CLOSURE_TOLERANCE = 1e-6;
export const DEFAULT_DWSIM_EXTENSIONS = Object.freeze(['.dwxmz', '.dwxml', '.dwsim', '.xml']);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SECRET_ENV_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|WEBHOOK)/i;

export function assertFiniteNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
  return value;
}

function kahanSum(values) {
  let sum = 0;
  let c = 0;
  for (const v of values) {
    const y = v - c;
    const t = sum + y;
    c = (t - sum) - y;
    sum = t;
  }
  return sum;
}

function hasPathTraversal(raw) {
  const normalized = raw.replaceAll('\\', '/');
  return normalized.split('/').some((seg) => seg === '..');
}

function resolveRealOrAncestor(targetPath, p, realpathFn) {
  let cur = targetPath;
  const suffix = [];
  while (true) {
    try {
      const real = realpathFn(cur);
      return suffix.length ? p.join(real, ...suffix.reverse()) : real;
    } catch {
      const parent = p.dirname(cur);
      if (parent === cur) return targetPath;
      suffix.push(p.basename(cur));
      cur = parent;
    }
  }
}

export function isPathWithinAllowedRoots(resolvedTarget, allowedRoots, {
  platform = process.platform,
  realpathFn = realpathSync,
} = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const useReal = typeof realpathFn === 'function' && platform === process.platform;
  const targetReal = useReal ? resolveRealOrAncestor(resolvedTarget, p, realpathFn) : resolvedTarget;
  return allowedRoots.some((root) => {
    const resolvedRoot = p.resolve(String(root));
    const rootReal = useReal ? resolveRealOrAncestor(resolvedRoot, p, realpathFn) : resolvedRoot;
    if (platform === 'win32') {
      const lowerRoot = rootReal.toLowerCase();
      const lowerResolved = targetReal.toLowerCase();
      return lowerResolved === lowerRoot || (
        lowerResolved.startsWith(lowerRoot.endsWith('\\') ? lowerRoot : `${lowerRoot}\\`)
      );
    }
    const rel = p.relative(rootReal, targetReal);
    return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
  });
}

export function validateFlowsheetPath(filePath, {
  allowedExtensions = DEFAULT_DWSIM_EXTENSIONS,
  allowedRoots = [],
  platform = process.platform,
  realpathFn = realpathSync,
} = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('flowsheet path must be a non-empty string');
  }
  if (CONTROL_CHAR_RE.test(filePath)) {
    throw new Error('flowsheet path must not contain control characters');
  }
  const raw = filePath.trim();
  if (/^\\\\[?.]\\/.test(raw) || /^\/\/[?.]\//.test(raw)) {
    throw new Error(`device/extended path rejected: ${raw}`);
  }
  if (hasPathTraversal(raw)) {
    throw new Error(`path traversal rejected: ${raw}`);
  }
  const p = platform === 'win32' ? path.win32 : path.posix;
  const ext = p.extname(raw).toLowerCase();
  const allowedExtSet = new Set(allowedExtensions.map((e) => e.toLowerCase()));
  if (!ext || !allowedExtSet.has(ext)) {
    throw new Error(`unsupported flowsheet extension '${ext || '(none)'}' (allowed: ${[...allowedExtSet].join(', ')})`);
  }
  const resolved = p.resolve(raw);
  if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
    if (!isPathWithinAllowedRoots(resolved, allowedRoots, { platform, realpathFn })) {
      throw new Error(`flowsheet path escapes allowedRoots: ${resolved}`);
    }
  }
  return resolved;
}

export function defaultDwsimCandidateDirs({ env = process.env, platform = process.platform } = {}) {
  if (platform === 'win32') {
    const dirs = [
      env?.DWSIM_HOME,
      'E:\\DWSIM',
      'C:\\DWSIM',
      'D:\\DWSIM',
      env?.ProgramFiles ? path.win32.join(env.ProgramFiles, 'DWSIM') : null,
      env?.['ProgramFiles(x86)'] ? path.win32.join(env['ProgramFiles(x86)'], 'DWSIM') : null,
      env?.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, 'DWSIM') : null,
      env?.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, 'Programs', 'DWSIM') : null,
    ].filter(Boolean);
    return [...new Set(dirs)];
  }
  return [...new Set([
    env?.DWSIM_HOME,
    '/opt/dwsim',
    '/usr/local/lib/dwsim',
    '/usr/lib/dwsim',
  ].filter(Boolean))];
}

function defaultWhich(binName, { platform = process.platform } = {}) {
  const cmd = platform === 'win32' ? 'where.exe' : 'which';
  try {
    const res = spawnSync(cmd, [binName], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      shell: false,
    });
    if (res.status === 0 && res.stdout) {
      const first = res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      return first || null;
    }
  } catch {
    return null;
  }
  return null;
}

export function detectDwsim({
  env = process.env,
  platform = process.platform,
  candidateDirs,
  existsFn = existsSync,
  readdirFn = readdirSync,
  whichFn = defaultWhich,
} = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const dirs = candidateDirs ?? defaultDwsimCandidateDirs({ env, platform });
  const installDirs = [];
  const executables = [];

  for (const dir of dirs) {
    try {
      if (!existsFn(dir)) continue;
      installDirs.push(dir);
      const entries = readdirFn(dir);
      for (const name of entries) {
        if (/^(?:DWSIM(?:\.UI\.Desktop)?\.exe|dwsim(?:-cli)?)$/i.test(name)) {
          executables.push(p.join(dir, name));
        }
      }
    } catch {
      // Ignore unreadable candidate dirs during read-only probe.
    }
  }

  let mcpBinary = null;
  const envBin = String(env?.DWSIM_MCP_BIN ?? '').trim();
  if (envBin && !CONTROL_CHAR_RE.test(envBin) && existsFn(envBin)) {
    mcpBinary = envBin;
  } else if (typeof whichFn === 'function') {
    mcpBinary = whichFn('dwsim-mcp', { platform }) || null;
  }

  const installed = executables.length > 0 || Boolean(mcpBinary);
  return {
    simulator: 'dwsim',
    installed,
    readOnlyProbe: true,
    installDirs,
    executables,
    mcpBinary,
    patreonMcpExcluded: true,
  };
}

function validateMassFractions(fractions, label, tolerance) {
  if (!fractions || typeof fractions !== 'object' || Array.isArray(fractions)) {
    throw new Error(`${label} must be a non-empty species-to-fraction object`);
  }
  const entries = Object.entries(fractions);
  if (entries.length === 0) throw new Error(`${label} must not be empty`);
  const parsed = {};
  const vals = [];
  for (const [rawKey, rawVal] of entries) {
    if (typeof rawKey !== 'string' || !rawKey.trim() || CONTROL_CHAR_RE.test(rawKey)) {
      throw new Error(`${label} contains invalid species key`);
    }
    const key = rawKey.trim();
    if (Object.hasOwn(parsed, key)) {
      throw new Error(`${label} contains duplicate species '${key}'`);
    }
    const val = assertFiniteNumber(rawVal, `${label}.${key}`);
    if (val < 0 || val > 1 + tolerance) {
      throw new Error(`${label}.${key} must be in [0, 1]`);
    }
    parsed[key] = val;
    vals.push(val);
  }
  const total = kahanSum(vals);
  if (Math.abs(total - 1) > tolerance) {
    throw new Error(`${label} must sum to 1.0 within ${tolerance.toExponential(1)} (got ${total})`);
  }
  return parsed;
}

export function verifyDwsimFlowsheetBalance(flowsheet, { tolerance = DWSIM_CLOSURE_TOLERANCE } = {}) {
  const tol = assertFiniteNumber(tolerance, 'tolerance');
  if (tol <= 0 || tol >= 1) throw new Error('tolerance must be in (0, 1)');
  if (!flowsheet || typeof flowsheet !== 'object') {
    throw new Error('flowsheet must be an object');
  }
  const inlets = flowsheet.streams?.inlets;
  const outlets = flowsheet.streams?.outlets;
  if (!Array.isArray(inlets) || inlets.length === 0 || !Array.isArray(outlets) || outlets.length === 0) {
    throw new Error('flowsheet.streams.inlets and outlets must be non-empty arrays');
  }
  if (inlets.length > 128 || outlets.length > 128) {
    throw new Error('at most 128 streams per side');
  }

  const heatDutyW = flowsheet.heatDutyW === undefined ? 0 : assertFiniteNumber(flowsheet.heatDutyW, 'heatDutyW');
  const workPowerW = flowsheet.workPowerW === undefined ? 0 : assertFiniteNumber(flowsheet.workPowerW, 'workPowerW');

  let anySpecies = false;
  const parseSide = (list, side) => list.map((s, idx) => {
    if (!s || typeof s !== 'object') throw new Error(`${side}[${idx}] must be an object`);
    const m = assertFiniteNumber(s.massFlowKgS, `${side}[${idx}].massFlowKgS`);
    const h = assertFiniteNumber(s.enthalpyJKg, `${side}[${idx}].enthalpyJKg`);
    if (m < 0) throw new Error(`${side}[${idx}].massFlowKgS must be non-negative`);
    let mf = null;
    if (s.massFractions !== undefined && s.massFractions !== null) {
      mf = validateMassFractions(s.massFractions, `${side}[${idx}].massFractions`, tol);
      anySpecies = true;
    }
    return { name: String(s.name ?? `${side}-${idx}`), m, h, mf };
  });

  const parsedIn = parseSide(inlets, 'inlets');
  const parsedOut = parseSide(outlets, 'outlets');

  const mIn = kahanSum(parsedIn.map((s) => s.m));
  const mOut = kahanSum(parsedOut.map((s) => s.m));
  if (mIn <= 0 || mOut <= 0) {
    throw new Error('total inlet and outlet mass flow must be strictly positive');
  }
  const massResidualKgS = Math.abs(mIn - mOut);
  const massRelativeError = massResidualKgS / Math.max(Math.abs(mIn), Math.abs(mOut), 1e-12);

  const errors = [];
  if (massRelativeError >= tol) {
    errors.push(`mass_closure_failed:${massRelativeError.toExponential(3)}`);
  }

  let speciesMaxRelativeError = 0;
  if (anySpecies) {
    const speciesSet = new Set();
    for (const s of [...parsedIn, ...parsedOut]) {
      if (s.m > 0 && !s.mf) {
        errors.push(`missing_mass_fractions:${s.name}`);
      }
      if (s.mf) for (const k of Object.keys(s.mf)) speciesSet.add(k);
    }
    for (const sp of [...speciesSet].sort()) {
      const spIn = kahanSum(parsedIn.map((s) => s.m * (s.mf?.[sp] ?? 0)));
      const spOut = kahanSum(parsedOut.map((s) => s.m * (s.mf?.[sp] ?? 0)));
      const rel = Math.abs(spIn - spOut) / Math.max(Math.abs(spIn), Math.abs(spOut), 1e-12);
      if (rel > speciesMaxRelativeError) speciesMaxRelativeError = rel;
      if (rel >= tol) errors.push(`species_closure_failed:${sp}:${rel.toExponential(3)}`);
    }
  }

  // Datum-invariant First-Law check around local outlet reference.
  const hRef = parsedOut.find((s) => s.m > 0).h;
  const datum = hRef + kahanSum(parsedOut.map((s) => s.m * (s.h - hRef))) / mOut;
  const inShifted = parsedIn.map((s) => s.m * (s.h - datum));
  const outShifted = parsedOut.map((s) => s.m * (s.h - datum));
  const hInS = kahanSum(inShifted);
  const hOutS = kahanSum(outShifted);
  const energyResidualW = Math.abs(kahanSum([hInS, heatDutyW, -workPowerW, -hOutS]));
  const dutyScaleW = kahanSum([
    Math.abs(heatDutyW),
    Math.abs(workPowerW),
    ...inShifted.map(Math.abs),
    ...outShifted.map(Math.abs),
  ]);
  if (!Number.isFinite(energyResidualW) || !Number.isFinite(dutyScaleW)) {
    throw new Error('energy balance computation overflowed finite range');
  }
  const energyRelativeError = energyResidualW / Math.max(dutyScaleW, 1e-12);
  if (energyRelativeError >= tol) {
    errors.push(`energy_closure_failed:${energyRelativeError.toExponential(3)}`);
  }

  const closed = errors.length === 0;
  return {
    ok: closed,
    closed,
    simulator: 'dwsim',
    flowsheetName: typeof flowsheet.name === 'string' ? flowsheet.name : 'unnamed',
    units: { massFlow: 'kg/s', enthalpy: 'J/kg', energyRate: 'W' },
    massInKgS: mIn,
    massOutKgS: mOut,
    massResidualKgS,
    massRelativeError,
    energyResidualW,
    energyDutyScaleW: dutyScaleW,
    energyRelativeError,
    enthalpyDatumJKg: datum,
    speciesMaxRelativeError,
    tolerance: tol,
    unitOpCount: Array.isArray(flowsheet.unitOps) ? flowsheet.unitOps.length : 0,
    streamCount: parsedIn.length + parsedOut.length,
    errors,
  };
}

export function sanitizeChildEnv(env = process.env) {
  const clean = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    if (v === undefined) continue;
    if (SECRET_ENV_RE.test(k)) continue;
    clean[k] = String(v);
  }
  return clean;
}

export function createDwsimMcpInvoker({
  binaryPath,
  allowedRoots = [],
  timeoutMs = 15_000,
  spawnFn = spawn,
  env = process.env,
} = {}) {
  return {
    async callJsonRpc(request, { flowsheetPath = null, optIn = false } = {}) {
      if (optIn !== true) {
        throw new Error('DWSIM subprocess execution is opt-in only (pass optIn: true)');
      }
      if (typeof binaryPath !== 'string' || !binaryPath.trim() || CONTROL_CHAR_RE.test(binaryPath)) {
        throw new Error('binaryPath must be a clean non-empty string');
      }
      const args = ['--stdio'];
      if (flowsheetPath !== null && flowsheetPath !== undefined) {
        const safePath = validateFlowsheetPath(flowsheetPath, { allowedRoots });
        args.push('--flowsheet', safePath);
      }
      return await new Promise((resolve, reject) => {
        const child = spawnFn(binaryPath, args, {
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: sanitizeChildEnv(env),
          windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        let settled = false;
        const done = (err, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err);
          else resolve(val);
        };
        const timer = setTimeout(() => {
          try { child.kill(); } catch { /* ignore */ }
          done(new Error(`dwsim-mcp timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
          if (stdout.length > 4 * 1024 * 1024) {
            try { child.kill(); } catch { /* ignore */ }
            done(new Error('dwsim-mcp stdout exceeded 4 MiB limit'));
          }
        });
        child.stderr.on('data', (chunk) => {
          stderr = (stderr + chunk.toString('utf8')).slice(-4096);
        });
        child.stdin?.on?.('error', () => {}); // N151: prevent EPIPE/EOF crash
        child.on('error', (err) => done(err));
        child.on('close', (code) => {
          if (code !== 0) {
            done(new Error(`dwsim-mcp exited with code ${code}: ${stderr.trim()}`));
            return;
          }
          try {
            const line = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1);
            done(null, JSON.parse(line ?? '{}'));
          } catch (err) {
            done(new Error(`invalid JSON from dwsim-mcp: ${err.message}`));
          }
        });
        child.stdin.write(`${JSON.stringify(request)}\n`);
        child.stdin.end();
      });
    },
  };
}
