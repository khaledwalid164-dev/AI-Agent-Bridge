// Clean-room Aspen HYSYS / Aspen Plus adapter interface (MIT).
// Read-only Windows detection by default (checks install dirs and COM ProgIDs
// without launching COM or modifying any simulation case). Execution is opt-in.
// Includes deterministic unit conversion & consistency checking for common
// HYSYS/Aspen units (`kJ/mol`, `MPa`, `kg/h`, `K` vs `°C`, etc.).

import { existsSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { assertFiniteNumber, verifyDwsimFlowsheetBalance } from './dwsim-adapter.mjs';

export const HYSYS_CLOSURE_TOLERANCE = 1e-6;
export const DEFAULT_HYSYS_EXTENSIONS = Object.freeze(['.hsc', '.hsz', '.bkp', '.apw', '.apwz']);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

// Dimension -> canonical SI unit + affine/linear conversion.
const UNIT_TABLE = Object.freeze({
  // Temperature -> K
  K: { dim: 'temperature', toSI: (v) => v, fromSI: (v) => v },
  C: { dim: 'temperature', toSI: (v) => v + 273.15, fromSI: (v) => v - 273.15 },
  '°C': { dim: 'temperature', toSI: (v) => v + 273.15, fromSI: (v) => v - 273.15 },
  degC: { dim: 'temperature', toSI: (v) => v + 273.15, fromSI: (v) => v - 273.15 },
  F: { dim: 'temperature', toSI: (v) => ((v - 32) * 5) / 9 + 273.15, fromSI: (v) => ((v - 273.15) * 9) / 5 + 32 },
  '°F': { dim: 'temperature', toSI: (v) => ((v - 32) * 5) / 9 + 273.15, fromSI: (v) => ((v - 273.15) * 9) / 5 + 32 },
  degF: { dim: 'temperature', toSI: (v) => ((v - 32) * 5) / 9 + 273.15, fromSI: (v) => ((v - 273.15) * 9) / 5 + 32 },
  R: { dim: 'temperature', toSI: (v) => (v * 5) / 9, fromSI: (v) => (v * 9) / 5 },

  // Pressure -> Pa
  Pa: { dim: 'pressure', factor: 1 },
  kPa: { dim: 'pressure', factor: 1e3 },
  MPa: { dim: 'pressure', factor: 1e6 },
  bar: { dim: 'pressure', factor: 1e5 },
  bara: { dim: 'pressure', factor: 1e5 },
  atm: { dim: 'pressure', factor: 101325 },
  psi: { dim: 'pressure', factor: 6894.757293168 },
  psia: { dim: 'pressure', factor: 6894.757293168 },

  // Mass flow -> kg/s
  'kg/s': { dim: 'mass_flow', factor: 1 },
  'kg/min': { dim: 'mass_flow', factor: 1 / 60 },
  'kg/h': { dim: 'mass_flow', factor: 1 / 3600 },
  'kg/hr': { dim: 'mass_flow', factor: 1 / 3600 },
  't/h': { dim: 'mass_flow', factor: 1000 / 3600 },
  't/hr': { dim: 'mass_flow', factor: 1000 / 3600 },
  't/d': { dim: 'mass_flow', factor: 1000 / 86400 },
  'g/s': { dim: 'mass_flow', factor: 1e-3 },
  'lb/h': { dim: 'mass_flow', factor: 0.45359237 / 3600 },
  'lb/hr': { dim: 'mass_flow', factor: 0.45359237 / 3600 },

  // Molar flow -> mol/s
  'mol/s': { dim: 'molar_flow', factor: 1 },
  'kmol/s': { dim: 'molar_flow', factor: 1e3 },
  'kmol/h': { dim: 'molar_flow', factor: 1000 / 3600 },
  'kmol/hr': { dim: 'molar_flow', factor: 1000 / 3600 },
  'lbmol/h': { dim: 'molar_flow', factor: 453.59237 / 3600 },

  // Molar enthalpy -> J/mol
  'J/mol': { dim: 'molar_enthalpy', factor: 1 },
  'kJ/mol': { dim: 'molar_enthalpy', factor: 1e3 },
  'MJ/mol': { dim: 'molar_enthalpy', factor: 1e6 },
  'kJ/kmol': { dim: 'molar_enthalpy', factor: 1 },
  'cal/mol': { dim: 'molar_enthalpy', factor: 4.184 },
  'kcal/mol': { dim: 'molar_enthalpy', factor: 4184 },
  'BTU/lbmol': { dim: 'molar_enthalpy', factor: 1055.05585262 / 453.59237 },

  // Specific enthalpy -> J/kg
  'J/kg': { dim: 'specific_enthalpy', factor: 1 },
  'kJ/kg': { dim: 'specific_enthalpy', factor: 1e3 },
  'MJ/kg': { dim: 'specific_enthalpy', factor: 1e6 },
  'BTU/lb': { dim: 'specific_enthalpy', factor: 1055.05585262 / 0.45359237 },

  // Power / duty -> W
  W: { dim: 'power', factor: 1 },
  'J/s': { dim: 'power', factor: 1 },
  kW: { dim: 'power', factor: 1e3 },
  MW: { dim: 'power', factor: 1e6 },
  'kJ/h': { dim: 'power', factor: 1000 / 3600 },
  'kJ/hr': { dim: 'power', factor: 1000 / 3600 },
  'kcal/h': { dim: 'power', factor: 4184 / 3600 },
  'BTU/h': { dim: 'power', factor: 1055.05585262 / 3600 },
  'BTU/hr': { dim: 'power', factor: 1055.05585262 / 3600 },
});

function lookupUnit(unit) {
  if (typeof unit !== 'string' || !unit.trim()) {
    throw new Error(`unit must be a non-empty string`);
  }
  const clean = unit.trim();
  const entry = UNIT_TABLE[clean];
  if (!entry) throw new Error(`unsupported unit '${clean}'`);
  return { clean, entry };
}

export function getUnitDimension(unit) {
  return lookupUnit(unit).entry.dim;
}

export function convertUnit(value, fromUnit, toUnit) {
  const num = assertFiniteNumber(value, 'value');
  const from = lookupUnit(fromUnit);
  const to = lookupUnit(toUnit);
  if (from.entry.dim !== to.entry.dim) {
    throw new Error(`incompatible unit dimensions: '${from.clean}' (${from.entry.dim}) -> '${to.clean}' (${to.entry.dim})`);
  }
  const si = from.entry.toSI ? from.entry.toSI(num) : num * from.entry.factor;
  const out = to.entry.fromSI ? to.entry.fromSI(si) : si / to.entry.factor;
  if (!Number.isFinite(out)) {
    throw new Error(`unit conversion overflowed finite range: ${num} ${from.clean} -> ${to.clean}`);
  }
  return out;
}

export function checkUnitConsistency(record, expectedDimensions = {}) {
  if (!record || typeof record !== 'object') {
    throw new Error('record must be an object');
  }
  const errors = [];
  const normalized = {};
  for (const [field, expectedDim] of Object.entries(expectedDimensions)) {
    const qty = record[field];
    if (qty === undefined || qty === null) continue;
    if (typeof qty !== 'object' || !Object.hasOwn(qty, 'value') || !Object.hasOwn(qty, 'unit')) {
      errors.push(`missing_unit_quantity:${field}`);
      continue;
    }
    try {
      const val = assertFiniteNumber(qty.value, `${field}.value`);
      const { clean, entry } = lookupUnit(qty.unit);
      if (entry.dim !== expectedDim) {
        errors.push(`dimension_mismatch:${field}:expected=${expectedDim}:got=${entry.dim}(${clean})`);
        continue;
      }
      normalized[field] = {
        value: entry.toSI ? entry.toSI(val) : val * entry.factor,
        dimension: expectedDim,
        sourceUnit: clean,
      };
    } catch (err) {
      errors.push(`invalid_quantity:${field}:${err.message}`);
    }
  }
  return { ok: errors.length === 0, errors, normalized };
}

export function normalizeHysysStream(stream) {
  if (!stream || typeof stream !== 'object') {
    throw new Error('stream must be an object');
  }
  const checked = checkUnitConsistency(stream, {
    temperature: 'temperature',
    pressure: 'pressure',
    massFlow: 'mass_flow',
    molarFlow: 'molar_flow',
    massEnthalpy: 'specific_enthalpy',
    molarEnthalpy: 'molar_enthalpy',
  });
  if (!checked.ok) {
    throw new Error(`invalid HYSYS stream '${stream.name ?? 'unnamed'}': ${checked.errors.join('; ')}`);
  }
  const norm = checked.normalized;
  if (norm.temperature && norm.temperature.value <= 0) {
    throw new Error(`stream '${stream.name ?? 'unnamed'}' temperature must be > 0 K (got ${norm.temperature.value} K)`);
  }
  if (norm.pressure && norm.pressure.value <= 0) {
    throw new Error(`stream '${stream.name ?? 'unnamed'}' pressure must be > 0 Pa (got ${norm.pressure.value} Pa)`);
  }
  if (norm.massFlow && norm.massFlow.value < 0) {
    throw new Error(`stream '${stream.name ?? 'unnamed'}' massFlow must be >= 0 kg/s`);
  }
  return {
    name: String(stream.name ?? 'unnamed'),
    tempK: norm.temperature?.value ?? null,
    pressurePa: norm.pressure?.value ?? null,
    massFlowKgS: norm.massFlow?.value ?? null,
    molarFlowMolS: norm.molarFlow?.value ?? null,
    massEnthalpyJKg: norm.massEnthalpy?.value ?? null,
    molarEnthalpyJMol: norm.molarEnthalpy?.value ?? null,
    massFractions: stream.massFractions ?? null,
    moleFractions: stream.moleFractions ?? null,
    sourceUnits: Object.fromEntries(Object.entries(norm).map(([k, v]) => [k, v.sourceUnit])),
  };
}

export function validateHysysCasePath(filePath, {
  allowedExtensions = DEFAULT_HYSYS_EXTENSIONS,
  allowedRoots = [],
  platform = process.platform,
} = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('HYSYS case path must be a non-empty string');
  }
  if (CONTROL_CHAR_RE.test(filePath)) {
    throw new Error('HYSYS case path must not contain control characters');
  }
  const raw = filePath.trim();
  if (/^\\\\[?.]\\/.test(raw) || /^\/\/[?.]\//.test(raw)) {
    throw new Error(`device/extended path rejected: ${raw}`);
  }
  if (raw.replaceAll('\\', '/').split('/').some((seg) => seg === '..')) {
    throw new Error(`path traversal rejected: ${raw}`);
  }
  const p = platform === 'win32' ? path.win32 : path.posix;
  const ext = p.extname(raw).toLowerCase();
  const extSet = new Set(allowedExtensions.map((e) => e.toLowerCase()));
  if (!ext || !extSet.has(ext)) {
    throw new Error(`unsupported HYSYS/Aspen extension '${ext || '(none)'}' (allowed: ${[...extSet].join(', ')})`);
  }
  const resolved = p.resolve(raw);
  if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
    const ok = allowedRoots.some((root) => {
      const rr = p.resolve(String(root));
      if (platform === 'win32') {
        const lr = rr.toLowerCase();
        const lres = resolved.toLowerCase();
        return lres === lr || lres.startsWith(lr.endsWith('\\') ? lr : `${lr}\\`);
      }
      const rel = p.relative(rr, resolved);
      return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
    });
    if (!ok) throw new Error(`HYSYS case path escapes allowedRoots: ${resolved}`);
  }
  return resolved;
}

