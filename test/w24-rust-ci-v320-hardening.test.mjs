import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { safeAppendDaemonLog } from '../local/daemon.mjs';
import { checkLicenses, extractCargoWorkspaceLicense } from '../scripts/license-guard.mjs';
import { resolveSafeSandboxCwd } from '../scripts/lib/win-low-il-sandbox.mjs';
import { verifyA2aEndpoints } from '../scripts/verify-a2a.mjs';
import {
  RESERVED_COMMANDS,
  createPluginRegistry,
  defineBridgePlugin,
  defineTelegramCommand,
  validatePluginManifest,
} from '../sdk/plugin-sdk.mjs';
import { canonicalJcs } from '../src/security.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMP_BASE = process.env.AI_BRIDGE_TEST_TMP || (existsSync('E:\\AI-Workspace\\tmp') ? 'E:\\AI-Workspace\\tmp' : os.tmpdir());

function toBase64Url(input) {
  return Buffer.from(input).toString('base64url');
}

async function generateEs256Pair(kid) {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return {
    privateKey: pair.privateKey,
    publicJwk: {
      kty: 'EC',
      crv: 'P-256',
      alg: 'ES256',
      use: 'sig',
      key_ops: ['verify'],
      kid,
      x: pubJwk.x,
      y: pubJwk.y,
    },
  };
}

async function signCard(unsignedCard, privateKey, headerObj) {
  const protectedB64 = toBase64Url(JSON.stringify(headerObj));
  const payloadB64 = toBase64Url(canonicalJcs(unsignedCard));
  const signingInput = new TextEncoder().encode(`${protectedB64}.${payloadB64}`);
  const sigBuf = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, signingInput),
  );
  return { protected: protectedB64, signature: toBase64Url(sigBuf) };
}

function makeA2aFetch(card, jwksKeys) {
  const base = 'https://a2a.example.test';
  return async (url) => {
    const u = String(url);
    if (u === `${base}/.well-known/agent-card.json` || u === `${base}/.well-known/agent.json`) {
      return Response.json(card);
    }
    if (u === `${base}/.well-known/jwks.json`) {
      return Response.json({ keys: jwksKeys });
    }
    if (u === `${base}/.well-known/oauth-authorization-server`) {
      return Response.json({
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
      });
    }
    if (u === `${base}/.well-known/oauth-protected-resource`) {
      return Response.json({
        resource: base,
        authorization_servers: [base],
      });
    }
    if (u === `${base}/health`) {
      return Response.json({ ok: true });
    }
    return new Response('not found', { status: 404 });
  };
}

test('W24-CI-01: rust-cli.yml enforces rustfmt, locked --all-targets, --doc, clippy, release, and read-only perms', () => {
  const yml = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'rust-cli.yml'), 'utf8');
  assert.match(yml, /^permissions:\r?\n  contents: read\s*$/m);
  assert.match(yml, /persist-credentials:\s*false/);
  assert.match(yml, /components:\s*clippy,\s*rustfmt/);
  const fmtIdx = yml.indexOf('cargo fmt --all -- --check');
  const testIdx = yml.indexOf('cargo test --locked --all-targets');
  const docIdx = yml.indexOf('cargo test --locked --doc');
  const clippyIdx = yml.indexOf('cargo clippy --locked --all-targets -- -D warnings');
  const buildIdx = yml.indexOf('cargo build --locked --release');
  assert.ok(fmtIdx > 0, 'missing cargo fmt --all -- --check');
  assert.ok(testIdx > fmtIdx, 'cargo test --locked --all-targets must run after cargo fmt');
  assert.ok(docIdx > testIdx, 'missing cargo test --locked --doc after unit tests');
  assert.ok(clippyIdx > 0, 'missing cargo clippy gate');
  assert.ok(buildIdx > 0, 'missing cargo build --locked --release');
});

test('W24-CI-02: dependabot.yml tracks Cargo dependencies weekly with chore(deps) prefix', () => {
  const yml = readFileSync(path.join(REPO_ROOT, '.github', 'dependabot.yml'), 'utf8');
  assert.match(
    yml,
    /-\s+package-ecosystem:\s*cargo\r?\n\s+directory:\s*\/\r?\n\s+schedule:\r?\n\s+interval:\s*weekly\r?\n\s+commit-message:\r?\n\s+prefix:\s*"chore\(deps\)"/,
  );
});

