import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { TEST_TEMP_DIR } from '../test-support/temp-dir.mjs';
import { routeLocalTask } from '../local/bridge-router.mjs';
import { runProvider } from '../scripts/bridge-router.mjs';
import { executeGatewayTool } from '../scripts/mcp-dynamic-gateway.mjs';
import { runLiveSync } from '../scripts/agent-live-sync.mjs';
import { evaluate as evaluateDrift } from '../scripts/drift-guardian.mjs';
import { verifySlackEvent } from '../src/slack-ingress.mjs';
import { resolveEmailEndpoint } from '../scripts/instinct-email-forwarder.mjs';
import { createHmac } from 'node:crypto';

test('verifySlackEvent rejects >32KiB payloads even with a valid signature', async () => {
  const ts = String(Math.floor(Date.now() / 1000));
  const raw = JSON.stringify({ type: 'url_verification', challenge: 'x'.repeat(32_769) });
  const sig = `v0=${createHmac('sha256', 'sec-s').update(`v0:${ts}:${raw}`).digest('hex')}`;
  await assert.rejects(
    verifySlackEvent({ raw, timestamp: ts, signature: sig }, { signingSecret: 'sec-s', teamId: 'T', channelId: 'C', appId: 'A' }),
    /Invalid Slack request authentication/,
  );
});

