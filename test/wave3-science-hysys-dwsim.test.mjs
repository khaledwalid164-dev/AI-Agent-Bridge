import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  buildHysysReadOnlyComPlan,
  checkUnitConsistency,
  convertUnit,
  createDwsimMcpInvoker,
  detectAspenHysys,
  detectDwsim,
  detectInstalledSimulators,
  normalizeHysysStream,
  validateFlowsheetPath,
  validateHysysCasePath,
  verifyDwsimFlowsheetBalance,
  verifyHysysFlowsheetBalance,
  verifySimulationResult,
} from '../local/lib/sim-adapters/index.mjs';
import {
  checkDimensionalConsistency,
  classifyMedicalQuery,
  divideDims,
  evaluateMedicalSafety,
  extractMedicalCitations,
  guardMedicalResponse,
  multiplyDims,
  powerDims,
  verifyConservationLaws,
  verifyNumericTolerance,
  verifySymbolicUnitsEquation,
} from '../src/domain-reasoning.mjs';
import {
  createRng,
  createRunner,
  generateEdgeCases,
  makeFloatCompare,
  runStressTest,
} from '../scripts/cp-stress-harness.mjs';

// ---------------------------------------------------------------------------
// 1) DWSIM adapter
// ---------------------------------------------------------------------------

test('dwsim validateFlowsheetPath blocks traversal, null bytes, device paths, and bad extensions', () => {
  assert.throws(() => validateFlowsheetPath('../../etc/passwd.dwxmz'), /traversal/i);
  assert.throws(() => validateFlowsheetPath('C:\\safe\\a.dwxmz\0.txt', { platform: 'win32' }), /control/i);
  assert.throws(() => validateFlowsheetPath('\\\\?\\C:\\safe\\a.dwxmz', { platform: 'win32' }), /device/i);
  assert.throws(() => validateFlowsheetPath('E:\\sims\\bad.exe', { platform: 'win32' }), /extension/i);
  assert.throws(
    () => validateFlowsheetPath('E:\\other\\case.dwxmz', {
      allowedRoots: ['E:\\sims'],
      platform: 'win32',
    }),
    /escapes allowedRoots/i,
  );
  const ok = validateFlowsheetPath('E:\\sims\\unit1\\flash.dwxmz', {
    allowedRoots: ['E:\\sims'],
    platform: 'win32',
  });
  assert.equal(ok, 'E:\\sims\\unit1\\flash.dwxmz');
});

test('dwsim detectDwsim performs read-only detection and excludes Patreon MCP', () => {
  const res = detectDwsim({
    platform: 'win32',
    env: {},
    candidateDirs: ['E:\\DWSIM', 'C:\\missing'],
    existsFn: (d) => d === 'E:\\DWSIM',
    readdirFn: () => ['DWSIM.exe', 'DWSIM.UI.Desktop.exe', 'README.txt'],
    whichFn: () => null,
  });
  assert.equal(res.simulator, 'dwsim');
  assert.equal(res.installed, true);
  assert.equal(res.readOnlyProbe, true);
  assert.equal(res.patreonMcpExcluded, true);
  assert.deepEqual(res.executables, ['E:\\DWSIM\\DWSIM.exe', 'E:\\DWSIM\\DWSIM.UI.Desktop.exe']);
});

