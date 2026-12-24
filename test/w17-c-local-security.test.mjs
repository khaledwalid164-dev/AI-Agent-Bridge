import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { routeLocalTask } from '../local/bridge-router.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const TEMP_BASE = process.env.TMP || process.env.TEMP || os.tmpdir();

test('chemeng-core-mcp requirements pins fastmcp>=3.4.10 for GHSA-7xgj-8392-5q4r', () => {
  const reqs = readFileSync(path.join(REPO_ROOT, 'plugins/chemeng-core-mcp/requirements.txt'), 'utf8');
  const lines = reqs.trim().split(/\r?\n/);
  assert.equal(lines[0], 'fastmcp>=3.4.10');
  assert.ok(lines.includes('CoolProp>=6.6.0'));
  assert.ok(lines.includes('cantera>=3.2.0'));
  assert.ok(lines.includes('thermo>=0.2.27'));
  assert.ok(lines.includes('chemicals>=1.1.5'));
});

test('run-claude-dpapi.ps1 defaults $Model to auto and does not map auto to retired Claude models', () => {
  const ps1 = readFileSync(path.join(REPO_ROOT, 'scripts/run-claude-dpapi.ps1'), 'utf8');
  assert.match(
    ps1,
    /\[ValidateSet\('auto',\s*'qwen3\.8-flash-next',\s*'deepseek-v4\.1-flash-1017',\s*'claude-haiku-4-5',\s*'claude-sonnet-4-5',\s*'claude-opus-4-5',\s*'fusion'\)\]\[string\]\$Model\s*=\s*'auto'/,
  );
  assert.match(ps1, /\$selectedModel\s*=\s*if\s*\(\$Model\s*-eq\s*'auto'\)\s*\{\s*'auto'\s*\}\s*else\s*\{\s*\$Model\s*\}/);
  assert.doesNotMatch(ps1, /if\s*\(\$Model\s*-eq\s*'auto'\)\s*\{[^}]*(?:claude-haiku-4-5|claude-sonnet-4-5)/);
});

test('routeLocalTask truncates huge provider error dumps to 300 chars per candidate', async () => {
  const hugeModelSpam = Array.from({ length: 369 }, (_, i) => `invalid-model-${i}`).join(', ');
  assert.ok(hugeModelSpam.length > 3000);

  await assert.rejects(
    routeLocalTask('check truncation', {
      provider: 'auto',
      mode: 'ask',
      env: { BRIDGE_AUTO_PROVIDERS: 'dsh,goose' },
      executeProvider: async name => {
        if (name === 'dsh') return { status: 'failed', provider: 'dsh', error: `DSH_ERR:${hugeModelSpam}` };
        throw new Error(`GOOSE_ERR:${hugeModelSpam}`);
      },
    }),
    err => {
      assert.match(err.message, /^No local or HTTP provider completed the task\./);
      const detail = err.message.replace(/^No local or HTTP provider completed the task\.\s*/, '');
      const segments = detail.split(' | ');
      assert.equal(segments.length, 2);
      for (const seg of segments) {
        const msgPart = seg.slice(seg.indexOf(': ') + 2);
        assert.equal(msgPart.length, 300);
      }
      assert.ok(err.message.length < 700);
      return true;
    },
  );
});

test('routeLocalTask sets GOOSE_MODEL=auto when FREELLMAPI_UNIFIED_KEY is present and no GOOSE_MODEL is set', async t => {
  const tmpDir = mkdtempSync(path.join(TEMP_BASE, 'w17-c-goose-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const cooldownFile = path.join(tmpDir, 'cooldowns.json');
  const makeSpawn = (outText, onEnv) => (_cmd, _args, opts) => {
    onEnv(opts.env);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = { end: () => {} };
    queueMicrotask(() => {
      child.stdout.end(outText);
      child.emit('close', 0);
    });
    return child;
  };

  let capturedEnv = null;
  const res = await routeLocalTask('goose auto model check', {
    provider: 'goose',
    mode: 'ask',
    useVault: false,
    cooldownFile,
    env: { FREELLMAPI_UNIFIED_KEY: 'local-freellmapi-fixture' },
    providerOptions: {
      platform: 'linux',
      spawn: makeSpawn('GOOSE_AUTO_MODEL_OK', env => { capturedEnv = env; }),
    },
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(capturedEnv.GOOSE_MODEL, 'auto');

  let explicitEnv = null;
  await routeLocalTask('goose explicit model check', {
    provider: 'goose',
    mode: 'ask',
    useVault: false,
    cooldownFile,
    env: { FREELLMAPI_UNIFIED_KEY: 'local-freellmapi-fixture', GOOSE_MODEL: 'qwen3.8-flash-next' },
    providerOptions: {
      platform: 'linux',
      spawn: makeSpawn('GOOSE_EXPLICIT_MODEL_OK', env => { explicitEnv = env; }),
    },
  });
  assert.equal(explicitEnv.GOOSE_MODEL, 'qwen3.8-flash-next');
});

test('routeLocalTask respects BRIDGE_AUTO_DISABLE_CODEX=1 and BRIDGE_AUTO_PROVIDERS', async () => {
  const noCodexTried = [];
  const noCodexRes = await routeLocalTask('skip slow codex', {
    provider: 'auto',
    mode: 'ask',
    env: { BRIDGE_AUTO_DISABLE_CODEX: '1' },
    executeProvider: async name => {
      noCodexTried.push(name);
      if (name === 'freellmapi') return { status: 'succeeded', provider: 'freellmapi', output: 'FAST_OK' };
      return { status: 'failed', provider: name, error: `${name} failed` };
    },
  });
  assert.equal(noCodexRes.output, 'FAST_OK');
  assert.deepEqual(noCodexTried, ['dsh', 'goose', 'freellmapi']);
  assert.equal(noCodexTried.includes('chatgpt'), false);
  assert.equal(noCodexTried.includes('codex'), false);

  const customTried = [];
  const customRes = await routeLocalTask('custom order', {
    provider: 'auto',
    mode: 'ask',
    env: { BRIDGE_AUTO_PROVIDERS: 'freellmapi, bogus-provider, dsh' },
    executeProvider: async name => {
      customTried.push(name);
      if (name === 'dsh') return { status: 'succeeded', provider: 'dsh', output: 'CUSTOM_OK' };
      return { status: 'failed', provider: name, error: `${name} failed` };
    },
  });
  assert.equal(customRes.output, 'CUSTOM_OK');
  assert.deepEqual(customTried, ['freellmapi', 'dsh']);

  const combinedTried = [];
  const combinedRes = await routeLocalTask('disable codex overrides custom list', {
    provider: 'auto',
    mode: 'ask',
    env: { BRIDGE_AUTO_PROVIDERS: 'chatgpt,codex,goose,dsh', BRIDGE_AUTO_DISABLE_CODEX: '1' },
    executeProvider: async name => {
      combinedTried.push(name);
      if (name === 'dsh') return { status: 'succeeded', provider: 'dsh', output: 'FILTERED_OK' };
      return { status: 'failed', provider: name, error: `${name} failed` };
    },
  });
  assert.equal(combinedRes.output, 'FILTERED_OK');
  assert.deepEqual(combinedTried, ['goose', 'dsh']);
});
