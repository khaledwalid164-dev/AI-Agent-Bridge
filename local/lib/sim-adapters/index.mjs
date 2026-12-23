// Unified clean-room process simulator router (MIT).
// Aggregates read-only detection and deterministic mass/energy balance
// verification for DWSIM and Aspen HYSYS / Aspen Plus.

import {
  DWSIM_CLOSURE_TOLERANCE,
  createDwsimMcpInvoker,
  detectDwsim,
  validateFlowsheetPath,
  verifyDwsimFlowsheetBalance,
} from './dwsim-adapter.mjs';
import {
  HYSYS_CLOSURE_TOLERANCE,
  buildHysysReadOnlyComPlan,
  checkUnitConsistency,
  convertUnit,
  detectAspenHysys,
  getUnitDimension,
  normalizeHysysStream,
  validateHysysCasePath,
  verifyHysysFlowsheetBalance,
} from './hysys-adapter.mjs';

export function detectInstalledSimulators(opts = {}) {
  const dwsim = detectDwsim(opts.dwsim ?? opts);
  const aspen = detectAspenHysys(opts.aspen ?? opts);
  return {
    readOnlyProbe: true,
    dwsim,
    aspen,
    summary: {
      dwsimInstalled: dwsim.installed,
      hysysInstalled: aspen.products.hysys.installed,
      aspenPlusInstalled: aspen.products.aspenPlus.installed,
      anyInstalled: dwsim.installed || aspen.installed,
      comAvailable: aspen.comProgIds.length > 0,
    },
  };
}

export function verifySimulationResult(payload, opts = {}) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('simulation payload must be an object');
  }
  const sim = String(payload.simulator ?? opts.simulator ?? '').trim().toLowerCase();
  if (sim === 'dwsim') {
    return verifyDwsimFlowsheetBalance(payload, opts);
  }
  if (sim === 'hysys' || sim === 'aspen-hysys' || sim === 'aspen-plus' || sim === 'aspen') {
    return verifyHysysFlowsheetBalance(payload, opts);
  }
  throw new Error(`unsupported simulator '${sim || '(missing)'}' (expected: dwsim, hysys, aspen-hysys, aspen-plus)`);
}

export {
  DWSIM_CLOSURE_TOLERANCE,
  HYSYS_CLOSURE_TOLERANCE,
  buildHysysReadOnlyComPlan,
  checkUnitConsistency,
  convertUnit,
  createDwsimMcpInvoker,
  detectAspenHysys,
  detectDwsim,
  getUnitDimension,
  normalizeHysysStream,
  validateFlowsheetPath,
  validateHysysCasePath,
  verifyDwsimFlowsheetBalance,
  verifyHysysFlowsheetBalance,
};
