#!/usr/bin/env node
// SPEC-7 (Muse-safe part): deterministic CycloneDX SBOM from
// package-lock.json only. No network, $0, offline-reproducible:
// same lockfile => byte-identical output. License from lockfile where
// present, explicit NOASSERTION where absent — never guessed.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function generateSbom(lock) {
  const packages = lock?.packages ?? {};
  const root = packages[''] ?? {};
  const direct = new Set([
    ...Object.keys(root.dependencies ?? {}),
    ...Object.keys(root.devDependencies ?? {}),
  ]);
  const components = [];
  const formatSbomLicense = (raw) => {
    const value = typeof raw === 'string' && raw.trim() ? raw.trim() : 'NOASSERTION';
    if (value !== 'NOASSERTION' && /\b(?:OR|AND)\b|[()]/i.test(value)) {
      return [{ expression: value }];
    }
    return [{ license: { id: value } }];
  };
  for (const [path, meta] of Object.entries(packages)) {
    if (!path.startsWith('node_modules/')) continue;
    const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
    components.push({
      type: 'library',
      name,
      version: meta.version ?? 'NOASSERTION',
      purl: `pkg:npm/${name}@${meta.version ?? 'NOASSERTION'}`,
      licenses: formatSbomLicense(meta.license),
      properties: [{ name: 'ai-agent-bridge:direct', value: String(direct.has(name)) }],
    });
  }
  components.sort((a, b) => (a.name + '@' + a.version).localeCompare(b.name + '@' + b.version));
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    metadata: { component: { type: 'application', name: lock?.name ?? 'ai-agent-bridge', version: lock?.version ?? 'NOASSERTION' } },
    components,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const lockPath = process.argv[2] ?? new URL('../package-lock.json', import.meta.url);
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  process.stdout.write(JSON.stringify(generateSbom(lock), null, 2) + '\n');
}
