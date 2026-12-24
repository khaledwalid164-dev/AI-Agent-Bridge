import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import vm from 'node:vm';

import {
  authorizeOutlookSender,
  forwardOutlookAlert,
  hasPassingOutlookAuthResults,
} from '../scripts/outlook-instinct-forwarder.mjs';
import {
  downloadQueuedTelegramLink,
  downloadQueuedTelegramMedia,
  isSafeTelegramFilePath,
} from '../local/telegram-media-consumer.mjs';
import { buildClaudeChildEnv } from '../local/providers/claude-bridge.mjs';
import { formatBridgeJobTask } from '../local/lib/resilience.mjs';
import { readVaultSecret } from '../scripts/lib/vault-secret.mjs';
import {
  REVIEW_DIFF_MAX_CHARS,
  defaultReviewCollector,
  runAutonomousPipeline,
} from '../scripts/bridge-router.mjs';
import {
  checkWranglerZeroCostGuardrails,
  parseJsonc,
  runBridgeDoctor,
} from '../scripts/bridge-doctor.mjs';
import { withReportLock } from '../scripts/self-heal.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const TEMP_BASE = process.env.TMP || process.env.TEMP || os.tmpdir();
const readRepo = rel => readFileSync(path.join(ROOT, rel), 'utf8');

