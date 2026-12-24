#!/usr/bin/env node
// Decentralized auto-orchestrator (zero-dependency, Node 24).
// Validates disjoint slice ownership and routing policy, then emits dry-run
// assignments across healthy $0 harnesses. Policy blocks are fail-closed.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DOLLAR_ZERO_HARNESSES = Object.freeze([
  'opencode',
  'claude-free',
  'goose',
  'dsh',
  'freefall',
]);

export const FORBIDDEN_HARNESSES = Object.freeze({
  muse: 'paused_by_owner',
  hex: 'temp_mic_locked',
});

const CODEX_MAX_MODEL = 'gpt-6-luna';
const CODEX_ALLOWED_MODELS = new Set([CODEX_MAX_MODEL, 'gpt-6-mini', 'gpt-6-nano', 'gpt-6-luna-mini']);
const CODEX_ALLOWED_REASONING = new Set(['none', 'minimal', 'low', 'medium']);
const HARNESS_FIELDS = ['harness', 'target', 'target_agent', 'targetAgent', 'agent', 'preferred_harness', 'preferredHarness'];

function isCodexModelAllowed(model) {
  const normalized = String(model).trim().toLowerCase();
  if (CODEX_ALLOWED_MODELS.has(normalized)) return true;
  if (normalized.includes('ultra') || normalized.includes('opus') || normalized === 'gpt-6-sol') return false;
  const gptVersion = /^gpt-(\d+)(?:[.\-_]|$)/.exec(normalized);
  if (gptVersion) {
    const major = Number(gptVersion[1]);
    if (major > 6) return false;
    if (major === 6) return false;
    return major >= 3;
  }
  return false;
}

function getSliceId(slice, index) {
  const candidate = slice?.id ?? slice?.slice_id ?? slice?.sliceId ?? slice?.name ?? slice?.title;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : `slice-${index + 1}`;
}

function getSliceFiles(slice) {
  const raw = slice?.files
    ?? slice?.owned_files
    ?? slice?.ownedFiles
    ?? slice?.write_scope
    ?? slice?.writeScope
    ?? slice?.paths
    ?? slice?.owned
    ?? [];
  const list = typeof raw === 'string' ? [raw] : (Array.isArray(raw) ? raw : []);
  return list.map((entry) => {
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object') {
      const p = entry.path ?? entry.file ?? entry.relpath ?? entry.name;
      return typeof p === 'string' ? p : '';
    }
    return '';
  });
}

function normalizeOwnedPath(filePath) {
  return String(filePath)
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/{2,}/g, '/')
    .trim();
}

function isForbiddenDrivePath(value) {
  return /(?:^|[^A-Za-z])[Cc]:[\\/]/.test(value) || /^[Cc]:/.test(value);
}

function collectForbiddenDrivePaths(value, out, seen, depth = 0) {
  if (depth > 20 || value == null) return;
  if (typeof value === 'string') {
    if (isForbiddenDrivePath(value) && !seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectForbiddenDrivePaths(item, out, seen, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value)) collectForbiddenDrivePaths(item, out, seen, depth + 1);
  }
}

function getSliceHarnesses(slice) {
  const values = [];
  for (const field of HARNESS_FIELDS) {
    const value = slice?.[field];
    if (typeof value === 'string' && value.trim()) values.push(value.trim());
  }
  return values;
}

function getCodexConfig(slice) {
  const nested = slice?.codex && typeof slice.codex === 'object' ? slice.codex : {};
  const pick = (...values) => values.find((value) => typeof value === 'string' && value.trim())?.trim() ?? null;
  const model = pick(slice?.model, slice?.model_id, slice?.modelId, slice?.codex_model, nested.model, nested.model_id);
  const reasoning = pick(
    slice?.reasoning,
    slice?.reasoning_effort,
    slice?.reasoningEffort,
    slice?.effort,
    nested.reasoning_effort,
    nested.reasoning,
    nested.effort,
  );
  return { model, reasoning };
}

