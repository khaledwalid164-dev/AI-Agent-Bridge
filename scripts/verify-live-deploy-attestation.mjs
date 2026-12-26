#!/usr/bin/env node
// Independent deploy-to-commit attestation & bundle integrity verifier (NEW-06 / REL-11).
// Zero external dependencies; never prints or serializes secret values.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_TREE_TARGETS = ['src', 'migrations', 'wrangler.jsonc', 'package.json'];
const GIT_REF_RE = /^[A-Za-z0-9._/^~:@{}-]+$/;
const FETCH_TIMEOUT_MS = 10_000;

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function compareLex(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosixRel(rootDir, fullPath) {
  return path.relative(rootDir, fullPath).split(path.sep).join('/');
}

function normalizeLfBuffer(buffer) {
  if (!buffer.length || buffer.includes(0)) return buffer;
  let crlfCount = 0;
  for (let i = 0; i < buffer.length - 1; i += 1) {
    if (buffer[i] === 0x0d && buffer[i + 1] === 0x0a) crlfCount += 1;
  }
  if (crlfCount === 0) return buffer;
  const out = Buffer.allocUnsafe(buffer.length - crlfCount);
  let w = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0x0d && i + 1 < buffer.length && buffer[i + 1] === 0x0a) continue;
    out[w] = buffer[i];
    w += 1;
  }
  return out;
}

function walkFilesSorted(baseDir, currentDir, { excludeMaps = false } = {}, acc = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((a, b) => compareLex(a.name, b.name));
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkFilesSorted(baseDir, fullPath, { excludeMaps }, acc);
    } else if (entry.isFile()) {
      const rel = toPosixRel(baseDir, fullPath);
      if (excludeMaps && rel.endsWith('.map')) continue;
      acc.push({ rel, fullPath });
    }
  }
  return acc;
}

export function hashDirectoryFiles(dir, { excludeMaps = false } = {}) {
  const absDir = path.resolve(dir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw new Error(`Directory not found: ${absDir}`);
  }
  const files = walkFilesSorted(absDir, absDir, { excludeMaps });
  files.sort((a, b) => compareLex(a.rel, b.rel));
  return files.map(({ rel, fullPath }) => {
    const bytes = fs.readFileSync(fullPath);
    return {
      path: rel,
      sha256: sha256Hex(bytes),
      bytes: bytes.byteLength,
    };
  });
}

export function computeCombinedBundleHash(fileHashes = []) {
  let entries;
  if (Array.isArray(fileHashes)) {
    entries = fileHashes.map((item) => ({
      path: String(item.path ?? '').replaceAll('\\', '/'),
      sha256: String(item.sha256 ?? '').toLowerCase(),
    }));
  } else if (fileHashes && typeof fileHashes === 'object') {
    entries = Object.entries(fileHashes).map(([relPath, digest]) => ({
      path: String(relPath).replaceAll('\\', '/'),
      sha256: String(digest ?? '').toLowerCase(),
    }));
  } else {
    entries = [];
  }
  entries.sort((a, b) => compareLex(a.path, b.path));
  const canonical = entries.map((e) => `${e.path}:${e.sha256}\n`).join('');
  return sha256Hex(canonical);
}

export function computeSourceTreeHash(repoDir = process.cwd()) {
  const root = path.resolve(repoDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`Repository directory not found: ${root}`);
  }
  const collected = [];
  for (const target of SOURCE_TREE_TARGETS) {
    const full = path.join(root, target);
    if (!fs.existsSync(full)) continue;
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      walkFilesSorted(root, full, { excludeMaps: false }, collected);
    } else if (stat.isFile()) {
      collected.push({ rel: toPosixRel(root, full), fullPath: full });
    }
  }
  collected.sort((a, b) => compareLex(a.rel, b.rel));
  const hashes = collected.map(({ rel, fullPath }) => ({
    path: rel,
    sha256: sha256Hex(normalizeLfBuffer(fs.readFileSync(fullPath))),
  }));
  return computeCombinedBundleHash(hashes);
}

function resolveGitCommit(repoDir, ref = 'HEAD') {
  if (!GIT_REF_RE.test(ref)) return null;
  try {
    const out = execFileSync('git', ['rev-parse', '--verify', ref], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
      windowsHide: true,
    }).trim();
    return /^[0-9a-f]{40}$/i.test(out) ? out.toLowerCase() : null;
  } catch {
    return null;
  }
}