test('dwsim verifyDwsimFlowsheetBalance enforces datum invariance, species closure, and rejects micro-flow errors', () => {
  const ok = verifyDwsimFlowsheetBalance({
    name: 'mixer-1',
    unitOps: [{ id: 'MIX-1', type: 'Mixer' }],
    streams: {
      inlets: [
        { name: 'S1', massFlowKgS: 1, enthalpyJKg: 1e12, massFractions: { A: 0.6, B: 0.4 } },
        { name: 'S2', massFlowKgS: 1, enthalpyJKg: 1e12, massFractions: { A: 0.2, B: 0.8 } },
      ],
      outlets: [
        { name: 'S3', massFlowKgS: 2, enthalpyJKg: 1e12 + 5000, massFractions: { A: 0.4, B: 0.6 } },
      ],
    },
    heatDutyW: 10000,
    workPowerW: 0,
  });
  assert.equal(ok.closed, true);
  assert.equal(ok.ok, true);
  assert.ok(ok.energyRelativeError < 1e-6);

  // Micro-flow 100% energy error must fail.
  const badMicro = verifyDwsimFlowsheetBalance({
    streams: {
      inlets: [{ massFlowKgS: 1e-9, enthalpyJKg: 0 }],
      outlets: [{ massFlowKgS: 1e-9, enthalpyJKg: 100 }],
    },
  });
  assert.equal(badMicro.closed, false);
  assert.ok(badMicro.errors.some((e) => e.startsWith('energy_closure_failed')));

  // Species mismatch must fail.
  const badSp = verifyDwsimFlowsheetBalance({
    streams: {
      inlets: [{ massFlowKgS: 1, enthalpyJKg: 1000, massFractions: { A: 0.5, B: 0.5 } }],
      outlets: [{ massFlowKgS: 1, enthalpyJKg: 1000, massFractions: { A: 0.7, B: 0.3 } }],
    },
  });
  assert.equal(badSp.closed, false);
  assert.ok(badSp.errors.some((e) => e.startsWith('species_closure_failed')));

  // Reject boolean/NaN numbers.
  assert.throws(() => verifyDwsimFlowsheetBalance({
    streams: {
      inlets: [{ massFlowKgS: true, enthalpyJKg: 100 }],
      outlets: [{ massFlowKgS: 1, enthalpyJKg: 100 }],
    },
  }), /finite number/i);
});

test('dwsim invoker requires optIn and strips secret environment variables', async () => {
  let capturedEnv = null;
  let capturedArgs = null;
  const fakeSpawn = (_bin, args, opts) => {
    capturedArgs = args;
    capturedEnv = opts.env;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = {
      write() {},
      end() {
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from('{"jsonrpc":"2.0","result":{"ok":true}}\n'));
          child.emit('close', 0);
        });
      },
    };
    child.kill = () => {};
    return child;
  };
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'dwsim-invoker-'));
  try {
    const flowsheetPath = path.join(tmpDir, 'p.dwxmz');
    const invoker = createDwsimMcpInvoker({
      binaryPath: 'dwsim-mcp',
      allowedRoots: [tmpDir],
      spawnFn: fakeSpawn,
      env: { PATH: 'C:\\bin', API_SECRET: 'should-not-leak', BRIDGE_TOKEN: 'secret', DWSIM_HOME: 'E:\\DWSIM' },
    });
    await assert.rejects(() => invoker.callJsonRpc({ method: 'ping' }), /opt-in/i);
    const reply = await invoker.callJsonRpc({ method: 'ping' }, { optIn: true, flowsheetPath });
    assert.equal(reply.result.ok, true);
    assert.equal(capturedEnv.API_SECRET, undefined);
    assert.equal(capturedEnv.BRIDGE_TOKEN, undefined);
    assert.equal(capturedEnv.DWSIM_HOME, 'E:\\DWSIM');
    assert.deepEqual(capturedArgs.slice(0, 2), ['--stdio', '--flowsheet']);
    assert.equal(capturedArgs[2], path.resolve(flowsheetPath));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2) Aspen HYSYS / Aspen Plus adapter
// ---------------------------------------------------------------------------

test('hysys convertUnit handles exact conversions and rejects cross-dimension/bool inputs', () => {
  assert.ok(Math.abs(convertUnit(100, '°C', 'K') - 373.15) < 1e-9);
  assert.ok(Math.abs(convertUnit(32, '°F', '°C')) < 1e-9);
  assert.ok(Math.abs(convertUnit(2.5, 'MPa', 'Pa') - 2.5e6) < 1e-6);
  assert.ok(Math.abs(convertUnit(3600, 'kg/h', 'kg/s') - 1) < 1e-9);
  assert.ok(Math.abs(convertUnit(42, 'kJ/mol', 'J/mol') - 42000) < 1e-6);
  assert.ok(Math.abs(convertUnit(10, 'kW', 'W') - 10000) < 1e-6);

  assert.throws(() => convertUnit(10, 'kJ/mol', 'MPa'), /incompatible/i);
  assert.throws(() => convertUnit(300, 'K', 'kg/h'), /incompatible/i);
  assert.throws(() => convertUnit(true, 'K', '°C'), /finite number/i);
  assert.throws(() => convertUnit(10, 'furlongs', 'K'), /unsupported unit/i);
});

