import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  MAX_ARTIFACTS,
  MAX_ARTIFACT_JSON_BYTES,
  decodeArtifactBase64,
  extractRequestedFilename,
  inferArtifactMediaKind,
  maybeBuildResearchReportArtifact,
  normalizeArtifacts,
  parseFileCreationRequest,
  sanitizeArtifactFilename,
  utf8ToBase64,
} from '../src/telegram-artifacts.mjs';
import { deliverReplyTarget } from '../src/reply-delivery.mjs';
import {
  parseLocalHarnessCommand,
  resolveTelegramCommandPlane,
  resolveTelegramDispatchRoute,
} from '../src/telegram-command-plane.mjs';
import {
  assertSafeSandboxRoot,
  collectSandboxArtifacts,
  createJobSandbox,
  isExcludedSecretFile,
  isWriteAllowedMode,
  sanitizeJobId,
} from '../local/lib/job-sandbox.mjs';
import { CODEX_CAP_ARGS } from '../local/lib/codex-launch-policy.mjs';
import { routeLocalTask } from '../local/bridge-router.mjs';
import { runTelegramSuperpower } from '../src/telegram-superpower.mjs';

test('artifacts: sanitize, decode, infer media kind, and bound to max 3 files <= 2 MiB', () => {
  assert.equal(sanitizeArtifactFilename('../../secret/.env'), 'env');
  assert.equal(sanitizeArtifactFilename('report 2026.md'), 'report_2026.md');
  assert.equal(inferArtifactMediaKind('clip.gif', 'image/gif'), 'animation');
  assert.equal(inferArtifactMediaKind('chart.png', 'image/png'), 'photo');
  assert.equal(inferArtifactMediaKind('report.md', 'text/markdown'), 'document');

  const b64 = utf8ToBase64('hello world');
  const decoded = decodeArtifactBase64(b64);
  assert.ok(decoded instanceof Uint8Array);
  assert.equal(new TextDecoder().decode(decoded), 'hello world');
  assert.equal(decodeArtifactBase64('not!valid!base64'), null);

  const oversized = Buffer.alloc(MAX_ARTIFACT_JSON_BYTES + 10, 65).toString('base64');
  assert.equal(decodeArtifactBase64(oversized), null);

  const many = Array.from({ length: 5 }, (_, i) => ({
    filename: `file-${i}.txt`,
    mimeType: 'text/plain',
    base64: b64,
  }));
  const normalized = normalizeArtifacts(many);
  assert.equal(normalized.length, MAX_ARTIFACTS);
  assert.equal(normalized[0].filename, 'file-0.txt');
});

test('deliverReplyTarget sends artifacts via sendDocument, sendPhoto, and sendAnimation', async () => {
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init?.body });
    return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const res = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: '123:test-token' },
      replyTarget: 'telegram:123456:99',
      idempotencyKey: 'job-art-1',
      taskSummary: '/file test',
      resultSummary: 'Created your files.',
      ok: true,
      provider: 'dsh',
      body: {
        artifacts: [
          { filename: 'notes.md', mimeType: 'text/markdown', base64: utf8ToBase64('# Notes\nHello') },
          { filename: 'clip.gif', mimeType: 'image/gif', base64: utf8ToBase64('GIF89a') },
        ],
      },
    });
    assert.equal(res.delivered, true);
    assert.equal(res.artifacts_sent, 2);
    assert.ok(calls.some(c => c.url.endsWith('/sendDocument')));
    assert.ok(calls.some(c => c.url.endsWith('/sendAnimation')));
    assert.ok(calls.some(c => c.url.endsWith('/sendMessage')));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('file creation requests: /file, /doc, and natural EN/AR prompts', () => {
  const cmd = parseFileCreationRequest('/file budget.csv monthly expenses');
  assert.equal(cmd?.isCommand, true);
  assert.equal(cmd?.requestedFilename, 'budget.csv');

  const ar = parseFileCreationRequest('اكتب لي ملف بايثون لحساب المساحة');
  assert.equal(ar?.isCommand, false);
  assert.equal(ar?.requestedFilename, 'script.py');

  const en = parseFileCreationRequest('create a json file for app config');
  assert.equal(en?.isCommand, false);
  assert.equal(en?.requestedFilename, 'data.json');
  assert.equal(extractRequestedFilename('save report.html'), 'report.html');
});

test('local harness commands: gated-off refusal vs gated-on local-daemon dispatch with fallback:false', () => {
  for (const [cmd, gate, target] of [
    ['/dsh fix bug', 'DSH_ENABLED', 'dsh'],
    ['/deepseek fix bug', 'DSH_ENABLED', 'dsh'],
    ['/claude fix bug', 'CLAUDE_CODE_ENABLED', 'claude-code'],
    ['/goose fix bug', 'GOOSE_ENABLED', 'goose'],
    ['/codex fix bug', 'CODEX_ENABLED', 'codex'],
  ]) {
    const offRes = resolveTelegramCommandPlane(cmd, { env: {}, isOwner: true });
    assert.equal(offRes?.handled, true);
    assert.ok(offRes.text.includes(gate), `expected gate ${gate} in refusal: ${offRes.text}`);

    const onMaster = resolveTelegramCommandPlane(cmd, { env: { LOCAL_AGENT_EXEC_ENABLED: '1' }, isOwner: true });
    assert.equal(onMaster, null);

    const onSpecific = resolveTelegramCommandPlane(cmd, { env: { [gate]: '1' }, isOwner: true });
    assert.equal(onSpecific, null);

    const parsed = parseLocalHarnessCommand(cmd);
    assert.equal(parsed?.targetAgent, target);

    const route = resolveTelegramDispatchRoute({
      effectiveText: cmd,
      env: { LOCAL_AGENT_EXEC_ENABLED: '1' },
      isOwner: true,
    });
    assert.equal(route.executionPlane, 'local-daemon');
    assert.equal(route.targetAgent, target);
    assert.equal(route.fallback, false);
    assert.equal(route.mode, 'code');
  }
});

