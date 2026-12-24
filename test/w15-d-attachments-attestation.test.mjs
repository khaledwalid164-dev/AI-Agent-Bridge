import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  MAX_PERSIST_BYTES,
  buildPersistedArtifactEntries,
  executeDrainPendingDeliveries,
  getRequiredResubmitParts,
  mergeResubmittedArtifactParts,
  sha256HexSync,
} from '../src/outbox-artifact-store.mjs';
import { generateReleaseManifest } from '../scripts/generate-release-manifest.mjs';
import {
  buildReleaseAttestation,
  computeCombinedBundleHash,
  computeSourceTreeHash,
  hashDirectoryFiles,
  verifyAttestationMatch,
} from '../scripts/verify-live-deploy-attestation.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const NODE = process.execPath;

function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function runCliAsync(args, { env, timeout = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out after ${timeout}ms`));
    }, timeout);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function makeBytes(length, seed = 65) {
  const buf = Buffer.alloc(length);
  for (let i = 0; i < length; i += 1) {
    buf[i] = (seed + i * 31) % 256;
  }
  return buf;
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w15d-repo-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'migrations'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'index.mjs'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'migrations', '0001.sql'), 'CREATE TABLE t(id INTEGER);\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'wrangler.jsonc'), '{"name":"bridge"}\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"bridge","version":"1.0.0"}\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Bridge\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'docs', 'guide.md'), 'Initial doc\n', 'utf8');
  runGit(dir, ['init']);
  runGit(dir, ['config', 'user.email', 'test@example.invalid']);
  runGit(dir, ['config', 'user.name', 'Test User']);
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-m', 'initial']);
  const baseCommit = runGit(dir, ['rev-parse', 'HEAD']);
  return { dir, baseCommit };
}

test('FIX-11 N40 (524289 B): getRequiredResubmitParts reports only the oversized part with exact cap contract', () => {
  assert.equal(MAX_PERSIST_BYTES, 524288);
  const bytes = makeBytes(524289, 17);
  const expectedSha = sha256(bytes);
  const persisted = buildPersistedArtifactEntries([
    { filename: 'n40-over.bin', mimeType: 'application/octet-stream', base64: bytes.toString('base64') },
  ]);
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].persisted, false);
  assert.equal('base64' in persisted[0], false);

  const required = getRequiredResubmitParts(persisted);
  assert.deepEqual(required, [
    {
      part: 1,
      part_index: 0,
      filename: 'n40-over.bin',
      sha256: expectedSha,
      byteLength: 524289,
      max_persist_bytes: 524288,
      reason: 'exceeds_inline_cap',
    },
  ]);

  // Empty when within cap (524288 B exact boundary)
  const exactBytes = makeBytes(524288, 19);
  const exactPersisted = buildPersistedArtifactEntries([
    { filename: 'exact.bin', mimeType: 'application/octet-stream', base64: exactBytes.toString('base64') },
  ]);
  assert.equal(exactPersisted[0].persisted, true);
  assert.deepEqual(getRequiredResubmitParts(exactPersisted), []);
});

test('FIX-11 N42 (786432 B): mergeResubmittedArtifactParts returns transient payload without persisting oversized base64', () => {
  const bytes = makeBytes(786432, 41);
  const digest = sha256(bytes);
  const existing = [
    {
      part: 1,
      part_index: 0,
      filename: 'n42-large.bin',
      mimeType: 'application/octet-stream',
      kind: 'document',
      required: true,
      sha256: digest,
      byteLength: 786432,
      persisted: false,
      status: 'too_large',
    },
  ];

  const required = getRequiredResubmitParts(existing);
  assert.equal(required.length, 1);
  assert.equal(required[0].byteLength, 786432);
  assert.equal(required[0].max_persist_bytes, 524288);
  assert.equal(required[0].reason, 'exceeds_inline_cap');

  const merged = mergeResubmittedArtifactParts(existing, [
    {
      part: 1,
      part_index: 0,
      filename: 'n42-large.bin',
      mimeType: 'application/octet-stream',
      sha256: digest,
      base64: bytes.toString('base64'),
    },
  ]);

  assert.equal(merged.accepted.length, 1);
  assert.equal(merged.skipped_sent.length, 0);
  assert.equal(merged.rejected.length, 0);
  assert.equal(merged.accepted[0].transient, true);
  assert.equal(merged.accepted[0].persisted, false);
  assert.equal(merged.accepted[0].byteLength, 786432);
  assert.equal(merged.accepted[0].sha256, digest);
  assert.equal(merged.accepted[0].base64, bytes.toString('base64'));

  // SQLite-persisted entry must NOT retain oversized base64.
  assert.equal(merged.entries.length, 1);
  assert.equal(merged.entries[0].persisted, false);
  assert.equal('base64' in merged.entries[0], false);
  assert.equal(merged.entries[0].byteLength, 786432);
  assert.equal(existing[0].base64, undefined);
});

test('FIX-11 N42 text secret redaction stays transient and never leaks secret values', () => {
  const secretCanary = 'CANARY_W15D_SUPER_SECRET_TOKEN';
  const payloadText = `header\n${secretCanary}\n${'x'.repeat(530_000)}`;
  const rawBytes = Buffer.from(payloadText, 'utf8');
  const digest = sha256(rawBytes);
  const existing = [
    {
      part: 1,
      part_index: 0,
      filename: 'oversized-report.txt',
      mimeType: 'text/plain',
      sha256: digest,
      byteLength: rawBytes.byteLength,
      persisted: false,
      status: 'too_large',
    },
  ];
  const merged = mergeResubmittedArtifactParts(
    existing,
    [{ part: 1, filename: 'oversized-report.txt', sha256: digest, base64: rawBytes.toString('base64') }],
    { secrets: [secretCanary] },
  );
  assert.equal(merged.accepted.length, 1);
  const deliveredText = Buffer.from(merged.accepted[0].base64, 'base64').toString('utf8');
  assert.equal(deliveredText.includes(secretCanary), false);
  assert.equal(deliveredText.includes('[REDACTED]'), true);
  assert.equal('base64' in merged.entries[0], false);
  assert.equal('content_redacted' in merged.entries[0], false);
});

test('FIX-11 D03 multi-part: skips sent part 1, rejects mismatched sha256, accepts valid part 2 only', () => {
  const part1Bytes = Buffer.from('small sent part\n', 'utf8');
  const part2Bytes = makeBytes(524289, 73);
  const part2Tampered = Buffer.from(part2Bytes);
  part2Tampered[100] ^= 0xff;
  const part3Bytes = Buffer.from('small pending part\n', 'utf8');

  const part1Sha = sha256(part1Bytes);
  const part2Sha = sha256(part2Bytes);
  const part3Sha = sha256(part3Bytes);

  const existing = [
    {
      part: 1,
      part_index: 0,
      filename: 'part1.txt',
      mimeType: 'text/plain',
      sha256: part1Sha,
      byteLength: part1Bytes.byteLength,
      persisted: true,
      status: 'sent',
      message_id: 101,
      base64: part1Bytes.toString('base64'),
    },
    {
      part: 2,
      part_index: 1,
      filename: 'part2.bin',
      mimeType: 'application/octet-stream',
      sha256: part2Sha,
      byteLength: 524289,
      persisted: false,
      status: 'too_large',
    },
    {
      part: 3,
      part_index: 2,
      filename: 'part3.txt',
      mimeType: 'text/plain',
      sha256: part3Sha,
      byteLength: part3Bytes.byteLength,
      persisted: true,
      status: 'pending',
      base64: part3Bytes.toString('base64'),
    },
    {
      part: 4,
      part_index: 3,
      filename: 'ambig.bin',
      mimeType: 'application/octet-stream',
      sha256: sha256('ambig'),
      byteLength: 600000,
      persisted: false,
      status: 'ambiguous',
    },
  ];

  // getRequiredResubmitParts returns ONLY part 2 (never sent part 1, pending small part 3, or ambiguous part 4).
  const required = getRequiredResubmitParts(existing);
  assert.deepEqual(required, [
    {
      part: 2,
      part_index: 1,
      filename: 'part2.bin',
      sha256: part2Sha,
      byteLength: 524289,
      max_persist_bytes: 524288,
      reason: 'exceeds_inline_cap',
    },
  ]);

  // Submit: sent part 1 (must skip), tampered part 2 (must reject), valid part 2 (must accept transiently).
  const result = mergeResubmittedArtifactParts(existing, [
    { part: 1, part_index: 0, filename: 'part1.txt', sha256: part1Sha, base64: part1Bytes.toString('base64') },
    { part: 2, part_index: 1, filename: 'part2.bin', base64: part2Tampered.toString('base64') },
    { part: 2, part_index: 1, filename: 'part2.bin', sha256: part2Sha, base64: part2Bytes.toString('base64') },
  ]);

  assert.equal(result.skipped_sent.length, 1);
  assert.equal(result.skipped_sent[0].part, 1);
  assert.equal(result.mismatched.length, 1);
  assert.equal(result.mismatched[0].reason, 'sha256_mismatch');
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].part, 2);
  assert.equal(result.accepted.length, 1);
  assert.equal(result.accepted[0].part, 2);
  assert.equal(result.accepted[0].sha256, part2Sha);
  assert.equal(result.accepted[0].transient, true);

  // Zero duplicates and delivered part 1 untouched; oversized part 2 has no persisted base64.
  assert.equal(result.entries.length, 4);
  assert.equal(result.entries[0].status, 'sent');
  assert.equal(result.entries[0].message_id, 101);
  assert.equal('base64' in result.entries[1], false);
  assert.equal(result.entries[1].persisted, false);
  assert.equal(result.entries[2].status, 'pending');
  assert.equal(result.entries[3].status, 'ambiguous');
});

test('FIX-11: executeDrainPendingDeliveries surfaces resubmit_required_parts only when oversized parts remain', async () => {
  const part1Sha = sha256HexSync('ok');
  const part2Sha = sha256HexSync(makeBytes(524289, 5));
  const saved = [];
  const row = {
    id: 1,
    job_key: 'job-d03',
    reply_target: 'telegram:123:1',
    payload_json: JSON.stringify({ task: 'bundle' }),
    result_json: JSON.stringify('done'),
    job_status: 'succeeded',
    provider: 'codex',
    target_agent: 'codex',
    artifacts_fingerprint: 'fp-1',
    text_sent: 1,
    text_message_ids_json: '[10]',
    artifacts_json: JSON.stringify([
      { part: 1, part_index: 0, filename: 'ok.txt', sha256: part1Sha, byteLength: 2, persisted: true, status: 'sent', message_id: 11, base64: Buffer.from('ok').toString('base64') },
      { part: 2, part_index: 1, filename: 'huge.bin', sha256: part2Sha, byteLength: 524289, persisted: false, status: 'too_large', required: true },
    ]),
  };
  const fakeState = {
    env: {},
    ctx: { storage: { sql: {} } },
    sensitiveValues: [],
    controlMode: () => 'RUNNING',
    claimDeliveryIntent: () => true,
    saveDeliveryProgress: (_id, progress) => { saved.push(progress); },
  };
  const out = await executeDrainPendingDeliveries(fakeState, {
    now: 200_000,
    limit: 10,
    selectEligibleOutboxBatch: () => ({ rows: [row], orphanSkipped: 0 }),
    deliverReplyTarget: async () => ({
      delivered: false,
      text_sent: true,
      artifact_states: [
        { part: 1, part_index: 0, filename: 'ok.txt', status: 'sent', message_id: 11 },
        { part: 2, part_index: 1, filename: 'huge.bin', status: 'too_large', required: true },
      ],
    }),
    redactSensitiveText: (s) => s,
    safeJsonParse: (s, fallback) => {
      try { return JSON.parse(s); } catch { return fallback; }
    },
  });

  assert.equal(out.drained, 1);
  assert.equal(out.sent, 0);
  assert.equal(out.failed, 1);
  assert.equal(saved.length, 1);
  assert.deepEqual(out.resubmit_required_parts, [
    {
      part: 2,
      part_index: 1,
      filename: 'huge.bin',
      sha256: part2Sha,
      byteLength: 524289,
      max_persist_bytes: 524288,
      reason: 'exceeds_inline_cap',
    },
  ]);

  // No oversized parts -> empty array []
  const paused = await executeDrainPendingDeliveries({ controlMode: () => 'PAUSED' });
  assert.deepEqual(paused.resubmit_required_parts, []);

  const cleanOut = await executeDrainPendingDeliveries(fakeState, {
    now: 200_000,
    limit: 10,
    selectEligibleOutboxBatch: () => ({
      rows: [{ ...row, artifacts_json: JSON.stringify([{ part: 1, part_index: 0, filename: 'ok.txt', sha256: part1Sha, byteLength: 2, persisted: true, status: 'pending', base64: Buffer.from('ok').toString('base64') }]) }],
      orphanSkipped: 0,
    }),
    deliverReplyTarget: async () => ({
      delivered: true,
      text_sent: true,
      artifact_states: [{ part: 1, part_index: 0, filename: 'ok.txt', status: 'sent', message_id: 12 }],
    }),
    redactSensitiveText: (s) => s,
    safeJsonParse: (s, fallback) => {
      try { return JSON.parse(s); } catch { return fallback; }
    },
  });
  assert.equal(cleanOut.sent, 1);
  assert.deepEqual(cleanOut.resubmit_required_parts, []);
});

test('REL-11: hashDirectoryFiles + computeCombinedBundleHash are deterministic and detect single-byte tampering', () => {
  const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w15d-bundle-'));
  try {
    fs.writeFileSync(path.join(bundleDir, 'worker.js'), 'export default { fetch() { return new Response("ok"); } };\n', 'utf8');
    fs.writeFileSync(path.join(bundleDir, 'worker.js.map'), '{"version":3}\n', 'utf8');
    fs.mkdirSync(path.join(bundleDir, 'chunks'));
    fs.writeFileSync(path.join(bundleDir, 'chunks', 'a.js'), 'export const a = 1;\n', 'utf8');

    const h1 = hashDirectoryFiles(bundleDir);
    const h2 = hashDirectoryFiles(bundleDir);
    assert.deepEqual(h1, h2);
    assert.equal(h1.length, 3);
    assert.equal(computeCombinedBundleHash(h1), computeCombinedBundleHash(h2));

    const noMaps = hashDirectoryFiles(bundleDir, { excludeMaps: true });
    assert.equal(noMaps.length, 2);
    assert.equal(noMaps.some((f) => f.path.endsWith('.map')), false);

    const expectedBundleSha = computeCombinedBundleHash(noMaps);
    // Flip 1 byte in chunks/a.js
    fs.writeFileSync(path.join(bundleDir, 'chunks', 'a.js'), 'export const a = 2;\n', 'utf8');
    const tampered = hashDirectoryFiles(bundleDir, { excludeMaps: true });
    const tamperedSha = computeCombinedBundleHash(tampered);
    assert.notEqual(tamperedSha, expectedBundleSha);

    const mismatch = verifyAttestationMatch({
      expected: { bundle_sha256: expectedBundleSha },
      actual: { bundle_sha256: tamperedSha },
    });
    assert.equal(mismatch.verified, false);
    assert.equal(mismatch.checks.bundle_sha256_match, false);
  } finally {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }
});

test('REL-11: verifyAttestationMatch rejects mismatched or missing version_id', () => {
  const ok = verifyAttestationMatch({
    expected: { version_id: 'uuid-1234', health_ok: true },
    actual: { live_version_id: 'uuid-1234', health_ok: true },
  });
  assert.equal(ok.verified, true);
  assert.equal(ok.mismatches.length, 0);

  const wrong = verifyAttestationMatch({
    expected: { version_id: 'uuid-1234' },
    actual: { live_version_id: 'uuid-9999' },
  });
  assert.equal(wrong.verified, false);
  assert.equal(wrong.checks.version_id_match, false);

  const missing = verifyAttestationMatch({
    expected: { version_id: 'uuid-1234' },
    actual: { live_version_id: null },
  });
  assert.equal(missing.verified, false);
  assert.equal(missing.checks.version_id_match, false);
});

test('REL-11: doc_only_diff is true for docs/README changes and false for src changes; LF normalized', async () => {
  const { dir, baseCommit } = makeTempGitRepo();
  const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w15d-b-'));
  try {
    fs.writeFileSync(path.join(bundleDir, 'worker.js'), 'export default {};\n', 'utf8');
    const lfHash = computeSourceTreeHash(dir);
    // CRLF rewrite must yield identical source_tree_sha256
    fs.writeFileSync(path.join(dir, 'src', 'index.mjs'), 'export const v = 1;\r\n', 'utf8');
    assert.equal(computeSourceTreeHash(dir), lfHash);
    fs.writeFileSync(path.join(dir, 'src', 'index.mjs'), 'export const v = 1;\n', 'utf8');

    // Doc-only change
    fs.writeFileSync(path.join(dir, 'README.md'), '# Bridge updated\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'docs', 'guide.md'), 'Updated doc\n', 'utf8');
    runGit(dir, ['add', '.']);
    runGit(dir, ['commit', '-m', 'docs only']);
    const docAttest = await buildReleaseAttestation({
      version: 'v3.12.0',
      repoDir: dir,
      bundleDir,
      deployedCommit: baseCommit,
      skipBuild: true,
    });
    assert.equal(docAttest.schema, 'bridge.deploy_attestation.v1');
    assert.equal(docAttest.doc_only_diff, true);
    assert.equal(docAttest.verified, true);
    assert.equal(docAttest.source_tree_sha256, docAttest.deployed_source_tree_sha256);

    // Runtime src change
    fs.writeFileSync(path.join(dir, 'src', 'index.mjs'), 'export const v = 2;\n', 'utf8');
    runGit(dir, ['add', '.']);
    runGit(dir, ['commit', '-m', 'src change']);
    const srcAttest = await buildReleaseAttestation({
      version: 'v3.12.1',
      repoDir: dir,
      bundleDir,
      deployedCommit: baseCommit,
      skipBuild: true,
    });
    assert.equal(srcAttest.doc_only_diff, false);
    assert.equal(srcAttest.verified, false);
    assert.notEqual(srcAttest.source_tree_sha256, srcAttest.deployed_source_tree_sha256);

    // CLI exit codes against local HTTP status/health endpoints
    let liveVersionId = 'ver-match-001';
    let healthy = true;
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/status') {
        res.end(JSON.stringify({ ok: true, version_id: liveVersionId }));
      } else if (req.url === '/health') {
        res.statusCode = healthy ? 200 : 503;
        res.end(JSON.stringify({ ok: healthy }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const outPath = path.join(bundleDir, 'attest.json');
      const okRun = await runCliAsync([
        path.join(ROOT, 'scripts', 'verify-live-deploy-attestation.mjs'),
        '--version', 'v3.12.0',
        '--repo', dir,
        '--bundle-dir', bundleDir,
        '--status-url', `http://127.0.0.1:${port}/status`,
        '--health-url', `http://127.0.0.1:${port}/health`,
        '--expected-version-id', 'ver-match-001',
        '--out', outPath,
        '--skip-build',
      ], { env: childEnv() });
      assert.equal(okRun.status, 0, `${okRun.stdout}\n${okRun.stderr}`);
      const okJson = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      assert.equal(okJson.verified, true);
      assert.equal(okJson.version_id_match, true);
      assert.equal(okJson.health_ok, true);

      // Mismatched version_id must exit non-zero and set verified: false
      liveVersionId = 'ver-drift-999';
      const badRun = await runCliAsync([
        path.join(ROOT, 'scripts', 'verify-live-deploy-attestation.mjs'),
        '--version', 'v3.12.0',
        '--repo', dir,
        '--bundle-dir', bundleDir,
        '--status-url', `http://127.0.0.1:${port}/status`,
        '--health-url', `http://127.0.0.1:${port}/health`,
        '--expected-version-id', 'ver-match-001',
        '--skip-build',
      ], { env: childEnv() });
      assert.notEqual(badRun.status, 0);
      const badJson = JSON.parse(badRun.stdout);
      assert.equal(badJson.verified, false);
      assert.equal(badJson.version_id_match, false);

      // Unhealthy endpoint must exit non-zero and set health_ok: false, verified: false
      liveVersionId = 'ver-match-001';
      healthy = false;
      const unhealthyRun = await runCliAsync([
        path.join(ROOT, 'scripts', 'verify-live-deploy-attestation.mjs'),
        '--version', 'v3.12.0',
        '--repo', dir,
        '--bundle-dir', bundleDir,
        '--status-url', `http://127.0.0.1:${port}/status`,
        '--health-url', `http://127.0.0.1:${port}/health`,
        '--expected-version-id', 'ver-match-001',
        '--skip-build',
      ], { env: childEnv() });
      assert.notEqual(unhealthyRun.status, 0);
      const unhealthyJson = JSON.parse(unhealthyRun.stdout);
      assert.equal(unhealthyJson.verified, false);
      assert.equal(unhealthyJson.health_ok, false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }
});