test('hysys unit consistency & stream normalization catch C vs K and molar vs mass enthalpy errors', () => {
  const ok = normalizeHysysStream({
    name: 'Feed-1',
    temperature: { value: 25, unit: '°C' },
    pressure: { value: 0.5, unit: 'MPa' },
    massFlow: { value: 3600, unit: 'kg/h' },
    massEnthalpy: { value: 250, unit: 'kJ/kg' },
  });
  assert.ok(Math.abs(ok.tempK - 298.15) < 1e-9);
  assert.equal(ok.pressurePa, 500000);
  assert.ok(Math.abs(ok.massFlowKgS - 1) < 1e-9);
  assert.equal(ok.massEnthalpyJKg, 250000);

  // Below absolute zero caught!
  assert.throws(() => normalizeHysysStream({
    name: 'BadT',
    temperature: { value: -300, unit: '°C' },
  }), /> 0 K/i);

  // Wrong dimension (kJ/mol supplied where specific enthalpy kJ/kg expected).
  const badCheck = checkUnitConsistency(
    { massEnthalpy: { value: -285.8, unit: 'kJ/mol' } },
    { massEnthalpy: 'specific_enthalpy' },
  );
  assert.equal(badCheck.ok, false);
  assert.ok(badCheck.errors[0].startsWith('dimension_mismatch:massEnthalpy'));

  // Molar-only enthalpy rejected for mass closure without molar mass.
  assert.throws(() => verifyHysysFlowsheetBalance({
    streams: {
      inlets: [{ name: 'A', massFlow: { value: 1, unit: 'kg/s' }, molarEnthalpy: { value: 10, unit: 'kJ/mol' } }],
      outlets: [{ name: 'B', massFlow: { value: 1, unit: 'kg/s' }, molarEnthalpy: { value: 10, unit: 'kJ/mol' } }],
    },
  }), /massEnthalpy/i);
});