test('W24-VER-01: Cargo.toml workspace version matches package.json 3.20.0', () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const cargoToml = readFileSync(path.join(REPO_ROOT, 'Cargo.toml'), 'utf8');
  let inWorkspacePkg = false;
  let cargoVersion = '';
  for (const line of cargoToml.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) {
      inWorkspacePkg = /^\[workspace\.package\]\s*(?:#.*)?$/.test(trimmed);
      continue;
    }
    if (inWorkspacePkg) {
      const m = /^version\s*=\s*"([^"]+)"/.exec(trimmed);
      if (m) {
        cargoVersion = m[1];
        break;
      }
    }
  }
  assert.ok(cargoVersion, 'Cargo.toml [workspace.package] missing version');
  assert.equal(pkg.version, '3.20.0');
  assert.equal(cargoVersion, pkg.version, `Cargo.toml version (${cargoVersion}) must equal package.json (${pkg.version})`);
});

test('W24-LIC-01: license-guard rejects denied Rust headers and Cargo.toml workspace license', () => {
  const baseLock = {
    packages: {
      '': { name: 'fixture', version: '1.0.0' },
      'node_modules/safe-pkg': { version: '1.0.0', license: 'MIT' },
    },
  };
  const baseAllowlist = {
    packages: [{ name: 'safe-pkg', version: '1.0.0', license: 'MIT', repo: 'https://github.com/example/safe-pkg' }],
    sbom_noassertion_baseline: 0,
  };

  assert.equal(checkLicenses({ lock: baseLock, allowlist: baseAllowlist }).ok, true);
  assert.equal(extractCargoWorkspaceLicense('[workspace.package]\nversion = "3.20.0"\nlicense = "MIT"\n'), 'MIT');
  assert.equal(extractCargoWorkspaceLicense('[workspace.package]\nversion = "3.20.0"\nedition = "2024"\nlicense = "AGPL-3.0-only"\n[workspace]\nlicense = "MIT"\n'), 'AGPL-3.0-only');

  const badHeader = checkLicenses({
    lock: baseLock,
    allowlist: baseAllowlist,
    rustHeaders: { 'crates/bridge-cli/src/main.rs': '// SPDX-License-Identifier: AGPL-3.0-only\nfn main() {}' },
    cargoLicense: 'MIT',
  });
  assert.equal(badHeader.ok, false);
  assert.ok(badHeader.errors.includes('denied_license_header:crates/bridge-cli/src/main.rs'));

  const badCargoLicense = checkLicenses({
    lock: baseLock,
    allowlist: baseAllowlist,
    rustHeaders: { 'crates/bridge-cli/src/main.rs': '// MIT\nfn main() {}' },
    cargoLicense: 'BSL-1.1',
  });
  assert.equal(badCargoLicense.ok, false);
  assert.ok(badCargoLicense.errors.includes('denied_license:Cargo.toml:BSL-1.1'));
});

