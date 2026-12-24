#!/usr/bin/env node
// Deterministic release attestation generator (NEW-06).
// Zero external dependencies; links git SHA, package version, protocol
// versions, lockfile digest, Wrangler compatibility date, and src tree digest.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeSourceTreeHash } from './verify-live-deploy-attestation.mjs';

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function resolveGitSha(repoRoot) {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
      windowsHide: true,
    }).trim();
    return /^[0-9a-f]{40}$/i.test(out) ? out : 'unknown';
  } catch (err) {
    if (err && typeof err === 'object') return 'unknown';
    throw err;
  }
}

function resolveAppVersion(repoRoot) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    return typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : 'unknown';
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err instanceof SyntaxError)) return 'unknown';
    throw err;
  }
}

function resolveMcpProtocolVersion(repoRoot) {
  try {
    const source = fs.readFileSync(path.join(repoRoot, 'src', 'mcp.mjs'), 'utf8');
    const supported = /(?:const|let|var)\s+supported\s*=\s*\[([^\]]*)\]/.exec(source);
    if (supported) {
      const match = /['"](\d{4}-\d{2}-\d{2})['"]/.exec(supported[1]);
      if (match) return match[1];
    }
    const direct = /protocolVersion\s*[:=]\s*['"](\d{4}-\d{2}-\d{2})['"]/.exec(source);
    if (direct) return direct[1];
    return '2026-07-28';
  } catch (err) {
    if (err && err.code === 'ENOENT') return '2026-07-28';
    throw err;
  }
}

function resolvePackageLockSha256(repoRoot) {
  try {
    return sha256Hex(fs.readFileSync(path.join(repoRoot, 'package-lock.json')));
  } catch (err) {
    if (err && err.code === 'ENOENT') return sha256Hex(Buffer.alloc(0));
    throw err;
  }
}

function resolveWranglerCompatibilityDate(repoRoot) {
  try {
    const source = fs.readFileSync(path.join(repoRoot, 'wrangler.jsonc'), 'utf8');
    const match = /["']compatibility_date["']\s*:\s*["']([^"']+)["']/.exec(source);
    return match ? match[1] : 'unknown';
  } catch (err) {
    if (err && err.code === 'ENOENT') return 'unknown';
    throw err;
  }
}

function computeSrcTreeSha256(repoRoot) {
  const srcDir = path.join(repoRoot, 'src');
  let names = [];
  try {
    names = fs.readdirSync(srcDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs'))
      .map((entry) => entry.name)
      .sort();
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  const lines = names.map((name) => {
    const relPath = `src/${name}`;
    const digest = sha256Hex(fs.readFileSync(path.join(srcDir, name)));
    return `${relPath}:${digest}\n`;
  });
  return sha256Hex(lines.join(''));
}

export function generateReleaseManifest({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const root = path.resolve(repoRoot);
  return {
    git_sha: resolveGitSha(root),
    app_version: resolveAppVersion(root),
    mcp_protocol_version: resolveMcpProtocolVersion(root),
    a2a_protocol_version: '1.0',
    package_lock_sha256: resolvePackageLockSha256(root),
    wrangler_compatibility_date: resolveWranglerCompatibilityDate(root),
    src_tree_sha256: computeSrcTreeSha256(root),
    source_tree_sha256: computeSourceTreeHash(root),
  };
}

function parseArgs(argv) {
  const args = { out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === '--out') {
      args.out = argv[i + 1] ?? null;
      i += 1;
    } else if (item.startsWith('--out=')) {
      args.out = item.slice('--out='.length);
    } else {
      throw new Error(`Unknown argument: ${item}`);
    }
  }
  if (args.out === '') throw new Error('--out requires a path');
  return args;
}

function writeFileAtomic(targetPath, content) {
  const outPath = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, outPath);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const manifest = generateReleaseManifest({ repoRoot: DEFAULT_REPO_ROOT });
    const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
    if (args.out) writeFileAtomic(args.out, serialized);
    process.stdout.write(serialized);
  } catch (err) {
    console.error(`generate-release-manifest failed: ${err?.message ?? err}`);
    process.exit(1);
  }
}