export function validateOrchestrationPlan(plan) {
  const errors = [];
  const warnings = [];
  const slices = Array.isArray(plan) ? plan : (plan?.slices ?? plan?.tasks ?? plan?.work_slices);
  if (!Array.isArray(slices)) {
    return {
      ok: false,
      valid: false,
      errors: ['plan must contain a slices array'],
      warnings,
      slice_count: 0,
    };
  }

  const drivePaths = [];
  collectForbiddenDrivePaths(plan, drivePaths, new Set());
  for (const drivePath of drivePaths) {
    errors.push(`Forbidden C:\\ path in plan: ${drivePath}`);
  }

  const owners = new Map();
  slices.forEach((slice, index) => {
    const sliceId = getSliceId(slice, index);
    if (!slice || typeof slice !== 'object' || Array.isArray(slice)) {
      errors.push(`slice "${sliceId}" must be an object`);
      return;
    }

    const harnesses = getSliceHarnesses(slice);
    for (const rawHarness of harnesses) {
      const harness = rawHarness.toLowerCase();
      if (Object.hasOwn(FORBIDDEN_HARNESSES, harness)) {
        errors.push(`slice "${sliceId}": harness "${harness}" is rejected (${FORBIDDEN_HARNESSES[harness]})`);
      }
      if (harness === 'codex') {
        const { model, reasoning } = getCodexConfig(slice);
        if (model) {
          if (!isCodexModelAllowed(model)) {
            errors.push(`slice "${sliceId}": Codex model "${model}" exceeds ceiling (<= ${CODEX_MAX_MODEL})`);
          }
        }
        if (reasoning) {
          const normalizedReasoning = reasoning.toLowerCase();
          if (!CODEX_ALLOWED_REASONING.has(normalizedReasoning)) {
            errors.push(`slice "${sliceId}": Codex reasoning "${reasoning}" exceeds ceiling (<= medium, prefer low)`);
          } else if (normalizedReasoning !== 'low') {
            warnings.push(`slice "${sliceId}": Codex reasoning "${reasoning}" is allowed but "low" is preferred`);
          }
        } else {
          warnings.push(`slice "${sliceId}": Codex reasoning defaults to "low" (ceiling <= medium)`);
        }
        if (!model) {
          warnings.push(`slice "${sliceId}": Codex model defaults to "${CODEX_MAX_MODEL}"`);
        }
      }
    }

    for (const rawFile of getSliceFiles(slice)) {
      if (!rawFile || !rawFile.trim()) continue;
      const normalized = normalizeOwnedPath(rawFile);
      if (!normalized) continue;
      const prior = owners.get(normalized);
      if (prior && prior.index !== index) {
        errors.push(`Overlapping file ownership: "${normalized}" is owned by slices "${prior.id}" and "${sliceId}"`);
      } else if (!prior) {
        owners.set(normalized, { index, id: sliceId });
      }
    }
  });

  return {
    ok: errors.length === 0,
    valid: errors.length === 0,
    errors,
    warnings,
    slice_count: slices.length,
  };
}

function normalizeHealth(health) {
  const entries = new Map();
  let listMode = false;
  if (health == null) return { entries, listMode };
  if (health instanceof Set) {
    listMode = true;
    for (const name of health) entries.set(String(name).toLowerCase(), true);
    return { entries, listMode };
  }
  if (Array.isArray(health)) {
    listMode = true;
    for (const item of health) {
      if (typeof item === 'string') {
        entries.set(item.toLowerCase(), true);
      } else if (item && typeof item === 'object') {
        const name = item.name ?? item.harness ?? item.id;
        if (typeof name === 'string') {
          const status = String(item.status ?? '').toLowerCase();
          const healthy = (item.healthy ?? item.ok ?? item.available ?? item.enabled) !== false
            && item.disabled !== true
            && !['down', 'unhealthy', 'unavailable', 'offline', 'disabled', 'paused', 'locked'].includes(status);
          entries.set(name.toLowerCase(), healthy);
        }
      }
    }
    return { entries, listMode };
  }
  if (typeof health === 'object') {
    const nested = health.harnesses ?? health.statuses;
    if (nested != null) return normalizeHealth(nested);
    if (Array.isArray(health.healthy)) {
      const listed = normalizeHealth(health.healthy);
      return { entries: listed.entries, listMode: true };
    }
    for (const [name, value] of Object.entries(health)) {
      if (typeof value === 'boolean') {
        entries.set(name.toLowerCase(), value);
      } else if (typeof value === 'string') {
        entries.set(name.toLowerCase(), !['down', 'unhealthy', 'unavailable', 'offline', 'disabled', 'paused', 'locked', 'false', '0'].includes(value.toLowerCase()));
      } else if (value && typeof value === 'object') {
        const status = String(value.status ?? value.state ?? '').toLowerCase();
        const flag = value.healthy ?? value.ok ?? value.available ?? value.enabled;
        entries.set(
          name.toLowerCase(),
          flag !== false
            && value.disabled !== true
            && value.available !== false
            && !['down', 'unhealthy', 'unavailable', 'offline', 'disabled', 'paused', 'locked'].includes(status),
        );
      }
    }
  }
  return { entries, listMode };
}

function isHarnessHealthy(healthState, name) {
  const key = name.toLowerCase();
  if (healthState.entries.has(key)) return healthState.entries.get(key);
  return !healthState.listMode;
}