test('REL-11: generateReleaseManifest enriches manifest with source_tree_sha256 without breaking src_tree_sha256', () => {
  const manifest = generateReleaseManifest({ repoRoot: ROOT });
  assert.match(manifest.src_tree_sha256, /^[0-9a-f]{64}$/);
  assert.match(manifest.source_tree_sha256, /^[0-9a-f]{64}$/);
  assert.equal(manifest.source_tree_sha256, computeSourceTreeHash(ROOT));
});

test('REL-11: buildReleaseAttestation extracts nested worker_version.id from live Cloudflare /status shape', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w15d-nested-'));
  const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w15d-nested-b-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'index.mjs'), 'export default {};\n');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"t","version":"3.13.0"}\n');
    fs.writeFileSync(path.join(bundleDir, 'worker.js'), 'export default {};\n');
    const att = await buildReleaseAttestation({
      version: 'v3.13.0',
      repo: dir,
      bundleDir,
      skipBuild: true,
      statusUrl: 'https://example.invalid/status',
      healthUrl: 'https://example.invalid/health',
      expectedVersionId: '025f48f2-58c4-47d2-8750-e46d0ddb1a98',
      fetchImpl: async (url) => String(url).endsWith('/status')
        ? new Response(JSON.stringify({ ok: true, worker_version: { id: '025f48f2-58c4-47d2-8750-e46d0ddb1a98' } }), { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    assert.equal(att.live_version_id, '025f48f2-58c4-47d2-8750-e46d0ddb1a98');
    assert.equal(att.version_id_match, true);
    assert.equal(att.health_ok, true);
    assert.equal(att.verified, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(bundleDir, { recursive: true, force: true });
  }
});