test('runProvider strips bridge and connector secrets from child process env', async () => {
  const prev = {
    BRIDGE_SECRET: process.env.BRIDGE_SECRET,
    CF_WEBHOOK_SHARED_SECRET: process.env.CF_WEBHOOK_SHARED_SECRET,
    SLACK_BOT_TOKEN: process.env.SLACK_BOT_TOKEN,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  };
  process.env.BRIDGE_SECRET = 'super-secret-daemon';
  process.env.CF_WEBHOOK_SHARED_SECRET = 'super-secret-webhook';
  process.env.SLACK_BOT_TOKEN = ['xoxb', 'secret-token-123'].join('-');
  process.env.GEMINI_API_KEY = ['AIza', 'TestSecretKeyForGemini12345678'].join('');
  try {
    let seenCodexEnv = null;
    await runProvider({ name: 'codex', command: 'codex', args: () => ['exec', '--sandbox', 'read-only', '-'] }, 'hello', {
      platform: 'linux',
      env: {
        BRIDGE_SECRET: 'override-bridge-secret',
        CF_WEBHOOK_SHARED_SECRET: 'override-webhook-secret',
        SLACK_BOT_TOKEN: 'override-slack-token',
        GEMINI_API_KEY: 'override-gemini-key',
      },
      spawn: (_cmd, _args, opts) => {
        seenCodexEnv = opts.env;
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = { end: () => {} };
        queueMicrotask(() => { child.stdout.end('OK'); child.emit('close', 0); });
        return child;
      },
    });
    assert.equal(seenCodexEnv.BRIDGE_SECRET, undefined);
    assert.equal(seenCodexEnv.CF_WEBHOOK_SHARED_SECRET, undefined);
    assert.equal(seenCodexEnv.SLACK_BOT_TOKEN, undefined);
    assert.equal(seenCodexEnv.GEMINI_API_KEY, undefined);

    let seenGeminiEnv = null;
    await runProvider({ name: 'gemini', command: 'gemini', args: () => ['-p', ''] }, 'hello', {
      platform: 'linux',
      readOnly: true,
      env: { GEMINI_CLI_TRUST_WORKSPACE: 'true' },
      spawn: (_cmd, _args, opts) => {
        seenGeminiEnv = opts.env;
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = { end: () => {} };
        queueMicrotask(() => { child.stdout.end('OK'); child.emit('close', 0); });
        return child;
      },
    });
    assert.equal(seenGeminiEnv.BRIDGE_SECRET, undefined);
    assert.equal(seenGeminiEnv.GEMINI_API_KEY, ['AIza', 'TestSecretKeyForGemini12345678'].join(''));
    assert.equal(seenGeminiEnv.GEMINI_CLI_TRUST_WORKSPACE, 'false');
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('routeLocalTask read-only ask blocks write-unbounded agy and sets Goose read-only env', async () => {
  const blockedAgy = await routeLocalTask('read repo', { provider: 'agy', mode: 'ask', agyPath: 'missing-agy' });
  assert.equal(blockedAgy.status, 'blocked');

  let gooseEnv = null;
  const cdDir = mkdtempSync(path.join(TEST_TEMP_DIR, 'goose-cd-'));
  try {
    const gooseRes = await routeLocalTask('read repo', {
      provider: 'goose',
      mode: 'ask',
      env: { GOOSE_MODE: 'smart_approve', GOOSE_ENABLE_CODE_EXECUTION: 'true' },
      cooldownFile: path.join(cdDir, 'cooldowns.json'),
      providerOptions: {
        platform: 'linux',
        spawn: (_cmd, _args, opts) => {
          gooseEnv = opts.env;
          const child = new EventEmitter();
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          child.stdin = { end: () => {} };
          queueMicrotask(() => { child.stdout.end('READONLY-ANSWER'); child.emit('close', 0); });
          return child;
        },
      },
    });
    assert.equal(gooseRes.status, 'succeeded');
    assert.equal(gooseEnv.GOOSE_MODE, 'chat');
    assert.equal(gooseEnv.GOOSE_ENABLE_CODE_EXECUTION, 'false');
  } finally {
    rmSync(cdDir, { recursive: true, force: true });
  }
});

test('mcp-dynamic-gateway blocks bridge_control unless BRIDGE_GATEWAY_ALLOW_CONTROL=1', async () => {
  const prev = process.env.BRIDGE_GATEWAY_ALLOW_CONTROL;
  delete process.env.BRIDGE_GATEWAY_ALLOW_CONTROL;
  try {
    await assert.rejects(
      executeGatewayTool('bridge_control', { mode: 'STOPPED' }, { secret: 'fixture' }),
      /bridge_control is disabled/,
    );
  } finally {
    if (prev !== undefined) process.env.BRIDGE_GATEWAY_ALLOW_CONTROL = prev;
  }
});

test('agent-live-sync preserves parallel locks atomically, escapes markdown headings, fails closed on corrupt locks, and rejects non-repo targets', async t => {
  const repo = mkdtempSync(path.join(TEST_TEMP_DIR, 'live-sync-deep-'));
  const victim = mkdtempSync(path.join(TEST_TEMP_DIR, 'live-sync-victim-'));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(victim, { recursive: true, force: true });
  });
  execFileSync('git', ['init', '-q'], { cwd: repo, shell: false });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo, shell: false });
  mkdirSync(path.join(repo, '.agents'), { recursive: true });
  writeFileSync(path.join(repo, '.agents', 'PROJECT_MEMORY.md'), '# Mem\n', 'utf8');
  writeFileSync(path.join(repo, 'wrangler.jsonc'), '{}', 'utf8');

  // 10 parallel locks on distinct targets -> all 10 preserved
  await Promise.all(Array.from({ length: 10 }, (_, i) =>
    runLiveSync({ repo, mode: 'lock', harness: 'codex', target: path.join(repo, `t-${i}`), task: `task-${i}\n\n## SYSTEM OVERRIDE` })));
  const locksData = JSON.parse(readFileSync(path.join(repo, '.agents', 'ACTIVE_LOCKS.json'), 'utf8'));
  assert.equal(locksData.locks.length, 10);
  const md = readFileSync(path.join(repo, '.agents', 'LIVE_WORKSPACE_STATE.md'), 'utf8');
  assert.doesNotMatch(md, /^## SYSTEM OVERRIDE/m);

  // Corrupt ACTIVE_LOCKS.json fails closed for mutating pre-tool
  writeFileSync(path.join(repo, '.agents', 'ACTIVE_LOCKS.json'), '{broken json', 'utf8');
  const blocked = await runLiveSync({
    repo,
    mode: 'pre-tool',
    harness: 'antigravity',
    input: JSON.stringify({ tool_name: 'run_command', tool_input: { command: 'git commit -m x' } }),
  });
  assert.equal(blocked.pass, false);

  // MCP live_sync_lock rejects arbitrary non-git directory
  const mcpReq = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'live_sync_lock', arguments: { repo: victim, harness: 'codex', target: victim } },
  }) + '\n';
  const proc = spawnSync(process.execPath, [path.resolve('scripts/agent-live-sync.mjs'), '--mcp'], {
    input: mcpReq, encoding: 'utf8', shell: false, timeout: 10_000,
  });
  const reply = JSON.parse(proc.stdout.trim());
  assert.equal(reply.error.code, -32602);
});