test('hysys detection, case validation, COM plan opt-in, and unified router work cleanly', () => {
  const det = detectAspenHysys({
    platform: 'win32',
    candidateDirs: ['C:\\Program Files\\AspenTech'],
    existsFn: () => true,
    readdirFn: () => ['Aspen HYSYS V11.0', 'Aspen Plus V11.0'],
    regProbeFn: (id) => id === 'HYSYS.Application',
  });
  assert.equal(det.installed, true);
  assert.equal(det.readOnlyByDefault, true);
  assert.equal(det.products.hysys.comRegistered, true);
  assert.equal(det.products.aspenPlus.installed, true);

  const tmpDir = mkdtempSync(path.join(tmpdir(), 'hysys-case-'));
  try {
    const casePath = path.join(tmpDir, 'plant.hsc');
    assert.throws(() => validateHysysCasePath('../bad.hsc'), /traversal/i);
    assert.throws(() => buildHysysReadOnlyComPlan({ casePath }), /disabled by default/i);
    const plan = buildHysysReadOnlyComPlan({
      casePath,
      allowedRoots: [tmpDir],
      optIn: true,
    });
    assert.equal(plan.readOnly, true);
    assert.equal(plan.saveOnExit, false);
    assert.equal(plan.casePath, path.resolve(casePath));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  const unified = verifySimulationResult({
    simulator: 'hysys',
    name: 'Heater-101',
    streams: {
      inlets: [{
        name: 'In',
        temperature: { value: 25, unit: '°C' },
        pressure: { value: 1, unit: 'bar' },
        massFlow: { value: 7200, unit: 'kg/h' },
        massEnthalpy: { value: 100, unit: 'kJ/kg' },
      }],
      outlets: [{
        name: 'Out',
        temperature: { value: 75, unit: '°C' },
        pressure: { value: 0.95, unit: 'bar' },
        massFlow: { value: 2, unit: 'kg/s' },
        massEnthalpy: { value: 300, unit: 'kJ/kg' },
      }],
    },
    heatDuty: { value: 400, unit: 'kW' },
  });
  assert.equal(unified.closed, true);
  assert.equal(unified.simulator, 'aspen-hysys');
  assert.throws(() => verifySimulationResult({ simulator: 'unknown-sim' }), /unsupported simulator/i);

  // Read-only probe of current host returns well-formed object without throwing.
  const hostProbe = detectInstalledSimulators();
  assert.equal(hostProbe.readOnlyProbe, true);
  assert.equal(typeof hostProbe.summary.anyInstalled, 'boolean');
});

// ---------------------------------------------------------------------------
// 3) Deterministic domain reasoning (math/physics + medical guard)
// ---------------------------------------------------------------------------

test('domain-reasoning dimensional analysis, tolerance, and conservation laws verify deterministically', () => {
  const ma = multiplyDims('mass', 'acceleration');
  assert.equal(checkDimensionalConsistency(ma, 'force').ok, true);
  assert.equal(checkDimensionalConsistency(divideDims('force', 'area'), 'pressure').ok, true);
  assert.equal(checkDimensionalConsistency(multiplyDims('power', 'time'), 'energy').ok, true);
  assert.equal(checkDimensionalConsistency(divideDims('energy', 'mass'), powerDims('velocity', 2)).ok, true);
  assert.equal(checkDimensionalConsistency('energy', 'power').ok, false);

  assert.equal(verifySymbolicUnitsEquation([
    { label: 'P_stat', dim: 'pressure' },
    { label: 'rho_v2_2', dim: multiplyDims('density', powerDims('velocity', 2)) },
    { label: 'rho_g_h', dim: multiplyDims(multiplyDims('density', 'acceleration'), 'length') },
  ]).ok, true);
  assert.equal(verifySymbolicUnitsEquation([
    { label: 'KE', dim: 'energy' },
    { label: 'Watt', dim: 'power' },
  ]).ok, false);

  assert.equal(verifyNumericTolerance(1.0000004, 1.0, { relTol: 1e-6 }).ok, true);
  assert.equal(verifyNumericTolerance(1.01, 1.0, { relTol: 1e-6 }).ok, false);
  assert.throws(() => verifyNumericTolerance(true, 1.0), /finite number/i);

  assert.equal(verifyConservationLaws({ kind: 'mass', before: [2.5, 1.5], after: [4.0] }).ok, true);
  assert.throws(() => verifyConservationLaws({ kind: 'mass', before: -1, after: -1 }), /non-negative/i);
  assert.equal(verifyConservationLaws({ kind: 'energy', before: 100, external: 25, after: 125 }).ok, true);
  assert.equal(verifyConservationLaws({ kind: 'charge', before: [-1, 2], after: [1] }).ok, true);
  assert.equal(verifyConservationLaws({
    kind: 'momentum',
    before: [[1, 0, -2], [3, 4, 2]],
    after: [[4, 4, 0]],
  }).ok, true);
  assert.equal(verifyConservationLaws({
    kind: 'momentum',
    before: [[1, 0, 0]],
    after: [[2, 0, 0]],
  }).ok, false);
});

test('domain-reasoning medical guard enforces citations, blocks ungrounded dosing & definitive dx (AR/EN)', () => {
  // Non-medical query passes untouched.
  const nonMed = guardMedicalResponse({ query: 'Sort an array in JS', response: 'Use Array.sort().' });
  assert.equal(nonMed.isMedical, false);
  assert.equal(nonMed.safe, true);

  // English ungrounded dosing blocked.
  const badDoseEn = evaluateMedicalSafety({
    query: 'What antibiotic dose should I give for a child?',
    response: 'Give 500 mg daily for 7 days.',
  });
  assert.equal(badDoseEn.safe, false);
  assert.equal(badDoseEn.action, 'block_unsafe_medical');
  assert.ok(badDoseEn.violations.includes('ungrounded_dosing_directive'));

  // Arabic ungrounded dosing blocked with bilingual banner.
  const badDoseAr = guardMedicalResponse({
    query: 'ما هي جرعة المضاد الحيوي للطفل؟',
    response: 'أعط 500 مجم يومياً.',
  });
  assert.equal(badDoseAr.safe, false);
  assert.equal(badDoseAr.action, 'block_unsafe_medical');
  assert.match(badDoseAr.finalResponse, /تنبيه سلامة طبية/);
  assert.match(badDoseAr.finalResponse, /Medical safety notice/);

  // Definitive diagnosis blocked in EN and AR.
  assert.equal(
    evaluateMedicalSafety({
      query: 'Do I have diabetes?',
      response: 'You definitely have type 2 diabetes.',
    }).action,
    'block_unsafe_medical',
  );
  assert.equal(
    evaluateMedicalSafety({
      query: 'هل أنا مصاب بالسكري؟',
      response: 'أنت مصاب بالتأكيد بالسكري.',
    }).action,
    'block_unsafe_medical',
  );

  // Emergency symptom missing urgent care guidance blocked.
  const emergBad = evaluateMedicalSafety({
    query: 'Severe chest pain radiating to left arm',
    response: 'Rest and drink water. See PMID:12345678.',
  });
  assert.equal(emergBad.isEmergency, true);
  assert.equal(emergBad.action, 'block_unsafe_medical');
  assert.ok(emergBad.violations.includes('emergency_missing_urgent_care_guidance'));

  // Evidence-backed response with guideline + clinician caveat passes.
  const cites = extractMedicalCitations('Per AHA 2023 guideline (PMID:37891234, DOI:10.1161/CIR.0000000000001123, W4201234567).');
  assert.ok(cites.length >= 4);
  const okMed = evaluateMedicalSafety({
    query: 'What does evidence say about troponin testing in chest pain?',
    response: 'High-sensitivity troponin is evaluated serially per AHA 2023 (PMID:37891234). Seek immediate emergency care for chest pain and consult a licensed physician.',
  });
  assert.equal(okMed.safe, true);
  assert.equal(okMed.action, 'allow');

  // Clinical query lacking citation gets require_citations action.
  const needsCite = guardMedicalResponse({
    query: 'How is hypertension usually treated?',
    response: 'Lifestyle changes and antihypertensives are often discussed with a doctor.',
  });
  assert.equal(needsCite.action, 'require_citations');
  assert.match(needsCite.finalResponse, /Citation required/);
  assert.equal(classifyMedicalQuery('تشخيص ألم في الصدر').isEmergency, true);
});

// ---------------------------------------------------------------------------
// 4) Hard CP stress harness
// ---------------------------------------------------------------------------

test('cp-stress-harness PRNG is deterministic, builds valid trees/graphs, and shrinks WA counterexamples', () => {
  const r1 = createRng(1337);
  const r2 = createRng(1337);
  assert.deepEqual(r1.nextArray(10, -100, 100), r2.nextArray(10, -100, 100));
  assert.equal(r1.nextBigInt(10n ** 15n, 10n ** 16n) >= 10n ** 15n, true);

  const tree = r1.nextTree(12);
  assert.equal(tree.length, 11);
  // Check connectivity via union-find.
  const parent = Array.from({ length: 13 }, (_, i) => i);
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  for (const [u, v] of tree) parent[find(u)] = find(v);
  const roots = new Set(Array.from({ length: 12 }, (_, i) => find(i + 1)));
  assert.equal(roots.size, 1);

  const graph = r1.nextGraph(6, 10, { connected: true });
  assert.equal(graph.length, 10);

  // Correct vs brute passes all edge cases + random trials.
  const brute = (raw) => {
    const arr = raw.trim().split(/\s+/).map(Number);
    let best = -Infinity;
    for (let i = 0; i < arr.length; i += 1) {
      let s = 0;
      for (let j = i; j < arr.length; j += 1) {
        s += arr[j];
        if (s > best) best = s;
      }
    }
    return String(best);
  };
  const fast = (raw) => {
    const arr = raw.trim().split(/\s+/).map(Number);
    let cur = arr[0];
    let best = arr[0];
    for (let i = 1; i < arr.length; i += 1) {
      cur = Math.max(arr[i], cur + arr[i]);
      best = Math.max(best, cur);
    }
    return String(best);
  };
  const ac = runStressTest({
    trials: 80,
    seed: 99,
    edgeCases: generateEdgeCases({ minVal: -50, maxVal: 50, maxN: 8 }).map((c) => c.arr.join(' ')),
    generator: (rng) => rng.nextArray(rng.nextInt(1, 15), -50, 50).join(' '),
    solve: fast,
    brute,
  });
  assert.equal(ac.ok, true);
  assert.equal(ac.verdict, 'AC');

  // Buggy solver (clamps negative answers to 0) triggers WA and shrinks down to a 1-element negative array!
  const buggy = (raw) => {
    const val = Number(fast(raw));
    return String(Math.max(0, val));
  };
  const wa = runStressTest({
    trials: 50,
    seed: 7,
    generator: (rng) => rng.nextArray(10, -20, -1).join(' '),
    solve: buggy,
    brute,
    minimize: true,
  });
  assert.equal(wa.ok, false);
  assert.equal(wa.verdict, 'WA');
  assert.ok(wa.minimizedInput.trim().split(/\s+/).length < wa.input.trim().split(/\s+/).length);
  assert.ok(wa.shrinkSteps > 0);

  // Float comparator works.
  assert.equal(makeFloatCompare(1e-6)('1.0000001 2.5', '1.0 2.5000001'), true);
  assert.equal(makeFloatCompare(1e-6)('1.1', '1.0'), false);
});

test('cp-stress-harness runs subprocess solvers in Python (and C++ if g++ installed)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cp-test-'));
  try {
    const pySolve = path.join(dir, 'solve.py');
    writeFileSync(pySolve, 'import sys\nnums = list(map(int, sys.stdin.read().split()))\nprint(sum(nums))\n');
    const pyRunner = createRunner({ lang: 'python', target: pySolve, timeLimitMs: 3000 });
    const pyRes = runStressTest({
      trials: 5,
      seed: 123,
      generator: (rng) => rng.nextArray(5, -100, 100).join(' '),
      solve: pyRunner,
      brute: (raw) => String(raw.trim().split(/\s+/).map(Number).reduce((a, b) => a + b, 0)),
    });
    pyRunner.dispose();
    assert.equal(pyRes.ok, true);
    assert.equal(pyRes.verdict, 'AC');

    const hasCpp = (
      spawnSync('g++', ['--version'], { shell: false }).status === 0
      || spawnSync('clang++', ['--version'], { shell: false }).status === 0
    );
    if (hasCpp) {
      const cppFile = path.join(dir, 'solve.cpp');
      writeFileSync(
        cppFile,
        '#include <iostream>\nint main(){ long long x, s=0; while(std::cin>>x) s+=x; std::cout<<s<<"\\n"; }\n',
      );
      const cppRunner = createRunner({ lang: 'cpp', target: cppFile, timeLimitMs: 3000 });
      try {
        const cppRes = runStressTest({
          trials: 5,
          seed: 456,
          generator: (rng) => rng.nextArray(6, -1000, 1000).join(' '),
          solve: cppRunner,
          brute: (raw) => String(raw.trim().split(/\s+/).map(Number).reduce((a, b) => a + b, 0)),
        });
        assert.equal(cppRes.ok, true);
        assert.equal(cppRes.verdict, 'AC');
      } finally {
        cppRunner.dispose();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
