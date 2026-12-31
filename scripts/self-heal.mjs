#!/usr/bin/env node
import { assertPublicUrl, readBoundedJsonBody } from '../src/security.mjs'; // round14 capped bridge body
import { spawnSync } from 'node:child_process';
import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_LOCK_TTL_MS,
  buildBridgeStatusRequest,
  classifyDaemonHealth,
  classifyFreeLlmApiHealth,
  inspectActiveLocks,
  normalizeBridgeDaemonStatus,
  runSelfHeal,
} from './lib/self-heal-controller.mjs';
import { lintSkillsDirectory } from './bridge-doctor.mjs';
import { sanitizeProviderError } from '../local/lib/resilience.mjs';
import { readDaemonSecret, readVaultSecret } from './lib/vault-secret.mjs';
import { withFileMutex } from './lib/live-sync-mutex.mjs';

import { resolveWorkspaceRoot } from '../local/lib/job-sandbox.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEGACY_WINDOWS_ROOT = 'E:\\AI-Workspace';
function resolveSafeWorkspaceRoot(env = process.env) {
  return resolveWorkspaceRoot(undefined, { platform: process.platform, env, repoRoot });
}
let workspaceRoot;
try {
  workspaceRoot = resolveSafeWorkspaceRoot(process.env);
} catch {
  workspaceRoot = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'AI-Bridge-Workspace')
    : path.join(os.homedir(), 'ai-workspace');
}
const requiredDirs = ['logs', 'state', 'tmp', 'worktrees', 'backups', 'models', 'chemeng-runs', 'outputs'];
const taskName = 'AI-Agent-Bridge-Daemon';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function safeChildEnv() {
  const env = {};
  // Proxy/CA vars are forwarded so nested gates (drift live-endpoint checks)
  // keep working behind a corporate/sandbox egress proxy; unset in plain CI.
  for (const key of ['PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'COMSPEC', 'GITHUB_BASE_REF', 'GITHUB_BASE_SHA', 'GITHUB_EVENT_BEFORE', 'GITHUB_SHA', 'GITHUB_REF', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const pathVal = process.env.PATH ?? process.env.Path;
  if (pathVal) env.PATH = pathVal;
  env.TEMP = path.join(workspaceRoot, 'tmp');
  env.TMP = path.join(workspaceRoot, 'tmp');
  env.AI_BRIDGE_WORKSPACE = workspaceRoot;
  if (process.platform === 'win32') {
    env.CODEX_HOME = path.join(workspaceRoot, 'codex-home');
    env.RTK_DB_PATH = path.join(workspaceRoot, 'state', 'rtk.db');
    env.RTK_CONFIG_DIR = path.join(workspaceRoot, 'config', 'rtk');
    env.UV_TOOL_DIR = path.join(workspaceRoot, 'uv-tools');
    env.npm_config_prefix = path.join(workspaceRoot, 'npm-global');
    env.npm_config_cache = path.join(workspaceRoot, 'npm-cache');
  }
  env.CI = 'true';
  env.AI_BRIDGE_SELF_HEAL_NESTED = '1';
  env.BRIDGE_SELF_HEAL_DEPTH = String(Number(process.env.BRIDGE_SELF_HEAL_DEPTH || 0) + 1);
  return env;
}

function command(name, args, timeout = 120_000) {
  const result = spawnSync(name, args, {
    cwd: repoRoot,
    env: safeChildEnv(),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout,
    maxBuffer: 3 * 1024 * 1024,
  });
  const ok = result.status === 0 && !result.error;
  const rawErr = result.stderr || result.error?.message || '';
  const failLine = ok ? '' : String(result.stdout || '').split(/\r?\n/).find((l) => /^✖ |^not ok /.test(l)) || '';
  const detail = ok ? '' : sanitizeProviderError(rawErr || failLine || 'command_failed', [], 240).split(/\r?\n/)[0];
  return { ok, exit_code: result.status ?? null, detail };
}

function powershell(script, timeout = 15_000) {
  const exe = process.env.PWSH_EXE || (process.platform === 'win32' ? 'powershell.exe' : 'pwsh');
  const result = spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    cwd: repoRoot, env: safeChildEnv(), encoding: 'utf8', shell: false, windowsHide: true, timeout, maxBuffer: 32 * 1024,
  });
  return result.status === 0 && !result.error ? (result.stdout || '').trim() : null;
}