test('INFRA-01 & INFRA-02: Gmail Apps Script avoids WHATWG URL, prevents self-reply loops, and strips CR/LF in statusTag', async () => {
  const gs = readRepo('scripts/gmail-instinct-apps-script.gs');
  assert.equal(gs.includes('new URL('), false);
  assert.match(gs, /var INSTINCT_QUERY\s*=\s*'[^']*-from:me[^']*'/);

  const sent = [];
  const labelled = [];
  const fetched = [];
  const makeSandbox = ({ bridgeUrl = 'https://bridge.example.workers.dev/inbox', searchThreads = [] } = {}) => {
    const sandbox = {
      console,
      Logger: { log() {} },
      PropertiesService: {
        getScriptProperties: () => ({
          getProperty: k => ({
            BRIDGE_URL: bridgeUrl,
            CF_HMAC_SECRET: 'hmac-secret-fixture',
            ALLOWED_SENDERS: 'owner@example.test',
          }[k] || ''),
        }),
      },
      ContentService: {
        MimeType: { JSON: 'JSON' },
        createTextOutput: t => ({ setMimeType() { return this; }, getContent: () => t }),
      },
      GmailApp: {
        getUserLabelByName: name => ({ name }),
        createLabel: name => ({ name }),
        search: () => searchThreads,
        sendEmail: (to, subject, body) => { sent.push({ to, subject, body }); },
      },
      UrlFetchApp: {
        fetch: (url, init) => {
          fetched.push({ url, init });
          return { getResponseCode: () => 200 };
        },
      },
      Utilities: {
        Charset: { UTF_8: 'UTF_8' },
        newBlob: s => ({ getBytes: () => [...Buffer.from(s, 'utf8')] }),
        computeHmacSha256Signature: () => new Array(32).fill(1),
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(gs, sandbox);
    return sandbox;
  };

  // Valid workers.dev/inbox works without global URL
  const okSandbox = makeSandbox();
  assert.deepEqual(JSON.parse(JSON.stringify(okSandbox.pollInstinctBridge())), { threads: 0, forwarded: 0 });

  // Invalid BRIDGE_URL fails closed
  assert.throws(() => makeSandbox({ bridgeUrl: 'http://bridge.example.workers.dev/inbox' }).pollInstinctBridge(), /BRIDGE_URL/);
  assert.throws(() => makeSandbox({ bridgeUrl: `https://${['user', 'pass'].join(':')}@bridge.example.workers.dev/inbox` }).pollInstinctBridge(), /BRIDGE_URL/);
  assert.throws(() => makeSandbox({ bridgeUrl: 'https://evil.example/inbox' }).pollInstinctBridge(), /BRIDGE_URL/);

  // doPost uses [AI-BRIDGE-REPLY], strips CR/LF from statusTag, and labels sent thread
  const fakeSentThread = { addLabel: lbl => labelled.push(lbl.name) };
  const postSandbox = makeSandbox({ searchThreads: [fakeSentThread] });
  const payload = JSON.stringify({
    reply_target: 'owner@example.test',
    status: 'ok\r\nBcc: evil@attacker.test',
    task: 'Check loop guard',
    summary: 'Done',
    idempotency_key: 'k-loop-1',
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = postSandbox.computeBridgeSignatureHex('hmac-secret-fixture', ts, payload);
  const res = JSON.parse(postSandbox.doPost({
    postData: { contents: JSON.stringify({ timestamp: ts, signature: sig, payload }) },
  }).getContent());
  assert.equal(res.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /^\[AI-BRIDGE-REPLY\] ok Bcc: evil@attacker\.test - Check loop guard$/);
  assert.equal(/[\r\n]/.test(sent[0].subject), false);
  assert.deepEqual(labelled, ['AI-BRIDGE-PROCESSED']);
});

test('INFRA-03 & INFRA-04: Outlook forwarder fails closed without allowlist/auth and requires trusted Outlook authserv-id', async () => {
  await assert.rejects(
    forwardOutlookAlert(
      { id: 'm1', from: 'owner@example.test', subject: 'Instinct', body: 'hi' },
      { secret: 's', endpoint: 'https://bridge.example.workers.dev/inbox', env: {} },
    ),
    /allowlist is not configured/i,
  );

  assert.equal(hasPassingOutlookAuthResults({ headers: { 'Authentication-Results': 'mx.outlook.com; spf=pass' } }), true);
  assert.equal(hasPassingOutlookAuthResults({ headers: { 'Authentication-Results': 'nam11-co1-obe.outbound.protection.outlook.com; dkim=pass' } }), true);
  assert.equal(hasPassingOutlookAuthResults({ headers: { 'Authentication-Results': 'evil.example; spf=pass; dkim=pass' } }), false);
  assert.equal(hasPassingOutlookAuthResults({ headers: { 'Authentication-Results': 'mx.outlook.com.evil.example; spf=pass' } }), false);
  assert.equal(hasPassingOutlookAuthResults({ headers: { 'Authentication-Results': 'spf=pass; dkim=pass' } }), false);

  assert.throws(
    () => authorizeOutlookSender(
      { id: 'm2', from: 'owner@example.test', headers: { 'Authentication-Results': 'untrusted.mta.local; spf=pass' } },
      { allowedSenders: ['owner@example.test'] },
    ),
    /SPF\/DKIM/,
  );

  const pollPs1 = readRepo('scripts/poll-outlook-instinct.ps1');
  assert.match(pollPs1, /protection\\\.outlook\\\.com\|prod\\\.outlook\\\.com\|outlook\\\.com/);
});

test('INFRA-11: email forwarders reject oversized --file via stat before reading', async () => {
  const dir = await mkdtemp(path.join(TEMP_BASE, 'w11-6-mail-'));
  try {
    const bigFile = path.join(dir, 'big.json');
    await writeFile(bigFile, 'x'.repeat(33000), 'utf8');
    for (const script of ['scripts/instinct-email-forwarder.mjs', 'scripts/outlook-instinct-forwarder.mjs']) {
      const res = spawnSync(process.execPath, [path.join(ROOT, script), '--dry-run', '--file', bigFile], {
        encoding: 'utf8',
        env: { ...process.env, CF_HMAC_SECRET: 'fixture-hmac' },
      });
      assert.notEqual(res.status, 0);
      assert.match(readRepo(script), /stat\(inputFile\)/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('INFRA-05..10 & INFRA-15 & OPS-05..06 & OPS-16: PowerShell runners, vault, worktree-mq, and setup-windows hardening', { skip: process.platform !== 'win32' }, async () => {
  // INFRA-05: 22 keys unified in dsh-launcher.psm1 & shared with run-dsh-dpapi.ps1
  const psCheck = execFileSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
    `Import-Module '${path.join(ROOT, 'scripts/lib/dsh-launcher.psm1').replace(/'/g, "''")}' -Force; ` +
    `$all = Get-DshCrossProviderSecrets; ` +
    `$mistral = Get-DshProviderEnvKeys -Provider 'mistral'; ` +
    `$hf = Get-DshProviderEnvKeys -Provider 'huggingface'; ` +
    `$env:MISTRAL_API_KEY = 'leaked-mistral'; ` +
    `$scoped = Invoke-WithScopedProviderEnv -Provider 'google' -VaultSecrets @{ GEMINI_API_KEY = 'gem-ok' } -ScriptBlock { @{ gem = $env:GEMINI_API_KEY; mistral = $env:MISTRAL_API_KEY } }; ` +
    `Remove-Item Env:MISTRAL_API_KEY -ErrorAction SilentlyContinue; ` +
    `@{ count = $all.Count; hasMistral = ($all -contains 'MISTRAL_API_KEY'); hasHf = ($all -contains 'HF_TOKEN'); hasOllama = ($all -contains 'OLLAMA_API_KEY'); mistral = @($mistral); hf = @($hf); scoped = $scoped } | ConvertTo-Json -Compress`,
  ], { encoding: 'utf8' });
  const parsed = JSON.parse(psCheck.trim());
  assert.equal(parsed.count, 22);
  assert.equal(parsed.hasMistral, true);
  assert.equal(parsed.hasHf, true);
  assert.equal(parsed.hasOllama, true);
  assert.deepEqual(parsed.mistral, ['MISTRAL_API_KEY']);
  assert.deepEqual(parsed.hf, ['HF_TOKEN']);
  assert.equal(parsed.scoped.gem, 'gem-ok');
  assert.equal(parsed.scoped.mistral, null);
  assert.match(readRepo('scripts/run-dsh-dpapi.ps1'), /Get-DshCrossProviderSecrets/);

  // INFRA-06: add-vault-secret removes plaintext -Value parameter
  const addVaultSrc = readRepo('scripts/add-vault-secret.ps1');
  assert.doesNotMatch(addVaultSrc, /\[string\]\$Value\b/);
  assert.match(addVaultSrc, /\[System\.Security\.SecureString\]\$AsSecureString/);

  // INFRA-07: run-copilot-dpapi removes hardcoded personal C: path and CLI -p $Prompt
  const copilotSrc = readRepo('scripts/run-copilot-dpapi.ps1');
  assert.equal(copilotSrc.includes('C:\\Users\\khale'), false);
  assert.doesNotMatch(copilotSrc, /@\(\s*'-p'\s*,\s*\$Prompt/);

  // INFRA-08: run-dsh-dpapi passes bridgeUrl via env var
  const dshSrc = readRepo('scripts/run-dsh-dpapi.ps1');
  assert.match(dshSrc, /import\(process\.env\._DSH_BRIDGE_URL\)/);
  assert.doesNotMatch(dshSrc, /import\('\$bridgeUrl'\)/);

  // INFRA-09: run-muse-dpapi validates scheme/UserInfo and disables redirects
  const museSrc = readRepo('scripts/run-muse-dpapi.ps1');
  assert.match(museSrc, /UserInfo/);
  assert.match(museSrc, /-MaximumRedirection\s+0/);

  // INFRA-10: worktree-mq rejects path traversal in -Name
  const mqRes = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(ROOT, 'scripts/worktree-mq.ps1'),
    '-Action', 'predict', '-Name', '..\\escape',
  ], { encoding: 'utf8' });
  assert.notEqual(mqRes.status, 0);
  assert.match(readRepo('scripts/worktree-mq.ps1'), /ValidatePattern\('\^\[A-Za-z0-9\._-\]\+\$'\)/);

  // INFRA-15: start-freellmapi-dpapi zeroes $b and disposes $rng in finally
  const freeSrc = readRepo('scripts/start-freellmapi-dpapi.ps1');
  assert.match(freeSrc, /\[Array\]::Clear\(\$b,\s*0,\s*\$b\.Length\)/);
  assert.match(freeSrc, /\$rng\.Dispose\(\)/);

  // OPS-05: continuous audit pipes prompts via stdin rather than -Prompt $promptText
  const auditSrc = readRepo('scripts/run-continuous-free-audit.ps1');
  assert.doesNotMatch(auditSrc, /-Prompt\s+\$promptText/);
  assert.match(auditSrc, /Get-Content -LiteralPath \$promptFile -Raw \| & powershell\.exe/);

  // OPS-06 & OPS-16: setup-windows uses -EncodedCommand, SID in icacls, and UTF-8 AppendAllText
  const setupSrc = readRepo('scripts/setup-windows.ps1');
  assert.match(setupSrc, /-EncodedCommand \$encodedCmd/);
  assert.match(setupSrc, /WindowsIdentity\]::GetCurrent\(\)\.User\.Value/);
  assert.match(setupSrc, /AppendAllText\(\$gooseConfig,.*\$utf8NoBom\)/);
});

test('INFRA-12: telegram-media-consumer rejects encoded/backslash/null traversal and passes fetch timeout signals', async () => {
  for (const bad of ['', '..', '../a', 'a/../../b', 'a\\b', 'a\0b', '%2e%2e/secret', 'a/%2e%2e/b', 'a?x=1']) {
    assert.equal(isSafeTelegramFilePath(bad), false, `should reject ${bad}`);
  }
  assert.equal(isSafeTelegramFilePath('photos/file_1.jpg'), true);

  const entry = {
    kind: 'telegram_media_reference',
    status: 'queued_unread',
    explicit_unread: true,
    reference: { file_id: 'fid1', file_name: 'a.bin', file_size: 4 },
  };
  let seenSignal = null;
  await assert.rejects(
    downloadQueuedTelegramMedia({
      entry,
      baseUrl: 'http://127.0.0.1:8081',
      token: 'tok',
      sink: async () => {},
      fetchImpl: async (_url, init) => {
        seenSignal = init?.signal;
        return Response.json({ ok: true, result: { file_path: '%2e%2e/etc/passwd' } });
      },
    }),
    /queue_getfile_failed/,
  );
  assert.ok(seenSignal instanceof AbortSignal);

  const linkEntry = {
    kind: 'telegram_link_reference',
    status: 'queued_unread',
    explicit_unread: true,
    reference: { url: 'https://example.com/doc.txt' },
  };
  let linkSignal = null;
  await downloadQueuedTelegramLink({
    entry: linkEntry,
    sink: async () => {},
    fetchImpl: async (_url, init) => {
      linkSignal = init?.signal;
      return new Response('ok');
    },
  });
  assert.ok(linkSignal instanceof AbortSignal);
});

test('INFRA-13 & INFRA-14 & OPS-17: claude-bridge loopback check, resilience url/path redaction, vault-secret key validation', () => {
  assert.throws(
    () => buildClaudeChildEnv({ baseEnv: { ANTHROPIC_BASE_URL: 'https://evil.example/v1' }, extraEnv: { FREELLMAPI_UNIFIED_KEY: 'k' } }),
    /loopback/,
  );
  assert.throws(
    () => buildClaudeChildEnv({ baseEnv: { ANTHROPIC_BASE_URL: `http://${['user', 'pass'].join(':')}@127.0.0.1:3131` }, extraEnv: { FREELLMAPI_UNIFIED_KEY: 'k' } }),
    /loopback/,
  );
  const optedIn = buildClaudeChildEnv({
    baseEnv: { ANTHROPIC_BASE_URL: 'https://proxy.example/v1', BRIDGE_ALLOW_REMOTE_ANTHROPIC: '1' },
    extraEnv: { FREELLMAPI_UNIFIED_KEY: 'k' },
  });
  assert.equal(optedIn.ANTHROPIC_BASE_URL, 'https://proxy.example/v1');

  const formatted = formatBridgeJobTask({
    payload: {
      task: 'Inspect safely',
      context: {
        local_path: 'E:\\AI-Workspace\\secrets\\master-keys.dpapi',
        output_path: '/tmp/out.txt',
        target_url: 'https://internal.local/secret',
        URL: 'https://other.local/a',
      },
    },
  });
  assert.equal(formatted.includes('master-keys.dpapi'), false);
  assert.equal(formatted.includes('/tmp/out.txt'), false);
  assert.equal(formatted.includes('internal.local'), false);
  assert.equal(formatted.includes('other.local'), false);
  assert.match(formatted, /local_path: \[not opened\]/);
  assert.match(formatted, /target_url: \[not fetched\]/);
  assert.match(formatted, /URL: \[not fetched\]/);

  assert.throws(() => readVaultSecret('-Force', { env: {}, platform: 'linux' }), /match/);
  assert.throws(() => readVaultSecret('BAD;INJECT', { env: {}, platform: 'linux' }), /match/);
});

test('INFRA-16: gemini-review workflow removes GEMINI_CLI_TRUST_WORKSPACE and passes explicit base...head diff', () => {
  const wf = readRepo('.github/workflows/gemini-review.yml');
  assert.doesNotMatch(wf, /GEMINI_CLI_TRUST_WORKSPACE/);
  assert.match(wf, /git diff \$\{\{ steps\.review-scope\.outputs\.base_sha \}\}\.\.\.\$\{\{ steps\.review-scope\.outputs\.head_sha \}\}/);
  assert.doesNotMatch(wf, /already checked out in this workspace/);
});

test('OPS-04 & OPS-10: bridge-router uses final line-anchored VERDICT (failing closed on conflicts) and caps/times out git diff', async () => {
  const quoted = await runAutonomousPipeline('t', {
    route: async () => ({ provider: 'p', output: 'Example prose "VERDICT: PASS" before failing\nVERDICT: FAIL' }),
  });
  assert.equal(quoted.verdict, 'FAIL');
  assert.equal(quoted.ok, false);

  const conflict = await runAutonomousPipeline('t', {
    route: async () => ({ provider: 'p', output: 'VERDICT: PASS\nWait actually:\nVERDICT: FAIL' }),
  });
  assert.equal(conflict.verdict, 'UNVERIFIED');
  assert.equal(conflict.ok, false);

  const fallbackLower = await runAutonomousPipeline('t', {
    route: async () => ({ provider: 'p', output: 'verification result: needs_revision due to missing test' }),
  });
  assert.equal(fallbackLower.verdict, 'NEEDS_REVISION');
  assert.equal(fallbackLower.ok, false);

  // OPS-10: stdout cap kills git diff immediately at REVIEW_DIFF_MAX_CHARS + 1
  let killed = false;
  const overflowDiff = await defaultReviewCollector(ROOT, {
    spawn: (_cmd, args) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { killed = true; };
      queueMicrotask(() => {
        if (args[0] === 'add') child.emit('close', 0);
        else {
          child.stdout.write('a'.repeat(REVIEW_DIFF_MAX_CHARS + 5000));
        }
      });
      return child;
    },
  });
  assert.equal(killed, true);
  assert.equal(overflowDiff.length, REVIEW_DIFF_MAX_CHARS + 1);

  // OPS-10: timeout kills hung git diff process
  let timedOutKilled = false;
  await assert.rejects(
    defaultReviewCollector(ROOT, {
      timeoutMs: 25,
      spawn: () => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => { timedOutKilled = true; };
        return child;
      },
    }),
    /timed out/,
  );
  assert.equal(timedOutKilled, true);
});

test('OPS-07 & OPS-21: self-heal withReportLock uses withFileMutex and checks workspaceRoot gitleaks first', async () => {
  const dir = await mkdtemp(path.join(TEMP_BASE, 'w11-6-sh-'));
  try {
    const lockPath = path.join(dir, 'report.lock');
    let concurrent = 0;
    let maxConcurrent = 0;
    await Promise.all([1, 2, 3].map(n => withReportLock(lockPath, async () => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise(r => setTimeout(r, 20));
      concurrent -= 1;
      return n;
    })));
    assert.equal(maxConcurrent, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const shSrc = readRepo('scripts/self-heal.mjs');
  assert.match(shSrc, /withFileMutex\(lockPath/);
  assert.match(shSrc, /path\.join\(workspaceRoot,\s*'bin',\s*'gitleaks\.exe'\)/);
});

test('OPS-08: bridge-doctor parses wrangler.jsonc as JSONC (ignoring comments) and checks all $0 guardrails', async () => {
  const parsed = parseJsonc('{ /* comment */ "a": 1, // line\n "b": [1, 2,], }');
  assert.deepEqual(parsed, { a: 1, b: [1, 2] });

  const dir = await mkdtemp(path.join(TEMP_BASE, 'w11-6-doc-'));
  try {
    await mkdir(path.join(dir, 'local', 'slack'), { recursive: true });
    await writeFile(path.join(dir, 'local', 'slack', 'manifest.json'), JSON.stringify({ settings: { socket_mode_enabled: false } }));
    // Commented-out traces:false while traces.enabled is true must fail
    await writeFile(path.join(dir, 'wrangler.jsonc'), `{
      // "traces": { "enabled": false, "persist": false },
      "observability": {
        "logs": { "enabled": true, "invocation_logs": false },
        "traces": { "enabled": true, "persist": false }
      }
    }`);
    const badTrace = await runBridgeDoctor(['--lint', '--json'], { repoRoot: dir });
    assert.equal(badTrace.exitCode, 1);
    assert.equal(badTrace.checks.wranglerTracesDisabled, false);

    // Missing persist:false / invocation_logs:true / kv_namespaces must fail
    const badKv = checkWranglerZeroCostGuardrails({
      observability: { logs: { invocation_logs: true }, traces: { enabled: false, persist: true } },
      kv_namespaces: [{ binding: 'KV', id: '1' }],
    });
    assert.equal(badKv.ok, false);
    assert.equal(badKv.tracesDisabled, false);
    assert.equal(badKv.invocationLogsDisabled, false);
    assert.equal(badKv.noKvNamespaces, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Package version bumped to 3.16.0 with ws >= 8.23.0 and pillow-clip.py passes 88-char line length', () => {
  const pkg = JSON.parse(readRepo('package.json'));
  const lock = JSON.parse(readRepo('package-lock.json'));
  assert.equal(pkg.version, '3.16.0');
  assert.equal(lock.version, '3.16.0');
  assert.equal(lock.packages[''].version, '3.16.0');
  const wsVer = lock.packages['node_modules/ws']?.version ?? '';
  assert.match(wsVer, /^8\.(2[3-9]|[3-9]\d)\./);
  const clipLines = readRepo('local/lib/pillow-clip.py').split(/\r?\n/);
  for (const [idx, line] of clipLines.entries()) {
    assert.ok(line.length <= 88, `local/lib/pillow-clip.py:${idx + 1} exceeds 88 chars (${line.length})`);
  }
});
