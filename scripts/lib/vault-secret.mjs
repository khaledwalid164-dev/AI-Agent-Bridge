import { spawnSync } from 'node:child_process';

const VAULT_READER = 'E:\\AI-Workspace\\scripts\\use-vault-secret.ps1';

// N133: one credential per surface, exact names only — no aliases.
// The daemon/shared credential's Worker env name is
// CF_WEBHOOK_SHARED_SECRET; its vault/env name on operator machines is
// BRIDGE_DAEMON_SECRET. They are the same surface credential, resolved
// only through readDaemonSecret(). BRIDGE_SECRET is not a credential
// name anymore and is never read as one.
export const CREDENTIAL_SURFACES = Object.freeze({
  daemon: Object.freeze({ vaultName: 'BRIDGE_DAEMON_SECRET', envNames: Object.freeze(['CF_WEBHOOK_SHARED_SECRET', 'BRIDGE_DAEMON_SECRET']) }),
  master: Object.freeze({ vaultName: 'BRIDGE_MASTER_TOKEN', envNames: Object.freeze(['BRIDGE_MASTER_TOKEN']) }),
  hmac: Object.freeze({ vaultName: 'CF_HMAC_SECRET', envNames: Object.freeze(['CF_HMAC_SECRET']) }),
});

/** Read a DPAPI-backed key into process memory. Values are never sent to console output. */
export function readVaultSecret(name, {
  env = process.env,
  platform = process.platform,
  spawnSyncImpl = spawnSync,
} = {}) {
  const configured = env[name];
  if (typeof configured === 'string' && configured.trim()) return configured.trim();
  if (platform !== 'win32') throw new Error(`${name} is not set; DPAPI vault access is available on Windows only`);

  for (const executable of ['pwsh', 'powershell.exe']) {
    const result = spawnSyncImpl(executable, [
      '-NoProfile', '-NonInteractive', '-File', VAULT_READER,
      '-Name', name, '-Raw',
    ], {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024,
      timeout: 15_000,
    });
    if (!result.error && result.status === 0 && typeof result.stdout === 'string' && result.stdout.trim()) {
      return result.stdout.trim();
    }
  }
  throw new Error(`${name} is unavailable from process environment and DPAPI vault`);
}

/** Read multiple optional DPAPI-backed keys into memory cleanly in a single PowerShell call when unset. */
export function readVaultSecrets(names, {
  env = process.env,
  platform = process.platform,
  spawnSyncImpl = spawnSync,
} = {}) {
  const result = {};
  const missing = [];
  for (const name of names) {
    const configured = env[name];
    if (typeof configured === 'string' && configured.trim()) {
      result[name] = configured.trim();
    } else {
      missing.push(name);
    }
  }
  const safeMissing = missing.filter((name) => /^[A-Za-z0-9_]+$/.test(name));
  if (!safeMissing.length || platform !== 'win32') return result;

  const psKeys = safeMissing.map((name) => `'${name}'`).join(',');
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$p = 'E:\\AI-Workspace\\secrets\\master-keys.dpapi'",
    "if (-not (Test-Path -LiteralPath $p)) { '{}'; exit 0 }",
    "$b = [System.IO.File]::ReadAllBytes($p)",
    "$raw = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "try { $v = [System.Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json } finally { [Array]::Clear($raw, 0, $raw.Length) }",
    "$o = [ordered]@{}",
    `$keys = @(${psKeys})`,
    "foreach ($k in $keys) { $prop = $v.PSObject.Properties[$k]; if ($prop -and -not [string]::IsNullOrWhiteSpace([string]$prop.Value)) { $o[$k] = [string]$prop.Value } }",
    "$o | ConvertTo-Json -Compress",
  ].join('; ');

  for (const executable of ['pwsh', 'powershell.exe']) {
    const out = spawnSyncImpl(executable, ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024,
    });
    if (!out.error && out.status === 0 && typeof out.stdout === 'string' && out.stdout.trim()) {
      try {
        const parsed = JSON.parse(out.stdout.trim());
        for (const k of missing) {
          if (typeof parsed[k] === 'string' && parsed[k].trim()) result[k] = parsed[k].trim();
        }
        return result;
      } catch {}
    }
  }
  return result;
}

function readSurfaceSecret(surface, { env = process.env, platform = process.platform, spawnSyncImpl = spawnSync } = {}) {
  const cfg = CREDENTIAL_SURFACES[surface];
  for (const envName of cfg.envNames) {
    const configured = env[envName];
    if (typeof configured === 'string' && configured.trim()) return configured.trim();
  }
  // Vault lookup by the surface's exact vault name; env is cleared for
  // that name so a stray same-named value cannot shadow the check above.
  return readVaultSecret(cfg.vaultName, { env: { ...env, [cfg.vaultName]: '' }, platform, spawnSyncImpl });
}

/** Daemon/shared surface: /jobs/*, /ws/daemon, /ai/complete, /mcp static. */
export function readDaemonSecret(options = {}) { return readSurfaceSecret('daemon', options); }
/** Operator surface: master-only routes (/chat/sync, /admin/*, analytics). */
export function readMasterToken(options = {}) { return readSurfaceSecret('master', options); }
/** Webhook HMAC surface: /inbox, /email/* signing. Never a bearer. */
export function readHmacSecret(options = {}) { return readSurfaceSecret('hmac', options); }