function readGitBlobsBatch(repoDir, ref, relPaths) {
  if (!relPaths.length) return [];
  const input = relPaths.map((p) => `${ref}:${p}\n`).join('');
  const stdout = execFileSync('git', ['cat-file', '--batch'], {
    cwd: repoDir,
    input,
    maxBuffer: 128 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: 30_000,
    windowsHide: true,
  });
  const results = [];
  let offset = 0;
  for (const relPath of relPaths) {
    const nl = stdout.indexOf(0x0a, offset);
    if (nl < 0) throw new Error(`Unexpected git cat-file EOF for ${relPath}`);
    const header = stdout.subarray(offset, nl).toString('utf8');
    offset = nl + 1;
    if (header.endsWith(' missing')) continue;
    const parts = header.split(' ');
    const size = Number(parts[2]);
    if (!Number.isInteger(size) || size < 0 || offset + size > stdout.length) {
      throw new Error(`Invalid git cat-file header for ${relPath}`);
    }
    const content = stdout.subarray(offset, offset + size);
    offset += size + 1; // trailing LF
    results.push({ path: relPath, sha256: sha256Hex(normalizeLfBuffer(content)) });
  }
  return results;
}

function computeSourceTreeHashAtCommit(repoDir, commitRef) {
  const resolved = resolveGitCommit(repoDir, commitRef);
  if (!resolved) return { commit: null, hash: null };
  const listOut = execFileSync(
    'git',
    ['ls-tree', '-r', '-z', '--name-only', resolved, '--', ...SOURCE_TREE_TARGETS],
    {
      cwd: repoDir,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
      windowsHide: true,
    },
  );
  const paths = listOut.split('\0').filter(Boolean).sort(compareLex);
  const blobs = readGitBlobsBatch(repoDir, resolved, paths);
  return { commit: resolved, hash: computeCombinedBundleHash(blobs) };
}

function runWranglerDryRun(repoDir, outDir) {
  const localBin = path.join(repoDir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  if (fs.existsSync(localBin)) {
    execFileSync(process.execPath, [localBin, 'deploy', '--dry-run', '--outdir', outDir], {
      cwd: repoDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
      windowsHide: true,
    });
    return;
  }
  if (process.platform === 'win32') {
    throw new Error(
      `Local wrangler binary not found at ${localBin}; run npm ci before running verify-live-deploy-attestation`,
    );
  }
  execFileSync('npx', ['wrangler', 'deploy', '--dry-run', '--outdir', outDir], {
    cwd: repoDir,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
    windowsHide: true,
  });
}

async function fetchJsonWithTimeout(url, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    const contentType = res.headers?.get?.('content-type') || '';
    let body = null;
    if (/json/i.test(contentType)) {
      try { body = await res.json(); } catch { body = null; }
    } else {
      const text = await res.text();
      try { body = JSON.parse(text); } catch { body = null; }
    }
    return { ok: Boolean(res.ok), status: res.status, headers: res.headers, body };
  } finally {
    clearTimeout(timer);
  }
}