function defaultRegProbe(progId) {
  if (process.platform !== 'win32') return false;
  try {
    const res = spawnSync('reg.exe', ['query', `HKEY_CLASSES_ROOT\\${progId}`], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      shell: false,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

export function detectAspenHysys({
  env = process.env,
  platform = process.platform,
  candidateDirs,
  existsFn = existsSync,
  readdirFn = readdirSync,
  regProbeFn = defaultRegProbe,
} = {}) {
  const isWin = platform === 'win32';
  const p = path.win32;
  const dirs = candidateDirs ?? (isWin ? [
    env?.ASPENTECH_HOME,
    env?.ProgramFiles ? p.join(env.ProgramFiles, 'AspenTech') : null,
    env?.['ProgramFiles(x86)'] ? p.join(env['ProgramFiles(x86)'], 'AspenTech') : null,
    'C:\\AspenTech',
    'E:\\AspenTech hysys',
  ].filter(Boolean) : []);

  const installDirs = [];
  const hysysVersions = [];
  const aspenPlusVersions = [];

  for (const dir of dirs) {
    try {
      if (!existsFn(dir)) continue;
      installDirs.push(dir);
      const entries = readdirFn(dir);
      for (const name of entries) {
        if (/^Aspen HYSYS\b/i.test(name)) hysysVersions.push(p.join(dir, name));
        if (/^Aspen Plus\b/i.test(name) && !/Dynamics/i.test(name)) aspenPlusVersions.push(p.join(dir, name));
      }
    } catch {
      // Read-only probe ignores inaccessible directories.
    }
  }

  const progIds = ['HYSYS.Application', 'Apwn.Document'];
  const comProgIds = isWin && typeof regProbeFn === 'function'
    ? progIds.filter((id) => {
        try { return Boolean(regProbeFn(id)); } catch { return false; }
      })
    : [];

  const hysysInstalled = hysysVersions.length > 0 || comProgIds.includes('HYSYS.Application');
  const aspenPlusInstalled = aspenPlusVersions.length > 0 || comProgIds.includes('Apwn.Document');

  return {
    simulator: 'aspen-hysys',
    platform,
    installed: hysysInstalled || aspenPlusInstalled,
    readOnlyByDefault: true,
    executionOptInRequired: true,
    installDirs,
    comProgIds,
    products: {
      hysys: {
        installed: hysysInstalled,
        versions: hysysVersions,
        comProgId: 'HYSYS.Application',
        comRegistered: comProgIds.includes('HYSYS.Application'),
      },
      aspenPlus: {
        installed: aspenPlusInstalled,
        versions: aspenPlusVersions,
        comProgId: 'Apwn.Document',
        comRegistered: comProgIds.includes('Apwn.Document'),
      },
    },
  };
}

export function buildHysysReadOnlyComPlan({ casePath, allowedRoots = [], optIn = false } = {}) {
  if (optIn !== true) {
    throw new Error('Aspen HYSYS COM execution is disabled by default (pass optIn: true)');
  }
  const safePath = validateHysysCasePath(casePath, { allowedRoots });
  return {
    simulator: 'aspen-hysys',
    progId: safePath.toLowerCase().endsWith('.bkp') || safePath.toLowerCase().endsWith('.apw')
      ? 'Apwn.Document'
      : 'HYSYS.Application',
    casePath: safePath,
    visible: false,
    readOnly: true,
    saveOnExit: false,
  };
}

export function verifyHysysFlowsheetBalance(flowsheet, { tolerance = HYSYS_CLOSURE_TOLERANCE } = {}) {
  if (!flowsheet || typeof flowsheet !== 'object') {
    throw new Error('flowsheet must be an object');
  }
  const inlets = flowsheet.streams?.inlets;
  const outlets = flowsheet.streams?.outlets;
  if (!Array.isArray(inlets) || inlets.length === 0 || !Array.isArray(outlets) || outlets.length === 0) {
    throw new Error('flowsheet.streams.inlets and outlets must be non-empty arrays');
  }

  const normalizeForBalance = (s) => {
    const n = normalizeHysysStream(s);
    if (n.massFlowKgS === null) {
      throw new Error(`stream '${n.name}' requires massFlow for closure verification`);
    }
    if (n.massEnthalpyJKg === null) {
      throw new Error(`stream '${n.name}' requires massEnthalpy for closure verification (do not mix molar kJ/mol without molar mass)`);
    }
    return {
      name: n.name,
      massFlowKgS: n.massFlowKgS,
      enthalpyJKg: n.massEnthalpyJKg,
      massFractions: n.massFractions ?? undefined,
    };
  };

  let heatDutyW = 0;
  let workPowerW = 0;
  if (flowsheet.heatDuty !== undefined) {
    const q = checkUnitConsistency({ heatDuty: flowsheet.heatDuty }, { heatDuty: 'power' });
    if (!q.ok) throw new Error(`invalid heatDuty: ${q.errors.join('; ')}`);
    heatDutyW = q.normalized.heatDuty.value;
  } else if (flowsheet.heatDutyW !== undefined) {
    heatDutyW = assertFiniteNumber(flowsheet.heatDutyW, 'heatDutyW');
  }
  if (flowsheet.workPower !== undefined) {
    const w = checkUnitConsistency({ workPower: flowsheet.workPower }, { workPower: 'power' });
    if (!w.ok) throw new Error(`invalid workPower: ${w.errors.join('; ')}`);
    workPowerW = w.normalized.workPower.value;
  } else if (flowsheet.workPowerW !== undefined) {
    workPowerW = assertFiniteNumber(flowsheet.workPowerW, 'workPowerW');
  }

  const res = verifyDwsimFlowsheetBalance(
    {
      name: flowsheet.name,
      unitOps: flowsheet.unitOps,
      streams: {
        inlets: inlets.map(normalizeForBalance),
        outlets: outlets.map(normalizeForBalance),
      },
      heatDutyW,
      workPowerW,
    },
    { tolerance },
  );
  return { ...res, simulator: 'aspen-hysys' };
}