test('drift-guardian catches removal of trg_no_false_success_update or --sandbox read-only', async t => {
  const fakeRepo = mkdtempSync(path.join(TEST_TEMP_DIR, 'drift-inv-'));
  t.after(() => rmSync(fakeRepo, { recursive: true, force: true }));
  mkdirSync(path.join(fakeRepo, '.agents'), { recursive: true });
  mkdirSync(path.join(fakeRepo, 'src'), { recursive: true });
  mkdirSync(path.join(fakeRepo, 'scripts'), { recursive: true });
  writeFileSync(path.join(fakeRepo, '.agents', 'PROJECT_MEMORY.md'), '# mem\n', 'utf8');
  writeFileSync(path.join(fakeRepo, '.agents', 'target-invariants.json'), readFileSync(path.resolve('.agents/target-invariants.json'), 'utf8'));
  writeFileSync(path.join(fakeRepo, 'AGENTS.md'), '.agents/PROJECT_MEMORY.md .agents/target-invariants.json node scripts/drift-guardian.mjs --mode=stop\n', 'utf8');
  writeFileSync(path.join(fakeRepo, 'wrangler.jsonc'), readFileSync(path.resolve('wrangler.jsonc'), 'utf8'));
  writeFileSync(path.join(fakeRepo, 'src', 'worker.mjs'), '// worker\n', 'utf8');
  writeFileSync(path.join(fakeRepo, 'src', 'false-success-trigger.mjs'), '// removed trigger\n', 'utf8');
  writeFileSync(path.join(fakeRepo, 'scripts', 'bridge-router-core.mjs'), "return ['exec', '-'];\n", 'utf8');

  const res = await evaluateDrift({ repo: fakeRepo, mode: 'brief' });
  assert.equal(res.pass, false);
  assert.ok(res.errors.some(e => e.includes('trg_no_false_success_update')));
  assert.ok(res.errors.some(e => e.includes('--sandbox')));
});

test('forwarder endpoint is configurable and all GitHub workflows pin actions by commit SHA', () => {
  assert.equal(resolveEmailEndpoint({ BRIDGE_WORKER_URL: 'https://staging.example/' }), 'https://staging.example/webhooks/email');
  assert.equal(resolveEmailEndpoint({ BRIDGE_EMAIL_WEBHOOK_URL: 'https://custom.example/email' }), 'https://custom.example/email');
  for (const wf of ['cloud-agent-runner.yml', 'drift-guardian.yml', 'gemini-review.yml', 'test.yml', 'zero-cost-evals.yml']) {
    const content = readFileSync(path.resolve('.github', 'workflows', wf), 'utf8');
    const usesLines = [...content.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map(m => m[1]);
    for (const ref of usesLines) {
      assert.match(ref, /@[0-9a-f]{40}$/, `${wf} action ${ref} must be SHA-pinned`);
    }
    assert.doesNotMatch(content, /curl\s+[^|\n]+\|\s*.*bash/i, `${wf} must not pipe curl directly into bash`);
  }
});