export function routeSliceToHarness(slice, health = null, startIndex = 0) {
  const healthState = normalizeHealth(health);
  const requested = getSliceHarnesses(slice).map((name) => name.toLowerCase());
  const sliceId = getSliceId(slice, 0);

  for (const name of requested) {
    if (Object.hasOwn(FORBIDDEN_HARNESSES, name)) {
      throw new Error(`slice "${sliceId}": harness "${name}" is rejected (${FORBIDDEN_HARNESSES[name]})`);
    }
  }

  let harness = null;
  const preferred = requested[0] ?? null;
  if (preferred === 'codex' && isHarnessHealthy(healthState, 'codex')) {
    const { model, reasoning } = getCodexConfig(slice);
    const normalizedModel = (model ?? CODEX_MAX_MODEL).toLowerCase();
    if (!isCodexModelAllowed(normalizedModel)) {
      throw new Error(`slice "${sliceId}": Codex model "${model}" exceeds ceiling (<= ${CODEX_MAX_MODEL})`);
    }
    const normalizedReasoning = (reasoning ?? 'low').toLowerCase();
    if (!CODEX_ALLOWED_REASONING.has(normalizedReasoning)) {
      throw new Error(`slice "${sliceId}": Codex reasoning "${reasoning}" exceeds ceiling (<= medium, prefer low)`);
    }
    harness = 'codex';
    return {
      ok: true,
      slice_id: sliceId,
      harness,
      reason: 'preferred_healthy',
      cost_tier: 'codex-capped',
      model: normalizedModel,
      reasoning_effort: 'low',
      files: getSliceFiles(slice),
      dry_run: true,
    };
  }

  if (preferred && DOLLAR_ZERO_HARNESSES.includes(preferred) && isHarnessHealthy(healthState, preferred)) {
    harness = preferred;
  } else {
    const healthy = DOLLAR_ZERO_HARNESSES.filter((name) => isHarnessHealthy(healthState, name));
    if (!healthy.length) throw new Error(`No healthy $0 harness available for slice "${sliceId}"`);
    const explicitlyHealthy = healthy.filter((name) => healthState.entries.get(name) === true);
    const implicitlyHealthy = healthy.filter((name) => !healthState.entries.has(name));
    const ordered = [...explicitlyHealthy, ...implicitlyHealthy];
    const offset = Number.isInteger(startIndex) && startIndex > 0 ? startIndex : 0;
    harness = ordered[offset % ordered.length];
  }

  return {
    ok: true,
    slice_id: sliceId,
    harness,
    reason: preferred === harness ? 'preferred_healthy' : 'healthy_dollar_zero_route',
    cost_tier: '$0',
    model: harness === 'codex' ? CODEX_MAX_MODEL : null,
    reasoning_effort: harness === 'codex' ? 'low' : null,
    files: getSliceFiles(slice),
    dry_run: true,
  };
}