async function getDaemonTaskState() {
  if (process.platform !== 'win32') return 'NOT_APPLICABLE';
  const state = powershell(`$t=Get-ScheduledTask -TaskName '${taskName}' -ErrorAction SilentlyContinue; if($null -eq $t){'NOT_REGISTERED'}else{[string]$t.State}`);
  return state || 'UNKNOWN';
}

const SELF_HEAL_MCP_TOKEN_NAMES = ['BRIDGE_INTERNAL_MCP_TOKEN', 'BRIDGE_DAEMON_TOKEN'];

export function resolveBridgeMcpSecret({
  env = process.env,
  platform = process.platform,
  readVaultSecretImpl = readVaultSecret,
  readDaemonSecretImpl,
  allowMasterFallback = env?.BRIDGE_ALLOW_MASTER_MCP === '1',
} = {}) {
  // N133: BRIDGE_INTERNAL_MCP_TOKEN strictly first, then BRIDGE_DAEMON_TOKEN.
  // BRIDGE_MASTER_TOKEN is never used by read-only self-heal unless explicitly opted in.
  const tokenNames = allowMasterFallback ? [...SELF_HEAL_MCP_TOKEN_NAMES, 'BRIDGE_MASTER_TOKEN'] : SELF_HEAL_MCP_TOKEN_NAMES;
  for (const name of tokenNames) {
    const configured = env?.[name];
    if (typeof configured === 'string' && configured.trim()) return configured.trim();
  }
  if (env?.BRIDGE_AUTO_DPAPI !== '0') {
    for (const name of tokenNames) {
      try {
        const val = readVaultSecretImpl(name, { env, platform });
        if (typeof val === 'string' && val.trim()) return val.trim();
      } catch {}
    }
  }
  return readDaemonSecretImpl ? readDaemonSecretImpl({ env, platform }) : readDaemonSecret({ env, platform });
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function validateBridgeEndpointUrl(rawUrl, label = 'BRIDGE_WORKER_URL') {
  const trimmed = String(rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain embedded credentials`);
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLoopbackHttp) {
    throw new Error(`${label} must use https: or strict loopback http://`);
  }
  if (isHttps && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    assertPublicUrl(trimmed);
  }
  return trimmed;
}

function resolveBridgeBaseUrl(env = process.env) {
  return validateBridgeEndpointUrl(env?.BRIDGE_WORKER_URL || env?.BRIDGE_URL || '', 'BRIDGE_WORKER_URL');
}

export async function probeBridgeDaemonStatus({
  platform = process.platform,
  env = process.env,
  fetchImpl = globalThis.fetch,
  readVaultSecretImpl = readVaultSecret,
  readDaemonSecretImpl,
} = {}) {
  if (platform !== 'win32') return { ok: true, skipped: true };
  let baseUrl;
  try {
    baseUrl = resolveBridgeBaseUrl(env);
  } catch {
    return { ok: false, reason: 'invalid_bridge_url' };
  }
  if (!baseUrl) return { ok: false, reason: 'missing_bridge_url' };
  let secret;
  try { secret = resolveBridgeMcpSecret({ env, platform, readVaultSecretImpl, readDaemonSecretImpl }); } // N133 + Phase 3 scoped MCP/master/daemon surface
  catch { return { ok: false, reason: 'dpapi_secret_unavailable' }; }
  try {
    const response = await fetchImpl(`${baseUrl}/mcp`, {
      ...buildBridgeStatusRequest(secret),
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return { ok: false, reason: `mcp_http_${response.status}` };
    const rpc = await readBoundedJsonBody(response, 262144) /* round14 was unbounded */;
    const text = rpc?.result?.content?.find(item => item?.type === 'text')?.text;
    const status = typeof text === 'string' ? JSON.parse(text) : null;
    const normalizedStatus = normalizeBridgeDaemonStatus(status);
    if (!normalizedStatus) return { ok: false, reason: 'mcp_status_shape_invalid' };
    return { ok: true, status: normalizedStatus };
  } catch { return { ok: false, reason: 'mcp_status_unavailable' }; }
  finally { secret = ''; }
}

async function probeHttp(pathname) {
  let baseUrl;
  try {
    baseUrl = resolveBridgeBaseUrl(process.env);
  } catch {
    return { ok: false, status: 'invalid_bridge_url' };
  }
  if (!baseUrl) return { ok: false, status: 'missing_bridge_url' };
  try {
    const response = await fetch(`${baseUrl}${pathname}`, { signal: AbortSignal.timeout(8000), redirect: 'error' });
    if (!response.ok) return { ok: false, status: response.status };
    if (pathname === '/health') {
      const body = await readBoundedJsonBody(response, 262144) /* round14 was unbounded */;
      return { ok: body?.ok === true && body?.budget === '$0', status: response.status };
    }
    const body = await readBoundedJsonBody(response, 262144) /* round14 was unbounded */;
    return { ok: pathname.endsWith('agent-card.json') ? body?.name === 'AI-Agent-Bridge' : true, status: response.status };
  } catch { return { ok: false, status: 'offline' }; }
}

export function resolveActiveLocksPath(baseRepo = repoRoot) {
  const localLocks = path.join(baseRepo, '.agents', 'ACTIVE_LOCKS.json');
  const common = spawnSync('git', ['-C', baseRepo, 'rev-parse', '--git-common-dir'], {
    encoding: 'utf8', shell: false, windowsHide: true, timeout: 5000,
  });
  if (common.status === 0 && common.stdout.trim()) {
    const commonDir = path.resolve(baseRepo, common.stdout.trim());
    const primaryRepo = path.basename(commonDir).toLowerCase() === '.git' ? path.dirname(commonDir) : null;
    if (primaryRepo && primaryRepo !== path.resolve(baseRepo)) {
      return { localLocks, sharedLocks: path.join(primaryRepo, '.agents', 'ACTIVE_LOCKS.json') };
    }
  }
  return { localLocks, sharedLocks: null };
}

async function pickExistingLocksPath(locksPath) {
  if (locksPath) return locksPath;
  const { localLocks, sharedLocks } = resolveActiveLocksPath(repoRoot);
  if (await access(localLocks).then(() => true).catch(() => false)) return localLocks;
  if (sharedLocks && await access(sharedLocks).then(() => true).catch(() => false)) return sharedLocks;
  return localLocks;
}

export async function probeFreeLlmApiHealth({ url = 'http://127.0.0.1:3131/health', fetchImpl = globalThis.fetch, timeoutMs = 2500 } = {}) {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    return { ok: response.ok, status: response.status };
  } catch {
    return { ok: false, status: 'offline' };
  }
}

export async function collectLocalMaintenanceChecks({
  skillsDir = path.join(repoRoot, '.agents', 'skills'),
  locksPath = null,
  nowMs = Date.now(),
  lockTtlMs = DEFAULT_LOCK_TTL_MS,
  checkFreeLlmApi = true,
  fetchImpl = globalThis.fetch,
  freeLlmApiHealthUrl = 'http://127.0.0.1:3131/health',
  freeLlmApiScriptPath = path.join(repoRoot, 'scripts', 'start-freellmapi-dpapi.ps1'),
  allowFreeLlmApiRestart = (!process.env.NODE_TEST_CONTEXT && process.env.CI !== 'true' && process.env.AI_BRIDGE_SELF_HEAL_ALLOW_DAEMON_SPAWN !== '0'),
  platform = process.platform,
} = {}) {
  const failures = [];
  const warnings = [];

  const skillsLint = await lintSkillsDirectory(skillsDir);
  for (const item of skillsLint.items) {
    for (const warning of item.warnings) {
      warnings.push({ id: 'skill_lint_warning', skill: item.skill, detail: `${item.skill}: ${warning}` });
    }
    for (const error of item.errors) {
      warnings.push({ id: 'skill_lint_error', skill: item.skill, detail: `${item.skill}: ${error}` });
    }
  }

  const targetLocksPath = await pickExistingLocksPath(locksPath);
  let activeLocksData = { path: targetLocksPath, exists: false, total: 0, active: 0, stale: 0 };
  const rawLocks = await readFile(targetLocksPath, 'utf8').catch(err => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
  if (rawLocks !== null) {
    const inspection = inspectActiveLocks(rawLocks, { nowMs, ttlMs: lockTtlMs });
    if (!inspection.valid) {
      failures.push({ id: 'active_locks_corrupt', repairable: false, detail: `ACTIVE_LOCKS.json invalid (${inspection.error})` });
      activeLocksData = { path: targetLocksPath, exists: true, valid: false, error: inspection.error };
    } else {
      activeLocksData = {
        path: targetLocksPath,
        exists: true,
        valid: true,
        total: inspection.totalCount,
        active: inspection.activeCount,
        stale: inspection.staleCount,
      };
      if (inspection.staleCount > 0) {
        failures.push({
          id: 'stale_active_locks',
          repairable: true,
          detail: `${inspection.staleCount} stale ACTIVE_LOCKS.json entry/entries expired`,
        });
      }
    }
  }

  let freellmapiData = { skipped: !checkFreeLlmApi, url: freeLlmApiHealthUrl };
  if (checkFreeLlmApi) {
    const probe = await probeFreeLlmApiHealth({ url: freeLlmApiHealthUrl, fetchImpl });
    const scriptExists = await access(freeLlmApiScriptPath).then(() => true).catch(() => false);
    const classified = classifyFreeLlmApiHealth({
      healthy: probe.ok,
      status: probe.status,
      scriptExists,
      canRestart: allowFreeLlmApiRestart && platform === 'win32',
    });
    if (classified) failures.push(classified);
    freellmapiData = { ok: probe.ok, status: probe.status, url: freeLlmApiHealthUrl, script_exists: scriptExists };
  }

  return {
    failures,
    warnings,
    data: {
      skills_lint: {
        exists: skillsLint.exists,
        total: skillsLint.total,
        passed: skillsLint.passed,
        warnings: skillsLint.warnings,
        errors: skillsLint.errors,
        ok: skillsLint.ok,
        skills: skillsLint.items.map(item => ({
          skill: item.skill,
          status: item.status,
          descriptionLength: item.descriptionLength,
          bodyLines: item.bodyLines,
          warnings: item.warnings,
          errors: item.errors,
        })),
      },
      active_locks: activeLocksData,
      freellmapi: freellmapiData,
    },
  };
}

export async function pruneStaleActiveLocks({ locksPath = null, nowMs = Date.now(), ttlMs = DEFAULT_LOCK_TTL_MS } = {}) {
  const targetPath = await pickExistingLocksPath(locksPath);
  const exists = await access(targetPath).then(() => true).catch(() => false);
  if (!exists) return { ok: true, skipped: true, reason: 'missing', pruned: 0, active: 0 };

  return withReportLock(`${targetPath}.lock`, async () => {
    const raw = await readFile(targetPath, 'utf8').catch(err => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
    if (raw === null) return { ok: true, skipped: true, reason: 'missing', pruned: 0, active: 0 };
    const inspection = inspectActiveLocks(raw, { nowMs, ttlMs });
    if (!inspection.valid) return { ok: false, reason: inspection.error, pruned: 0 };
    if (inspection.staleCount === 0) return { ok: true, pruned: 0, active: inspection.activeCount, changed: false };

    const nextPayload = inspection.isArrayWrapper
      ? inspection.kept
      : { ...inspection.parsed, updated_at: new Date(nowMs).toISOString(), locks: inspection.kept };
    await writeAtomicJson(targetPath, nextPayload);
    return { ok: true, pruned: inspection.staleCount, active: inspection.activeCount, changed: true };
  });
}

export async function restartFreeLlmApi({
  scriptPath = path.join(repoRoot, 'scripts', 'start-freellmapi-dpapi.ps1'),
  allowRestart = (!process.env.NODE_TEST_CONTEXT && process.env.CI !== 'true' && process.env.AI_BRIDGE_SELF_HEAL_ALLOW_DAEMON_SPAWN !== '0'),
  platform = process.platform,
  runPowershellFile = null,
  fetchImpl = globalThis.fetch,
  healthUrl = 'http://127.0.0.1:3131/health',
} = {}) {
  if (platform !== 'win32') return { ok: false, reason: 'windows_only' };
  const scriptExists = await access(scriptPath).then(() => true).catch(() => false);
  if (!scriptExists) return { ok: false, reason: 'start_script_missing' };
  if (!allowRestart) return { ok: false, reason: 'restart_disabled_in_env' };

  const runner = runPowershellFile ?? (file => {
    const exe = process.env.PWSH_EXE || 'powershell.exe';
    const res = spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, '-Detached'], {
      cwd: repoRoot,
      env: safeChildEnv(),
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 64 * 1024,
    });
    return { ok: res.status === 0 && !res.error };
  });

  const started = await runner(scriptPath);
  if (!started?.ok) return { ok: false, reason: started?.reason || 'freellmapi_restart_failed' };
  const probe = await probeFreeLlmApiHealth({ url: healthUrl, fetchImpl });
  return probe.ok ? { ok: true } : { ok: false, reason: 'freellmapi_health_timeout' };
}

export const LIGHT_CF_MCP_INTERVAL_MS = 2 * 60 * 60 * 1000;

export function shouldSkipMcpProbeInLightCf({
  lightCf = false,
  ci = false,
  platform = process.platform,
  daemonLockPidAlive = false,
  healthOk = false,
  lastMcpCheckedAtMs = null,
  nowMs = Date.now(),
  minIntervalMs = LIGHT_CF_MCP_INTERVAL_MS,
} = {}) {
  if (!lightCf || ci || platform !== 'win32') return false;
  if (!daemonLockPidAlive || !healthOk) return false;
  if (typeof lastMcpCheckedAtMs !== 'number' || !Number.isFinite(lastMcpCheckedAtMs) || lastMcpCheckedAtMs <= 0) {
    return false;
  }
  const elapsed = nowMs - lastMcpCheckedAtMs;
  return elapsed >= 0 && elapsed < minIntervalMs;
}

async function isDaemonLockPidAlive(lockPath = path.join(workspaceRoot, 'state', 'daemon.lock')) {
  const raw = await readFile(lockPath, 'utf8').catch(() => '');
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return false;
  const pid = Number(trimmed);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function readLastMcpCheckedAtMs(statePath = path.join(workspaceRoot, 'state', 'self-heal-last-mcp.json')) {
  const raw = await readFile(statePath, 'utf8').catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const ts = parsed?.checked_at_ms;
    return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? ts : null;
  } catch {
    return null;
  }
}

async function writeLastMcpCheckedAtMs(checkedAtMs, statePath = path.join(workspaceRoot, 'state', 'self-heal-last-mcp.json')) {
  await writeAtomicJson(statePath, { checked_at_ms: checkedAtMs }).catch(() => {});
}

async function collectFailures({ ci = process.env.CI === 'true', lightCf = false } = {}) {
  const failures = [];
  if (!ci) {
    const dirsMissing = [];
    for (const name of requiredDirs) {
      try { await access(path.join(workspaceRoot, name)); } catch { dirsMissing.push(name); }
    }
    if (dirsMissing.length) failures.push({ id: 'workspace_dirs', repairable: true, detail: `${dirsMissing.length} E workspace directory/directories missing` });
  }

  const maintenance = await collectLocalMaintenanceChecks({ checkFreeLlmApi: !ci });
  failures.push(...maintenance.failures);

  const daemonState = await getDaemonTaskState();
  if (daemonState === 'NOT_REGISTERED' || daemonState === 'Disabled' || daemonState === 'UNKNOWN') {
    failures.push({ id: 'daemon_unavailable', repairable: false, detail: `scheduled daemon state: ${daemonState}` });
  }
  const hasBridgeUrl = Boolean(resolveBridgeBaseUrl(process.env));
  const skipRemoteProbesCi = ci && !hasBridgeUrl;

  const probeWithRetry = async pathname => {
    let result;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      result = await probeHttp(pathname);
      if (result.ok) break;
      if (attempt < 2) await delay(500 * (attempt + 1));
    }
    return result;
  };

  let healthResult = null;
  let daemonLockPidAlive = false;
  let mcpProbeSkippedLightCf = false;
  let bridgeDaemon;
  if (skipRemoteProbesCi) {
    bridgeDaemon = { ok: true, skipped: true, reason: 'missing_bridge_url_ci' };
  } else if (lightCf && !ci && process.platform === 'win32') {
    daemonLockPidAlive = await isDaemonLockPidAlive();
    healthResult = await probeWithRetry('/health');
    const lastMcpCheckedAtMs = await readLastMcpCheckedAtMs();
    if (shouldSkipMcpProbeInLightCf({
      lightCf, ci, platform: process.platform, daemonLockPidAlive,
      healthOk: Boolean(healthResult?.ok), lastMcpCheckedAtMs, nowMs: Date.now(),
    })) {
      mcpProbeSkippedLightCf = true;
      bridgeDaemon = { ok: true, skipped: true, reason: 'light_cf_recent_mcp' };
    } else {
      bridgeDaemon = await probeBridgeDaemonStatus();
      if (bridgeDaemon.ok && !bridgeDaemon.skipped) await writeLastMcpCheckedAtMs(Date.now());
    }
  } else {
    bridgeDaemon = await probeBridgeDaemonStatus();
  }
  if (!bridgeDaemon.ok) failures.push({ id: 'bridge_mcp_unavailable', repairable: false, detail: `authenticated bridge status unavailable (${bridgeDaemon.reason})` });
  else if (!bridgeDaemon.skipped) {
    const disconnected = classifyDaemonHealth(daemonState, bridgeDaemon.status);
    if (disconnected) failures.push(disconnected);
  }

  let liveProbes = { skipped: false };
  if (skipRemoteProbesCi) {
    liveProbes = { skipped: true, status: 'skipped', reason: 'missing_bridge_url_ci' };
  } else {
    for (const pathname of ['/health', '/.well-known/agent-card.json']) {
      const result = (pathname === '/health' && healthResult !== null)
        ? healthResult
        : await probeWithRetry(pathname);
      if (!result?.ok) failures.push({ id: `live_${pathname.includes('health') ? 'health' : 'agent_card'}`, repairable: false, detail: `live probe ${pathname}: ${result?.status ?? 'unknown'}` });
    }
  }

  const skipNestedTests = Number(process.env.BRIDGE_SELF_HEAL_DEPTH || 0) >= 1 || Boolean(process.env.NODE_TEST_CONTEXT);
  const gates = [
    ...(!skipNestedTests ? [['tests', ['--test'], 180_000]] : []),
    ['evals', ['evals/run-zero-cost-evals.mjs'], 90_000],
    ['mcp_gateway', ['scripts/mcp-dynamic-gateway.mjs', '--self-test'], 30_000],
    ['doctor', ['scripts/bridge-doctor.mjs', '--lint'], 30_000],
    ['drift_guardian', ['scripts/drift-guardian.mjs', '--harness=ci', '--mode=ci'], 60_000],
  ];
  for (const [id, args, timeout] of gates) {
    const result = command(process.execPath, args, timeout);
    if (!result.ok) failures.push({ id, repairable: false, detail: `${id} command failed (${result.exit_code ?? 'timeout'})${result.detail ? `: ${result.detail}` : ''}` });
  }

  if (!ci) {
    let gitleaksPath = 'gitleaks';
    let gitleaksExists = true;
    if (process.platform === 'win32') {
      const workspaceGitleaks = path.join(workspaceRoot, 'bin', 'gitleaks.exe');
      const fallbackGitleaks = path.join(LEGACY_WINDOWS_ROOT, 'bin', 'gitleaks.exe');
      if (await access(workspaceGitleaks).then(() => true).catch(() => false)) {
        gitleaksPath = workspaceGitleaks;
      } else if (await access(fallbackGitleaks).then(() => true).catch(() => false)) {
        gitleaksPath = fallbackGitleaks;
      } else {
        gitleaksPath = workspaceGitleaks;
        gitleaksExists = false;
      }
    }
    if (!gitleaksExists) failures.push({ id: 'gitleaks_missing', repairable: false, detail: 'gitleaks binary is not installed in the required workspace location' });
    else {
      const result = command(gitleaksPath, ['detect', '--source', repoRoot, '--log-opts=--all', '--no-banner', '--exit-code', '1'], 60_000);
      if (!result.ok) failures.push({ id: 'secret_scan', repairable: false, detail: 'gitleaks scan failed; inspect locally without exposing matches' });
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    warnings: maintenance.warnings,
    data: {
      daemon_task_state: daemonState,
      bridge_daemons_connected: bridgeDaemon.status?.daemons_connected ?? null,
      control_mode: bridgeDaemon.status?.control_mode ?? null,
      live_probes: liveProbes,
      ...(mcpProbeSkippedLightCf ? { mcp_probe_skipped_light_cf: true, daemon_lock_pid_alive: true } : {}),
      ...(lightCf && !mcpProbeSkippedLightCf && !ci && process.platform === 'win32' ? { daemon_lock_pid_alive: daemonLockPidAlive } : {}),
      ...(skipNestedTests ? { tests_skipped_nested: true } : {}),
      ...maintenance.data,
    },
  };
}

async function createWorkspaceDirs() {
  for (const name of requiredDirs) await mkdir(path.join(workspaceRoot, name), { recursive: true });
  return { ok: true };
}

async function restartDaemonTask() {
  if (process.platform !== 'win32') return { ok: false, reason: 'windows_task_scheduler_only' };
  const output = powershell(`$t=Get-ScheduledTask -TaskName '${taskName}' -ErrorAction SilentlyContinue; if($null -eq $t){exit 3}; if($t.State -eq 'Disabled'){exit 4}; Start-ScheduledTask -TaskName '${taskName}'; for($i=0;$i -lt 12;$i++){ Start-Sleep -Milliseconds 500; $t=Get-ScheduledTask -TaskName '${taskName}'; if($t.State -eq 'Running'){break} }; [string]$t.State`);
  if (output !== 'Running') return { ok: false, reason: 'task_did_not_start' };
  const deadline = Date.now() + 6000;
  let status;
  do {
    status = await probeBridgeDaemonStatus();
    if (status.ok && (status.status?.daemons_connected ?? 0) > 0) return { ok: true };
    await delay(500);
  } while (Date.now() < deadline);
  return { ok: false, reason: 'daemon_reconnect_timeout' };
}

export async function withReportLock(lockPath, fn, timeoutMs = 15_000) {
  return withFileMutex(lockPath, fn, { harness: 'self-heal', deadlineMs: timeoutMs });
}

async function writeAtomicJson(targetPath, payload) {
  const dir = path.dirname(targetPath);
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    for (let attempt = 0; ; attempt += 1) {
      try { await rename(tmpPath, targetPath); break; }
      catch (err) {
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code) || attempt >= 3) throw err;
        await delay(40 * (attempt + 1));
      }
    }
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function writeAtomicReport(reportPath, report) {
  return withReportLock(`${reportPath}.lock`, () => writeAtomicJson(reportPath, report));
}

function parseArgs(argv) {
  let mode = argv.includes('--repair') ? 'repair' : 'check';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--mode' && argv[i + 1]) { mode = argv[i + 1]; i += 1; }
    else if (argv[i].startsWith('--mode=')) mode = argv[i].slice('--mode='.length);
  }
  return {
    mode,
    json: argv.includes('--json'),
    ci: argv.includes('--ci') || process.env.CI === 'true',
    lightCf: argv.includes('--light-cf'),
    help: argv.includes('--help') || argv.includes('-h'),
  };
}

