#!/usr/bin/env node
// License & provenance guard (OpenSSF / REUSE pattern, architecture
// only). $0, offline, deterministic. Fails when:
//  - a package in package-lock.json is not in
//    registry/license-allowlist.json (name+version+license entry), or
//    its license changed vs the allowlist entry;
//  - any dependency license contains a denied term (AGPL, BSL,
//    CC-BY-NC, SSPL, BUSL) — denied wins even if allowlisted;
//  - a src/ file header declares AGPL/BSL/CC-BY licensing;
//  - the SBOM NOASSERTION count grows past the recorded baseline.
// Honest note: the current lockfile's transitive dev-only LGPL-3.0
// entries (via wrangler's optional platform deps) are allowlisted
// explicitly per name+version below, not hidden; AGENTS.md's
// MIT/Apache/BSD invariant is about what we adopt, and any NEW
// dependency still needs its own reviewed allowlist entry.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateSbom } from './generate-sbom.mjs';

export const DENIED_LICENSE_RE = /\b(AGPL|SSPL|BUSL|BSL|CC-BY-NC|CC-BY-ND)\b/i;
export const DENIED_HEADER_RE = /(AGPL|Affero|Business Source License|BSL-1\.1|CC-BY)/i;

export function lockPackages(lock) {
  const out = [];
  for (const [path, meta] of Object.entries(lock?.packages ?? {})) {
    if (!path.startsWith('node_modules/')) continue;
    const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
    out.push({ name, version: meta.version ?? 'NOASSERTION', license: meta.license ?? 'NOASSERTION', dev: meta.dev === true });
  }
  return out.sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
}

export function extractCargoWorkspaceLicense(tomlText) {
  const lines = String(tomlText ?? '').split(/\r?\n/);
  let inWorkspacePkg = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) {
      inWorkspacePkg = /^\[workspace\.package\]\s*(?:#.*)?$/.test(trimmed);
      continue;
    }
    if (inWorkspacePkg) {
      const m = /^license\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(trimmed);
      if (m) return (m[1] ?? m[2] ?? '').trim();
    }
  }
  return '';
}

function collectRustHeaders(cratesDir, repoRoot) {
  const headers = {};
  if (!existsSync(cratesDir)) return headers;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'target') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.rs')) {
        const rel = relative(repoRoot, full).replace(/\\/g, '/');
        headers[rel] = readFileSync(full, 'utf8').slice(0, 2048);
      }
    }
  };
  walk(cratesDir);
  return headers;
}

export function checkLicenses({ lock, allowlist, srcHeaders = {}, rustHeaders = {}, cargoLicense = '' }) {
  const errors = [];
  const allowed = new Map((allowlist?.packages ?? []).map(p => [`${p.name}@${p.version}`, p]));
  for (const pkg of lockPackages(lock)) {
    const key = `${pkg.name}@${pkg.version}`;
    if (DENIED_LICENSE_RE.test(pkg.license)) errors.push(`denied_license:${key}:${pkg.license}`);
    const entry = allowed.get(key);
    if (!entry) { errors.push(`unallowlisted_dependency:${key}`); continue; }
    if (entry.license !== pkg.license) errors.push(`license_changed:${key}:allowlist=${entry.license}:lock=${pkg.license}`);
    if (!entry.repo) errors.push(`allowlist_entry_missing_repo:${key}`);
  }
  for (const [file, header] of Object.entries(srcHeaders)) {
    if (DENIED_HEADER_RE.test(header)) errors.push(`denied_license_header:${file}`);
  }
  if (cargoLicense && DENIED_LICENSE_RE.test(String(cargoLicense))) {
    errors.push(`denied_license:Cargo.toml:${cargoLicense}`);
  }
  for (const [file, header] of Object.entries(rustHeaders)) {
    if (DENIED_HEADER_RE.test(header)) errors.push(`denied_license_header:${file}`);
  }
  const sbom = generateSbom(lock);
  const noassertion = sbom.components.filter(c => c.licenses?.[0]?.license?.id === 'NOASSERTION').length;
  const baseline = allowlist?.sbom_noassertion_baseline ?? 0;
  if (noassertion > baseline) errors.push(`sbom_noassertion_grew:${noassertion}>baseline_${baseline}`);
  return { ok: errors.length === 0, errors, packages: lockPackages(lock).length, sbom_noassertion: noassertion };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = new URL('../', import.meta.url);
  const rootPath = fileURLToPath(root);
  const lock = JSON.parse(readFileSync(new URL('package-lock.json', root), 'utf8'));
  const allowlist = JSON.parse(readFileSync(new URL('registry/license-allowlist.json', root), 'utf8'));
  const srcHeaders = {};
  for (const file of readdirSync(new URL('src/', root)).filter(f => f.endsWith('.mjs'))) {
    srcHeaders[`src/${file}`] = readFileSync(new URL(`src/${file}`, root), 'utf8').slice(0, 2048);
  }
  const cargoTomlPath = join(rootPath, 'Cargo.toml');
  const cargoLicense = existsSync(cargoTomlPath)
    ? extractCargoWorkspaceLicense(readFileSync(cargoTomlPath, 'utf8'))
    : '';
  const rustHeaders = collectRustHeaders(join(rootPath, 'crates'), rootPath);
  const result = checkLicenses({ lock, allowlist, srcHeaders, rustHeaders, cargoLicense });
  if (!result.ok) {
    console.error(`license-guard FAIL (${result.errors.length}):\n${result.errors.join('\n')}`);
    process.exit(1);
  }
  console.log(`license-guard OK: ${result.packages} packages allowlisted, SBOM NOASSERTION=${result.sbom_noassertion}`);
}