test('W24-A2A-01: verify-a2a rejects crit, b64, key_ops without verify, use:enc, and searches all matching kid entries', async () => {
  const { privateKey, publicJwk } = await generateEs256Pair('k-shared');
  const otherPair = await generateEs256Pair('k-shared');
  const unsigned = {
    name: 'Test Agent',
    version: '3.20.0',
    supportedInterfaces: [{ url: 'https://a2a.example.test/a2a', protocolBinding: 'JSONRPC' }],
  };

  const validSig = await signCard(unsigned, privateKey, { alg: 'ES256', kid: 'k-shared' });
  const okReport = await verifyA2aEndpoints('https://a2a.example.test', {
    requireSignature: true,
    fetchImpl: makeA2aFetch({ ...unsigned, signatures: [validSig] }, [
      { ...otherPair.publicJwk, use: 'enc' },
      { ...otherPair.publicJwk, key_ops: ['encrypt'] },
      otherPair.publicJwk,
      publicJwk,
    ]),
  });
  assert.equal(okReport.ok, true, JSON.stringify(okReport.results));

  const critSig = await signCard(unsigned, privateKey, { alg: 'ES256', kid: 'k-shared', crit: ['exp'] });
  const critReport = await verifyA2aEndpoints('https://a2a.example.test', {
    requireSignature: true,
    fetchImpl: makeA2aFetch({ ...unsigned, signatures: [critSig] }, [publicJwk]),
  });
  assert.equal(critReport.ok, false);
  assert.match(critReport.results[0].error, /crit/i);

  const b64Sig = await signCard(unsigned, privateKey, { alg: 'ES256', kid: 'k-shared', b64: false });
  const b64Report = await verifyA2aEndpoints('https://a2a.example.test', {
    requireSignature: true,
    fetchImpl: makeA2aFetch({ ...unsigned, signatures: [b64Sig] }, [publicJwk]),
  });
  assert.equal(b64Report.ok, false);
  assert.match(b64Report.results[0].error, /b64/i);

  const encUseReport = await verifyA2aEndpoints('https://a2a.example.test', {
    requireSignature: true,
    fetchImpl: makeA2aFetch({ ...unsigned, signatures: [validSig] }, [{ ...publicJwk, use: 'enc' }]),
  });
  assert.equal(encUseReport.ok, false);

  const encOpsReport = await verifyA2aEndpoints('https://a2a.example.test', {
    requireSignature: true,
    fetchImpl: makeA2aFetch({ ...unsigned, signatures: [validSig] }, [{ ...publicJwk, key_ops: ['encrypt'] }]),
  });
  assert.equal(encOpsReport.ok, false);

  const badOpsTypeReport = await verifyA2aEndpoints('https://a2a.example.test', {
    requireSignature: true,
    fetchImpl: makeA2aFetch({ ...unsigned, signatures: [validSig] }, [{ ...publicJwk, key_ops: 'verify' }]),
  });
  assert.equal(badOpsTypeReport.ok, false);
});

test('W24-REDOS-01: recheck-redos-guard discovers acorn and recheck without SURGICAL_AUDIT_TOOLS_DIR and avoids hardcoded E: path', () => {
  const redosSrc = readFileSync(path.join(REPO_ROOT, 'scripts', 'recheck-redos-guard.mjs'), 'utf8');
  assert.doesNotMatch(redosSrc, /E:[\\/]+AI-Workspace/i);
  assert.match(redosSrc, /pathToFileURL\(resolve\(/);
  assert.match(redosSrc, /resolveWorkspaceRoot/);

  const env = { ...process.env };
  delete env.SURGICAL_AUDIT_TOOLS_DIR;
  const out = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'recheck-redos-guard.mjs')], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.exponential, 0);
  if (existsSync('E:\\AI-Workspace\\surgical-audit\\tools\\node_modules\\recheck\\index.mjs')) {
    assert.equal(parsed.engine, 'recheck');
    assert.equal(parsed.parser, 'acorn');
  }
});