test('job-sandbox: Windows E:\\AI-Workspace\\jobs confinement, write modes, and secret exclusion', async () => {
  assert.throws(() => assertSafeSandboxRoot('C:\\Users\\khale\\AI-Agent-Bridge', 'win32'), /Unsafe sandbox root/);
  assert.throws(() => assertSafeSandboxRoot('C:\\Windows\\System32\\jobs', 'win32'), /Unsafe sandbox root/);
  assert.equal(assertSafeSandboxRoot('C:\\Users\\dev\\AI-Bridge-Workspace\\jobs', 'win32'), 'C:\\Users\\dev\\AI-Bridge-Workspace\\jobs');
  assert.equal(assertSafeSandboxRoot('E:\\AI-Workspace\\jobs', 'win32'), 'E:\\AI-Workspace\\jobs');

  assert.equal(isWriteAllowedMode('code'), true);
  assert.equal(isWriteAllowedMode('file'), true);
  assert.equal(isWriteAllowedMode('video'), true);
  assert.equal(isWriteAllowedMode('review'), false);
  assert.equal(isWriteAllowedMode('plan'), false);

  assert.equal(isExcludedSecretFile('.env'), true);
  assert.equal(isExcludedSecretFile('.env.local'), true);
  assert.equal(isExcludedSecretFile('id_rsa'), true);
  assert.equal(isExcludedSecretFile('vault.dpapi'), true);
  assert.equal(isExcludedSecretFile('server.key'), true);
  assert.equal(isExcludedSecretFile('report.md'), false);

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'ab-sandbox-'));
  try {
    const sb = await createJobSandbox('tg:123/../../evil', { sandboxRoot: tmpRoot, platform: 'linux', mode: 'file' });
    assert.ok(sb.jobDir.startsWith(tmpRoot));
    assert.equal(sanitizeJobId('tg:123/../../evil').includes('..'), false);
    assert.ok(sanitizeJobId('tg:123/../../evil').startsWith('tg_123_'));
    await writeFile(path.join(sb.jobDir, 'output.py'), 'print("ok")\n', 'utf8');
    await writeFile(path.join(sb.jobDir, '.env'), 'SECRET=123\n', 'utf8');
    await writeFile(path.join(sb.jobDir, 'private.pem'), 'KEY\n', 'utf8');

    const artifacts = await collectSandboxArtifacts(sb.jobDir, { beforeFiles: sb.beforeFiles });
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].filename, 'output.py');
    assert.equal(artifacts[0].mimeType, 'text/x-python');
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('codex ceiling policy enforces gpt-6-luna + low', () => {
  assert.ok(CODEX_CAP_ARGS.includes('model="gpt-6-luna"'));
  assert.ok(CODEX_CAP_ARGS.includes('model_reasoning_effort="low"'));
  assert.equal(CODEX_CAP_ARGS.some(a => /gpt-6-sol|high|xhigh/i.test(a)), false);
});

test('local bridge-router supports direct freellmapi and updated auto cascade', async () => {
  const attempted = [];
  const res = await routeLocalTask('hello', {
    provider: 'auto',
    mode: 'ask',
    source: 'telegram',
    executeProvider: async (candidate) => {
      attempted.push(candidate);
      if (candidate === 'freellmapi') return { status: 'succeeded', provider: 'freellmapi', output: 'ok' };
      return { status: 'failed', provider: candidate, error: 'unavailable' };
    },
  });
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(attempted, ['claude-code', 'dsh', 'goose', 'freellmapi']);
});

test('multi-hop deep web research fetches grounded search URLs and attaches long .md report artifact', async () => {
  const fetchedUrls = [];
  const longText = 'Detailed synthesis '.repeat(220);
  const fetchImpl = async (url) => {
    const u = String(url);
    fetchedUrls.push(u);
    if (u.includes('generativelanguage.googleapis.com')) {
      return new Response(JSON.stringify({
        candidates: [{
          content: { parts: [{ text: longText }] },
          groundingMetadata: {
            groundingChunks: [
              { web: { title: 'Source One', uri: 'https://example.com/one' } },
              { web: { title: 'Source Two', uri: 'https://example.org/two' } },
            ],
          },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://example.com/one') || u.startsWith('https://example.org/two')) {
      return new Response('<html><head><title>Page</title></head><body><p>Grounded page body</p></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: longText } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const res = await runTelegramSuperpower({
    prompt: '/deep latest fusion breakthroughs',
    env: { GEMINI_API_KEY: 'test-gemini', GROQ_API_KEY: 'test-groq', TELEGRAM_SUPERPOWER_ENABLED: '1' },
    fetchImpl,
  });
  assert.equal(res.ok, true);
  assert.ok(fetchedUrls.includes('https://example.com/one'));
  assert.ok(fetchedUrls.includes('https://example.org/two'));
  assert.equal(res.artifacts?.length, 1);
  assert.equal(res.artifacts[0].filename, 'research-report.md');
  assert.ok(maybeBuildResearchReportArtifact('short', { prompt: '/deep test report' }) !== null);
});
