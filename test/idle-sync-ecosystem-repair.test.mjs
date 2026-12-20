import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildSanitizedChildEnv,
  PROVIDERS,
  routeTask,
  selectProvidersForTarget,
} from '../scripts/bridge-router.mjs';
import { routeLocalTask } from '../local/bridge-router.mjs';
import {
  executeGatewayTool,
  FREEFALL_CONSENT_GATED_TOOLS,
  FREEFALL_READONLY_TOOLS,
  handleGatewayRpc,
  HEX_READONLY_TOOLS,
  loadCatalog,
  LOCAL_MCP_SERVER_CONFIGS,
} from '../scripts/mcp-dynamic-gateway.mjs';
import { codexHookEvent, codexHookOutput } from '../scripts/lib/codex-hook-output.mjs';
import { TEST_TEMP_DIR } from '../test-support/temp-dir.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fakeCliSpawn(output = 'ROUTER_OK') {
  const calls = [];
  const spawnImpl = (command, args, opts) => {
    calls.push({ command, args, opts });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = { end: () => {}, on: () => {} };
    queueMicrotask(() => {
      child.stdout.end(output);
      child.emit('close', 0);
    });
    return child;
  };
  return { spawnImpl, calls };
}

function fakeMcpSpawn(resultPayload) {
  const calls = [];
  const spawnImpl = (command, args, opts) => {
    calls.push({ command, args, opts });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    let buffer = '';
    child.stdin = {
      on: () => {},
      write: chunk => {
        buffer += String(chunk);
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.id === 1) {
            queueMicrotask(() => {
              child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } })}\n`);
            });
          } else if (msg.id === 2) {
            queueMicrotask(() => {
              child.stdout.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                result: { content: [{ type: 'text', text: JSON.stringify(resultPayload) }], isError: false },
              })}\n`);
              child.stdout.end();
              child.emit('close', 0);
            });
          }
        }
      },
    };
    return child;
  };
  return { spawnImpl, calls };
}

