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
import { readFileSync, readdirSync } from 'node:fs';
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

export function checkLicenses({ lock, allowlist, srcHeaders = {} }) {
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
  const sbom = generateSbom(lock);
  const noassertion = sbom.components.filter(c => c.licenses?.[0]?.license?.id === 'NOASSERTION').length;
  const baseline = allowlist?.sbom_noassertion_baseline ?? 0;
  if (noassertion > baseline) errors.push(`sbom_noassertion_grew:${noassertion}>baseline_${baseline}`);
  return { ok: errors.length === 0, errors, packages: lockPackages(lock).length, sbom_noassertion: noassertion };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = new URL('../', import.meta.url);
  const lock = JSON.parse(readFileSync(new URL('package-lock.json', root), 'utf8'));
  const allowlist = JSON.parse(readFileSync(new URL('registry/license-allowlist.json', root), 'utf8'));
  const srcHeaders = {};
  for (const file of readdirSync(new URL('src/', root)).filter(f => f.endsWith('.mjs'))) {
    srcHeaders[`src/${file}`] = readFileSync(new URL(`src/${file}`, root), 'utf8').slice(0, 2048);
  }
  const result = checkLicenses({ lock, allowlist, srcHeaders });
  if (!result.ok) {
    console.error(`license-guard FAIL (${result.errors.length}):\n${result.errors.join('\n')}`);
    process.exit(1);
  }
  console.log(`license-guard OK: ${result.packages} packages allowlisted, SBOM NOASSERTION=${result.sbom_noassertion}`);
}