export async function runSelfHealCommand({ mode = 'check', json = false, ci = process.env.CI === 'true', lightCf = false, help = false } = {}) {
  if (help) {
    process.stdout.write('Usage: node scripts/self-heal.mjs [--mode=check|repair] [--json] [--ci] [--light-cf]\n');
    return { status: 'help', failures: [], actions: [] };
  }
  workspaceRoot = resolveSafeWorkspaceRoot(process.env);
  await mkdir(path.join(workspaceRoot, 'logs', 'self-heal'), { recursive: true });
  await mkdir(path.join(workspaceRoot, 'tmp'), { recursive: true });
  const result = await runSelfHeal({
    mode,
    maxAttempts: 2,
    probe: () => collectFailures({ ci, lightCf }),
    repairs: {
      workspace_dirs: createWorkspaceDirs,
      daemon_stopped: restartDaemonTask,
      stale_active_locks: () => pruneStaleActiveLocks(),
      freellmapi_stopped: () => restartFreeLlmApi(),
    },
  });
  const warnings = result.warnings ?? [];
  const nestedInvocation = Number(process.env.BRIDGE_SELF_HEAL_DEPTH || 0) >= 1;
  const report = {
    schema_version: 1,
    checked_at: new Date().toISOString(),
    mode,
    ...result,
    data: { ...result.data, ...(nestedInvocation ? { tests_skipped_nested: true } : {}) },
    warnings,
  };
  const reportPath = path.join(workspaceRoot, 'logs', 'self-heal', 'latest.json');
  if (!nestedInvocation) await writeAtomicReport(reportPath, report);
  if (json) process.stdout.write(`${JSON.stringify({ ...report, report_path: reportPath })}\n`);
  else process.stdout.write(`[self-heal] ${report.status}; failures=${report.failures.length}; repairs=${report.actions.filter(action => action.ok).length}; warnings=${warnings.length}; report=${reportPath}\n`);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runSelfHealCommand(parseArgs(process.argv.slice(2))).then(result => {
    if (result.status !== 'help' && !['pass', 'repaired'].includes(result.status)) process.exitCode = 1;
  }).catch(error => {
    const safe = sanitizeProviderError(error.message, [], 300);
    process.stderr.write(`[self-heal] blocked: ${safe}\n`);
    process.exitCode = 2;
  });
}