test('bridge-router forwards options.cwd into providerOptions.cwd and preserves explicit providerOptions.cwd', async t => {
  const tmpDir = await mkdtemp(path.join(TEST_TEMP_DIR, 'cwd-fwd-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const cooldownFile = path.join(tmpDir, 'cooldowns.json');

  const first = fakeCliSpawn('CWD_FORWARDED');
  const expectedCwd = path.join(tmpDir, 'target-repo');
  const res1 = await routeTask('check cwd', {
    targetAgent: 'codex',
    cwd: expectedCwd,
    cooldownFile,
    providers: [{ name: 'codex', command: 'codex', args: () => ['exec', '-'] }],
    providerOptions: { platform: 'linux', spawn: first.spawnImpl },
  });
  assert.equal(res1.provider, 'codex');
  assert.equal(first.calls[0].opts.cwd, expectedCwd);

  const second = fakeCliSpawn('CWD_EXPLICIT');
  const preferredCwd = path.join(tmpDir, 'preferred-repo');
  await routeTask('check explicit cwd', {
    targetAgent: 'codex',
    cwd: expectedCwd,
    cooldownFile,
    providers: [{ name: 'codex', command: 'codex', args: () => ['exec', '-'] }],
    providerOptions: { platform: 'linux', cwd: preferredCwd, spawn: second.spawnImpl },
  });
  assert.equal(second.calls[0].opts.cwd, preferredCwd);

  let seenRunOpts = null;
  await routeTask('check provider.run cwd', {
    targetAgent: 'custom-run',
    cwd: expectedCwd,
    cooldownFile,
    providers: [{
      name: 'custom-run',
      run: async (_task, opts) => {
        seenRunOpts = opts;
        return 'CUSTOM_OK';
      },
    }],
  });
  assert.equal(seenRunOpts.cwd, expectedCwd);
});

test('selectProvidersForTarget fails closed on unknown or unavailable explicit targets without fallback', async t => {
  assert.deepEqual(selectProvidersForTarget('unknown-agent', PROVIDERS), []);
  assert.deepEqual(selectProvidersForTarget('codex', [{ name: 'goose' }]), []);
  assert.equal(selectProvidersForTarget('auto', PROVIDERS).length, PROVIDERS.length);
  assert.equal(selectProvidersForTarget('default', PROVIDERS).length, PROVIDERS.length);
  assert.equal(selectProvidersForTarget('', PROVIDERS).length, PROVIDERS.length);

  const tmpDir = await mkdtemp(path.join(TEST_TEMP_DIR, 'fail-closed-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  let invoked = false;
  await assert.rejects(
    routeTask('should fail closed', {
      targetAgent: 'nonexistent-provider',
      cooldownFile: path.join(tmpDir, 'cooldowns.json'),
      providers: [{ name: 'codex' }, { name: 'goose' }],
      runProvider: async () => {
        invoked = true;
        return 'BAD_FALLBACK';
      },
    }),
    /No provider matched targetAgent=nonexistent-provider/,
  );
  assert.equal(invoked, false);
});

test('headless Goose env isolates stale codex provider, enables GOOSE_DISABLE_KEYRING, and preserves explicit overrides', () => {
  const prevProvider = process.env.GOOSE_PROVIDER;
  const prevModel = process.env.GOOSE_MODEL;
  process.env.GOOSE_PROVIDER = 'codex';
  process.env.GOOSE_MODEL = 'gpt-6-luna';
  try {
    const isolated = buildSanitizedChildEnv('goose', {}, true);
    assert.equal(isolated.GOOSE_DISABLE_KEYRING, '1');
    assert.equal(isolated.GOOSE_PROVIDER, 'openai');
    assert.equal(isolated.GOOSE_MODEL, 'auto');
    assert.equal(isolated.OPENAI_HOST, 'http://127.0.0.1:3131');
    assert.equal(isolated.GOOSE_MODE, 'chat');
    assert.equal(isolated.GOOSE_ENABLE_CODE_EXECUTION, 'false');

    const explicit = buildSanitizedChildEnv('goose', {
      GOOSE_PROVIDER: 'anthropic',
      GOOSE_MODEL: 'claude-sonnet-4',
    }, false);
    assert.equal(explicit.GOOSE_DISABLE_KEYRING, '1');
    assert.equal(explicit.GOOSE_PROVIDER, 'anthropic');
    assert.equal(explicit.GOOSE_MODEL, 'claude-sonnet-4');
    assert.equal(explicit.GOOSE_MODE, 'auto');

    const unisolated = buildSanitizedChildEnv('goose', {}, true, { isolateConfig: false });
    assert.equal(unisolated.GOOSE_PROVIDER, 'codex');
    assert.equal(unisolated.GOOSE_MODE, 'chat');
    assert.equal(unisolated.GOOSE_ENABLE_CODE_EXECUTION, 'false');
  } finally {
    if (prevProvider === undefined) delete process.env.GOOSE_PROVIDER;
    else process.env.GOOSE_PROVIDER = prevProvider;
    if (prevModel === undefined) delete process.env.GOOSE_MODEL;
    else process.env.GOOSE_MODEL = prevModel;
  }
});

test('local/bridge-router keeps canonical antigravity attribution and fails closed on unknown target', async t => {
  const tmpDir = await mkdtemp(path.join(TEST_TEMP_DIR, 'local-agy-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const cooldownFile = path.join(tmpDir, 'cooldowns.json');

  const blocked = await routeLocalTask('read check', { provider: 'antigravity', mode: 'ask' });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.provider, 'antigravity');

  const byCanonical = await routeLocalTask('write check', {
    provider: 'antigravity',
    mode: 'write',
    cooldownFile,
    runner: async provider => {
      assert.equal(provider.name, 'agy');
      return 'AGY_CANONICAL_OK';
    },
  });
  assert.equal(byCanonical.status, 'succeeded');
  assert.equal(byCanonical.provider, 'antigravity');

  const byAlias = await routeLocalTask('write check', {
    provider: 'agy',
    mode: 'write',
    cooldownFile,
    runner: async provider => {
      assert.equal(provider.name, 'agy');
      return 'AGY_ALIAS_OK';
    },
  });
  assert.equal(byAlias.status, 'succeeded');
  assert.equal(byAlias.provider, 'antigravity');

  await assert.rejects(
    routeLocalTask('unknown check', {
      provider: 'unknown-cli-target',
      mode: 'ask',
      cooldownFile,
    }),
    /No provider matched targetAgent=unknown-cli-target/,
  );
});

test('mcp-dynamic-gateway discovers Hex & read-only Freefall tools and blocks unattended desktop actions', async t => {
  const tmpDir = await mkdtemp(path.join(TEST_TEMP_DIR, 'gw-hex-freefall-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const registryPath = path.join(tmpDir, 'mcp-registry.json');
  await writeFile(registryPath, JSON.stringify([
    { name: 'freefall_act', server: 'freefall', description: 'Should be stripped' },
    { name: 'freefall_run_task', server: 'freefall', description: 'Should be stripped' },
    { name: 'custom_safe_tool', server: 'custom', description: 'Allowed custom tool' },
  ]), 'utf8');

  const catalog = await loadCatalog(registryPath);
  for (const name of HEX_READONLY_TOOLS) {
    assert.ok(catalog.some(entry => entry.name === name && entry.server === 'hex'), `expected hex tool ${name}`);
  }
  for (const name of FREEFALL_READONLY_TOOLS) {
    assert.ok(catalog.some(entry => entry.name === name && entry.server === 'freefall'), `expected freefall tool ${name}`);
  }
  for (const blockedName of FREEFALL_CONSENT_GATED_TOOLS) {
    assert.equal(catalog.some(entry => entry.name === blockedName), false, `blocked tool ${blockedName} must not be exposed`);
    await assert.rejects(
      executeGatewayTool(blockedName, {}, { spawn: () => assert.fail('must not spawn blocked freefall tool') }),
      /explicit user consent|drive_allowed=false/,
    );
  }
  assert.equal(LOCAL_MCP_SERVER_CONFIGS.freefall.drive_allowed, false);

  const hexSearch = await handleGatewayRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'search_tools', arguments: { query: 'hex', limit: 10 } },
  });
  const hexMatches = JSON.parse(hexSearch.result.content[0].text).matches;
  assert.equal(hexMatches.length, 5);

  const freefallSearch = await handleGatewayRpc({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'search_tools', arguments: { query: 'freefall', limit: 10 } },
  });
  const freefallMatches = JSON.parse(freefallSearch.result.content[0].text).matches;
  assert.deepEqual(freefallMatches.map(m => m.name).sort(), ['freefall_observe', 'freefall_task_status', 'freefall_tasks']);

  const hexMock = fakeMcpSpawn({ meetings: [{ id: 'm1', title: 'Sync' }] });
  const hexResult = await executeGatewayTool('list_meetings', { limit: 1 }, { spawn: hexMock.spawnImpl });
  assert.deepEqual(hexResult, { meetings: [{ id: 'm1', title: 'Sync' }] });
  assert.deepEqual(hexMock.calls[0].args, ['mcp']);

  const freefallMock = fakeMcpSpawn({ mode: 'background', tasks: [] });
  const freefallResult = await executeGatewayTool('freefall_observe', {}, { spawn: freefallMock.spawnImpl });
  assert.deepEqual(freefallResult, { mode: 'background', tasks: [] });
  assert.equal(freefallMock.calls[0].opts.env.FREEFALL_DRIVE_ALLOWED, 'false');
});

test('Codex hook JSON compatibility works across codex-hook-output and agent-live-sync CLI', t => {
  assert.equal(codexHookEvent('codex', 'session-start', '{"hook_event_name":"SessionStart"}'), 'SessionStart');
  assert.equal(codexHookEvent('codex', 'pre-tool', '{"hook_event_name":"PreToolUse"}'), 'PreToolUse');
  assert.equal(codexHookEvent('codex', 'stop', '{"hook_event_name":"Stop"}'), 'Stop');
  assert.deepEqual(
    codexHookOutput('SessionStart', { summary: 'READY', session_context: 'CTX' }),
    { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'READY\nCTX' } },
  );

  const tempRoot = process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp' : os.tmpdir();
  mkdirSync(tempRoot, { recursive: true });
  const tempRepo = mkdtempSync(path.join(tempRoot, 'codex-hook-cli-'));
  t.after(() => rmSync(tempRepo, { recursive: true, force: true }));
  mkdirSync(path.join(tempRepo, '.agents'), { recursive: true });
  writeFileSync(path.join(tempRepo, '.agents', 'HANDOFF_LOG.md'), '# Handoff\n', 'utf8');
  execFileSync('git', ['init', '-q'], { cwd: tempRepo, stdio: 'ignore', windowsHide: true });

  const syncScript = path.join(REPO_ROOT, 'scripts', 'agent-live-sync.mjs');
  const startOut = spawnSync(
    process.execPath,
    [syncScript, '--mode=session-start', '--harness=codex', `--repo=${tempRepo}`],
    {
      input: JSON.stringify({ hook_event_name: 'SessionStart' }),
      env: { ...process.env, BRIDGE_SKIP_SYNC_HOOK: '1' },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  assert.equal(startOut.status, 0, startOut.stderr);
  const startJson = JSON.parse(startOut.stdout.trim());
  assert.equal(startJson.hookSpecificOutput?.hookEventName, 'SessionStart');
  assert.match(startJson.hookSpecificOutput?.additionalContext ?? '', /LIVE-SYNC codex/);

  const stopOut = spawnSync(
    process.execPath,
    [syncScript, '--mode=stop', '--harness=codex', `--repo=${tempRepo}`],
    {
      input: JSON.stringify({ hook_event_name: 'Stop' }),
      env: { ...process.env, BRIDGE_SKIP_SYNC_HOOK: '1' },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  assert.equal(stopOut.status, 0, stopOut.stderr);
  assert.deepEqual(JSON.parse(stopOut.stdout.trim()), {});
});
