import { spawnSync } from 'node:child_process';

const VAULT_READER = 'E:\\AI-Workspace\\scripts\\use-vault-secret.ps1';

/** Read a DPAPI-backed key into process memory. Values are never sent to console output. */
export function readVaultSecret(name, {
  env = process.env,
  platform = process.platform,
  spawnSyncImpl = spawnSync,
} = {}) {
  const envName = name === 'BRIDGE_MASTER_TOKEN' ? 'BRIDGE_SECRET' : name;
  const configured = env[envName] || env[name];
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
    });
    if (!result.error && result.status === 0 && typeof result.stdout === 'string' && result.stdout.trim()) {
      return result.stdout.trim();
    }
  }
  throw new Error(`${name} is unavailable from process environment and DPAPI vault`);
}