function runSelfTest() {
  let checked = 0;
  const checks = [];
  const expect = (name, condition) => {
    checked += 1;
    if (!condition) throw new Error(`self-test failed: ${name}`);
    checks.push(name);
  };

  const valid = {
    slices: [
      { id: 'one', files: ['src/a.mjs', 'test/a.test.mjs'], harness: 'opencode' },
      { id: 'two', files: ['src/b.mjs'], harness: 'claude-free' },
    ],
  };
  const validResult = validateOrchestrationPlan(valid);
  expect('valid plan accepted', validResult.ok && validResult.errors.length === 0);

  const overlap = validateOrchestrationPlan({
    slices: [
      { id: 'left', files: ['src/shared.mjs'] },
      { id: 'right', files: ['src\\shared.mjs'] },
    ],
  });
  expect('overlapping ownership rejected', !overlap.ok && overlap.errors.some((e) => /overlapping file ownership/i.test(e)));

  const cPath = validateOrchestrationPlan({
    slices: [{ id: 'bad-drive', files: ['C:\\Users\\owner\\secret.mjs'] }],
  });
  expect('C:\\ path rejected', !cPath.ok && cPath.errors.some((e) => /C:\\/i.test(e) || /forbidden c:/i.test(e)));

  const muse = validateOrchestrationPlan({
    slices: [{ id: 'm', files: ['src/m.mjs'], harness: 'muse' }],
  });
  expect('muse rejected (paused_by_owner)', !muse.ok && muse.errors.some((e) => /paused_by_owner/i.test(e)));

  const hex = validateOrchestrationPlan({
    slices: [{ id: 'h', files: ['src/h.mjs'], harness: 'hex' }],
  });
  expect('hex rejected (temp_mic_locked)', !hex.ok && hex.errors.some((e) => /temp_mic_locked/i.test(e)));

  const codexHighModel = validateOrchestrationPlan({
    slices: [{ id: 'c1', files: ['src/c1.mjs'], harness: 'codex', model: 'gpt-6-ultra', reasoning_effort: 'low' }],
  });
  expect('codex model ceiling enforced', !codexHighModel.ok && codexHighModel.errors.some((e) => /exceeds ceiling/i.test(e)));

  const codexHighReasoning = validateOrchestrationPlan({
    slices: [{ id: 'c2', files: ['src/c2.mjs'], harness: 'codex', model: 'gpt-6-luna', reasoning_effort: 'high' }],
  });
  expect('codex reasoning ceiling enforced', !codexHighReasoning.ok && codexHighReasoning.errors.some((e) => /reasoning/i.test(e)));

  const codexMedium = validateOrchestrationPlan({
    slices: [{ id: 'c3', files: ['src/c3.mjs'], harness: 'codex', model: 'gpt-6-luna', reasoning_effort: 'medium' }],
  });
  expect('codex medium allowed with low preference warning', codexMedium.ok && codexMedium.warnings.some((w) => /low/i.test(w)));

  const codexLow = validateOrchestrationPlan({
    slices: [{ id: 'c4', files: ['src/c4.mjs'], harness: 'codex', model: 'gpt-6-luna', reasoning_effort: 'low' }],
  });
  expect('codex gpt-6-luna low accepted', codexLow.ok);

  const preferredRoute = routeSliceToHarness({ id: 'r1', files: ['src/r1.mjs'], harness: 'opencode' }, {
    opencode: true,
    'claude-free': true,
  });
  expect('preferred healthy $0 harness routes', preferredRoute.harness === 'opencode' && preferredRoute.cost_tier === '$0');

  const fallbackRoute = routeSliceToHarness({ id: 'r2', files: ['src/r2.mjs'], harness: 'opencode' }, {
    opencode: { healthy: false, status: 'down' },
    'claude-free': { healthy: true },
  });
  expect('unhealthy preferred harness falls back to healthy $0 harness', fallbackRoute.harness === 'claude-free');

  const arrayHealthRoute = routeSliceToHarness({ id: 'r3', files: ['src/r3.mjs'] }, ['goose']);
  expect('array health list restricted to healthy harnesses', arrayHealthRoute.harness === 'goose');

  let allDownThrew = false;
  try {
    routeSliceToHarness({ id: 'r4', files: ['src/r4.mjs'] }, {
      opencode: false,
      'claude-free': false,
      goose: false,
      dsh: false,
      freefall: false,
    });
  } catch (err) {
    allDownThrew = /No healthy \$0 harness/.test(err?.message ?? '');
  }
  expect('all-down health fails closed', allDownThrew);

  return { ok: true, checked, checks };
}

function parseArgs(argv) {
  const args = { selfTest: false, plan: null };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === '--self-test') {
      args.selfTest = true;
    } else if (item === '--plan') {
      args.plan = argv[i + 1] ?? null;
      i += 1;
      if (!args.plan) throw new Error('--plan requires a JSON path');
    } else if (item.startsWith('--plan=')) {
      args.plan = item.slice('--plan='.length);
      if (!args.plan) throw new Error('--plan requires a JSON path');
    } else {
      throw new Error(`Unknown argument: ${item}`);
    }
  }
  return args;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.selfTest) {
      const result = runSelfTest();
      process.stdout.write(`${JSON.stringify(result)}\n`);
      process.exit(0);
    }
    if (args.plan) {
      const plan = JSON.parse(fs.readFileSync(path.resolve(args.plan), 'utf8'));
      const validation = validateOrchestrationPlan(plan);
      if (!validation.ok) {
        process.stdout.write(`${JSON.stringify({ ok: false, errors: validation.errors, warnings: validation.warnings })}\n`);
        process.exit(1);
      }
      const slices = Array.isArray(plan) ? plan : (plan.slices ?? plan.tasks ?? plan.work_slices);
      const health = plan.harness_health ?? plan.health ?? plan.harnessHealth ?? null;
      const assignments = slices.map((slice, index) => routeSliceToHarness(slice, health, index));
      process.stdout.write(`${JSON.stringify({
        ok: true,
        dry_run: true,
        checked: validation.slice_count,
        warnings: validation.warnings,
        assignments,
      })}\n`);
      process.exit(0);
    }
    throw new Error('Usage: node scripts/auto-orchestrate.mjs --self-test | --plan <jsonPath>');
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: err?.message ?? String(err) })}\n`);
    process.exit(1);
  }
}