function extractLiveVersionId(body, headers) {
  const candidates = [
    body?.version_id,
    body?.worker_version_id,
    body?.worker_version?.id,
    body?.deployment?.version_id,
    body?.version?.id,
    headers?.get?.('cf-worker-version-id'),
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

export function verifyAttestationMatch({ expected = {}, actual = {} } = {}) {
  const checks = {};
  const mismatches = [];

  const expectedVersionId = expected.expected_version_id ?? expected.version_id ?? expected.live_version_id ?? null;
  if (expectedVersionId !== null && expectedVersionId !== undefined && expectedVersionId !== '') {
    const actualVersionId = actual.live_version_id ?? actual.version_id ?? null;
    const ok = typeof actualVersionId === 'string' && actualVersionId === String(expectedVersionId);
    checks.version_id_match = ok;
    if (!ok) mismatches.push('version_id_mismatch');
  }

  if (expected.bundle_sha256 !== null && expected.bundle_sha256 !== undefined && expected.bundle_sha256 !== '') {
    const ok = typeof actual.bundle_sha256 === 'string'
      && actual.bundle_sha256.toLowerCase() === String(expected.bundle_sha256).toLowerCase();
    checks.bundle_sha256_match = ok;
    if (!ok) mismatches.push('bundle_sha256_mismatch');
  }

  if (expected.source_tree_sha256 !== null && expected.source_tree_sha256 !== undefined && expected.source_tree_sha256 !== '') {
    const ok = typeof actual.source_tree_sha256 === 'string'
      && actual.source_tree_sha256.toLowerCase() === String(expected.source_tree_sha256).toLowerCase();
    checks.source_tree_sha256_match = ok;
    if (!ok) mismatches.push('source_tree_sha256_mismatch');
  }

  if (expected.git_commit !== null && expected.git_commit !== undefined && expected.git_commit !== '') {
    const ok = typeof actual.git_commit === 'string'
      && actual.git_commit.toLowerCase() === String(expected.git_commit).toLowerCase();
    checks.git_commit_match = ok;
    if (!ok) mismatches.push('git_commit_mismatch');
  }

  if (expected.health_ok === true) {
    const ok = actual.health_ok === true;
    checks.health_ok = ok;
    if (!ok) mismatches.push('health_check_failed');
  }

  if (expected.doc_only_diff === true) {
    const ok = actual.doc_only_diff === true;
    checks.doc_only_diff = ok;
    if (!ok) mismatches.push('source_diff_detected');
  }

  const keys = Object.keys(checks);
  const verified = keys.length > 0 && mismatches.length === 0 && keys.every((k) => checks[k] === true);
  return { verified, checks, mismatches };
}

export async function buildReleaseAttestation({
  version,
  repoDir = null,
  repo = null,
  bundleDir = null,
  excludeMaps = false,
  deployedCommit = null,
  statusUrl = null,
  healthUrl = null,
  expectedVersionId = null,
  expectedBundleSha256 = null,
  skipBuild = false,
  fetchImpl = globalThis.fetch,
  generatedAt = new Date().toISOString(),
} = {}) {
  const root = path.resolve(repo || repoDir || process.cwd());
  const checks = {};

  const gitCommit = resolveGitCommit(root, 'HEAD');
  let sourceTreeSha256 = null;
  try {
    sourceTreeSha256 = computeSourceTreeHash(root);
    checks.source_tree_hashed = true;
  } catch {
    checks.source_tree_hashed = false;
  }

  let resolvedDeployedCommit = null;
  let deployedSourceTreeSha256 = null;
  let docOnlyDiff = null;
  if (deployedCommit) {
    try {
      const atCommit = computeSourceTreeHashAtCommit(root, deployedCommit);
      resolvedDeployedCommit = atCommit.commit;
      deployedSourceTreeSha256 = atCommit.hash;
      const resolvedOk = Boolean(resolvedDeployedCommit && deployedSourceTreeSha256);
      checks.deployed_commit_resolved = resolvedOk;
      if (resolvedOk && sourceTreeSha256) {
        docOnlyDiff = sourceTreeSha256 === deployedSourceTreeSha256;
        checks.doc_only_diff = docOnlyDiff;
      } else {
        docOnlyDiff = false;
        checks.doc_only_diff = false;
      }
    } catch {
      checks.deployed_commit_resolved = false;
      docOnlyDiff = false;
      checks.doc_only_diff = false;
    }
  }

  let bundleFiles = [];
  let bundleSha256 = null;
  if (bundleDir) {
    try {
      bundleFiles = hashDirectoryFiles(bundleDir, { excludeMaps });
      bundleSha256 = computeCombinedBundleHash(bundleFiles);
      checks.bundle_hashed = true;
    } catch {
      checks.bundle_hashed = false;
    }
  } else if (!skipBuild) {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-attest-'));
    try {
      runWranglerDryRun(root, tmpOut);
      bundleFiles = hashDirectoryFiles(tmpOut, { excludeMaps });
      bundleSha256 = computeCombinedBundleHash(bundleFiles);
      checks.bundle_built = true;
    } catch {
      checks.bundle_built = false;
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  }

  let liveVersionId = null;
  if (statusUrl) {
    try {
      const res = await fetchJsonWithTimeout(statusUrl, fetchImpl);
      checks.status_ok = res.ok;
      liveVersionId = res.ok ? extractLiveVersionId(res.body, res.headers) : null;
    } catch {
      checks.status_ok = false;
      liveVersionId = null;
    }
  }

  let healthOk = null;
  if (healthUrl) {
    try {
      const res = await fetchJsonWithTimeout(healthUrl, fetchImpl);
      const bodyHealthy = !res.body
        || (res.body.ok !== false && res.body.status !== 'error' && res.body.status !== 'unhealthy');
      healthOk = Boolean(res.ok && bodyHealthy);
      checks.health_ok = healthOk;
    } catch {
      healthOk = false;
      checks.health_ok = false;
    }
  }

  let versionIdMatch = null;
  if (expectedVersionId !== null && expectedVersionId !== undefined && expectedVersionId !== '') {
    const match = verifyAttestationMatch({
      expected: { expected_version_id: expectedVersionId },
      actual: { live_version_id: liveVersionId },
    });
    versionIdMatch = match.verified;
    checks.version_id_match = versionIdMatch;
  }

  if (expectedBundleSha256 !== null && expectedBundleSha256 !== undefined && expectedBundleSha256 !== '') {
    const match = verifyAttestationMatch({
      expected: { bundle_sha256: expectedBundleSha256 },
      actual: { bundle_sha256: bundleSha256 },
    });
    checks.bundle_sha256_match = match.verified;
  }

  const checkValues = Object.values(checks);
  const verified = checkValues.length > 0 && checkValues.every((v) => v === true);

  return {
    schema: 'bridge.deploy_attestation.v1',
    version: version ?? null,
    generated_at: generatedAt,
    git_commit: gitCommit,
    deployed_commit: resolvedDeployedCommit ?? (deployedCommit ?? null),
    source_tree_sha256: sourceTreeSha256,
    deployed_source_tree_sha256: deployedSourceTreeSha256,
    doc_only_diff: docOnlyDiff,
    bundle_sha256: bundleSha256,
    bundle_files: bundleFiles,
    live_version_id: liveVersionId,
    expected_version_id: expectedVersionId ?? null,
    version_id_match: versionIdMatch,
    health_ok: healthOk,
    verified,
    checks,
  };
}

function parseCliArgs(argv) {
  const opts = {
    version: null,
    out: null,
    repoDir: process.cwd(),
    bundleDir: null,
    excludeMaps: false,
    deployedCommit: null,
    statusUrl: null,
    healthUrl: null,
    expectedVersionId: null,
    expectedBundleSha256: null,
    skipBuild: false,
  };
  const takeValue = (flag, idx, inlineVal) => {
    if (inlineVal !== undefined) {
      if (inlineVal === '') throw new Error(`${flag} requires a value`);
      return { value: inlineVal, consumed: 0 };
    }
    const next = argv[idx + 1];
    if (next === undefined || next === '') throw new Error(`${flag} requires a value`);
    return { value: next, consumed: 1 };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const eq = token.indexOf('=');
    const flag = eq >= 0 ? token.slice(0, eq) : token;
    const inlineVal = eq >= 0 ? token.slice(eq + 1) : undefined;
    if (flag === '--exclude-maps') { opts.excludeMaps = true; continue; }
    if (flag === '--skip-build') { opts.skipBuild = true; continue; }
    if (flag === '--version') { const t = takeValue(flag, i, inlineVal); opts.version = t.value; i += t.consumed; continue; }
    if (flag === '--out') { const t = takeValue(flag, i, inlineVal); opts.out = t.value; i += t.consumed; continue; }
    if (flag === '--repo') { const t = takeValue(flag, i, inlineVal); opts.repoDir = t.value; i += t.consumed; continue; }
    if (flag === '--bundle-dir') { const t = takeValue(flag, i, inlineVal); opts.bundleDir = t.value; i += t.consumed; continue; }
    if (flag === '--deployed-commit') { const t = takeValue(flag, i, inlineVal); opts.deployedCommit = t.value; i += t.consumed; continue; }
    if (flag === '--status-url') { const t = takeValue(flag, i, inlineVal); opts.statusUrl = t.value; i += t.consumed; continue; }
    if (flag === '--health-url') { const t = takeValue(flag, i, inlineVal); opts.healthUrl = t.value; i += t.consumed; continue; }
    if (flag === '--expected-version-id') { const t = takeValue(flag, i, inlineVal); opts.expectedVersionId = t.value; i += t.consumed; continue; }
    if (flag === '--expected-bundle-sha256') { const t = takeValue(flag, i, inlineVal); opts.expectedBundleSha256 = t.value; i += t.consumed; continue; }
    throw new Error(`Unknown argument: ${token}`);
  }
  if (!opts.version) throw new Error('--version is required');
  return opts;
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
    const opts = parseCliArgs(process.argv.slice(2));
    const attestation = await buildReleaseAttestation(opts);
    const serialized = `${JSON.stringify(attestation, null, 2)}\n`;
    if (opts.out) writeFileAtomic(opts.out, serialized);
    process.stdout.write(serialized);
    process.exit(attestation.verified ? 0 : 1);
  } catch (err) {
    console.error(`verify-live-deploy-attestation failed: ${err?.message ?? err}`);
    process.exit(1);
  }
}