test('W24-SBX-01: win-low-il-sandbox enforces strictSandboxDir and validates realAllowed against unsafe dirs', (t) => {
  const root = mkdtempSync(path.join(TEMP_BASE, 'w24-sbx-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sandboxDir = path.join(root, 'sb-1');
  const siblingDir = path.join(root, 'sibling');
  const nestedDir = path.join(sandboxDir, 'sub');
  mkdirSync(nestedDir, { recursive: true });
  mkdirSync(siblingDir, { recursive: true });

  // Without strictSandboxDir, allowedRoot permits sibling
  assert.equal(
    resolveSafeSandboxCwd(siblingDir, sandboxDir, { allowedRoot: root }),
    path.resolve(siblingDir),
  );
  // With strictSandboxDir: true, sibling is rejected even when allowedRoot/sandboxRoot is parent
  assert.throws(
    () => resolveSafeSandboxCwd(siblingDir, sandboxDir, { allowedRoot: root, sandboxRoot: root, strictSandboxDir: true }),
    /Unsafe cwd/,
  );
  // Nested subdir inside sandboxDir remains allowed
  assert.equal(
    resolveSafeSandboxCwd(nestedDir, sandboxDir, { allowedRoot: root, strictSandboxDir: true }),
    path.resolve(nestedDir),
  );

  // On Windows, a junction used as allowedRoot pointing to C:\Windows must fail realAllowed check
  if (process.platform === 'win32') {
    const winLink = path.join(root, 'win-link');
    let linked = false;
    try {
      symlinkSync('C:\\Windows', winLink, 'junction');
      linked = true;
    } catch {
      linked = false;
    }
    if (linked) {
      assert.throws(
        () => resolveSafeSandboxCwd(path.join(winLink, 'Temp'), path.join(winLink, 'Temp'), { allowedRoot: winLink }),
        /Unsafe sandbox allowed root|Unsafe cwd/,
      );
    }
  }
});

test('W24-SDK-01: plugin-sdk blocks SSRF URLs in http.fetch and reserves Wave 23 commands', async () => {
  const wave23Reserved = ['chem', 'pubchem', 'arxiv', 'hn', 'hackernews', 'wiki', 'wikipedia'];
  for (const cmd of wave23Reserved) {
    assert.equal(RESERVED_COMMANDS.includes(cmd), true, `missing reserved command ${cmd}`);
    const verdict = validatePluginManifest({
      id: 'w24-reserved-test',
      version: '1.0.0',
      name: 'Reserved Check',
      commands: [{ name: cmd, handler: async () => 'x' }],
    });
    assert.equal(verdict.ok, false, `/${cmd} must be rejected`);
  }

  let fetchCalls = 0;
  const registry = createPluginRegistry();
  registry.register(defineBridgePlugin({
    id: 'w24-ssrf-plugin',
    name: 'SSRF Test Plugin',
    version: '1.0.0',
    permissions: ['net:public'],
    commands: [
      defineTelegramCommand({
        name: 'probe_url',
        description: 'Probe URL',
        handler: async (ctx) => ctx.capabilities.http.fetch(ctx.args),
      }),
    ],
  }));

  const fetchImpl = async (url, init) => {
    fetchCalls += 1;
    return Response.json({ url, redirect: init.redirect });
  };

  for (const badUrl of [
    'http://example.com/a',
    'https://127.0.0.1/secret',
    'https://169.254.169.254/latest/meta-data/',
    'https://10.0.0.5/internal',
    'https://localhost/admin',
    'https://user:pass@example.com/',
  ]) {
    await assert.rejects(
      () => registry.runCommand('probe_url', { args: badUrl, fetchImpl }),
      /SSRF_BLOCKED/,
    );
  }
  assert.equal(fetchCalls, 0, 'SSRF URLs must never reach baseFetch');

  const okRes = await registry.runCommand('probe_url', { args: 'https://api.example.com/data', fetchImpl });
  const okJson = await okRes.json();
  assert.equal(fetchCalls, 1);
  assert.equal(okJson.url, 'https://api.example.com/data');
  assert.equal(okJson.redirect, 'manual');
});

test('W24-DMN-01: daemon redacts credentials.daemon alongside credentials.jobCallback in runDaemonMain and safeAppendDaemonLog', async (t) => {
  const daemonSrc = readFileSync(path.join(REPO_ROOT, 'local', 'daemon.mjs'), 'utf8');
  assert.match(daemonSrc, /const redactionSecrets = \[secret, credentials\.daemon\]\.filter\(Boolean\);/);
  assert.match(daemonSrc, /sanitizeProviderError\(result\.error\.message \?\? result\.error, redactionSecrets\)/);
  assert.match(daemonSrc, /safeAppendDaemonLog\(path\.join\(logDir, 'local-daemon\.log'\), `[^`]*sanitizeProviderError\(error\?\.message \?\? error, redactionSecrets\)[^`]*`, redactionSecrets\)/);

  // Exercise safeAppendDaemonLog error path with a synthetic daemon secret in the path/error message
  const fakeSecret = 'dmn-secret-value-9876543210';
  const badLogPath = path.join(TEMP_BASE, `nonexistent-${fakeSecret}`, 'nested', 'daemon.log');
  let captured = '';
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => {
    captured += String(chunk);
    return true;
  };
  t.after(() => { process.stderr.write = origWrite; });

  await safeAppendDaemonLog(badLogPath, 'test line\n', [fakeSecret]);
  // Ensure parent dir failure isn't leaking the secret if stderr was written
  assert.equal(captured.includes(fakeSecret), false);
});
