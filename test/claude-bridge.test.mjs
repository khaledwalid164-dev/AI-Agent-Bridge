import test from 'node:test';
import assert from 'node:assert/strict';
import { buildClaudeArgs, buildClaudeChildEnv, resolveClaudeInvocation, runClaudeCode } from '../local/providers/claude-bridge.mjs';
import { routeLocalTask } from '../local/bridge-router.mjs';
import { buildSanitizedChildEnv, selectProvidersForTarget } from '../scripts/bridge-router.mjs';
import { runLiveSync } from '../scripts/agent-live-sync.mjs';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

test('runClaudeCode enforces read-only confinement, E:\\AI-Workspace\\claude-home, and fails closed without FreeLLMAPI key', async () => {
  const missingKey = await runClaudeCode('inspect bridge', {
    mode: 'ask',
    useVault: false,
    syncLive: false,
    baseEnv: { ANTHROPIC_AUTH_TOKEN: '', FREELLMAPI_UNIFIED_KEY: '' },
    extraEnv: {},
  });
  assert.equal(missingKey.status, 'failed');
  assert.match(missingKey.error, /No FreeLLMAPI key configured/i);

  const readOnlyArgs = buildClaudeArgs({ readOnly: true, model: 'claude-haiku-4-5', mcpConfigPath: 'E:\\AI-Workspace\\claude-home\\mcp.json' });
  assert.ok(readOnlyArgs.includes('--permission-mode'));
  assert.equal(readOnlyArgs[readOnlyArgs.indexOf('--permission-mode') + 1], 'plan');
  assert.ok(readOnlyArgs.includes('--disallowedTools'));

  const env = buildClaudeChildEnv({
    platform: 'win32',
    readOnly: true,
    baseEnv: { CLAUDE_CONFIG_DIR: 'C:\\Outside\\evil', GEMINI_API_KEY: 'gem-secret', OPENROUTER_API_KEY: 'or-secret' },
    extraEnv: { FREELLMAPI_UNIFIED_KEY: 'freellmapi-test-token-123' },
  });
  assert.equal(env.CLAUDE_CONFIG_DIR, 'E:\\AI-Workspace\\claude-home');
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:3131');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'freellmapi-test-token-123');
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.OPENROUTER_API_KEY, undefined);

  const resolved = resolveClaudeInvocation({ CLAUDE_BIN: 'E:\\custom\\claude.exe' }, p => p === 'E:\\custom\\claude.exe');
  assert.equal(resolved.command, 'E:\\custom\\claude.exe');
});

test('runClaudeCode executes cleanly via FreeLLMAPI and redacts secrets on error', async () => {
  const ok = await runClaudeCode('status check', {
    mode: 'review',
    useVault: false,
    syncLive: false,
    baseEnv: { FREELLMAPI_UNIFIED_KEY: 'freellmapi-secret-xyz' },
    runner: async (spec, task, opts) => {
      assert.equal(spec.name, 'claude-code');
      assert.equal(opts.readOnly, true);
      assert.equal(opts.env.ANTHROPIC_AUTH_TOKEN, 'freellmapi-secret-xyz');
      assert.match(task, /status check/);
      return 'CLAUDE_MOCK_OK';
    },
  });
  assert.equal(ok.status, 'succeeded');
  assert.equal(ok.provider, 'claude-code');
  assert.equal(ok.output, 'CLAUDE_MOCK_OK');

  const routed = await routeLocalTask('audit via claude', {
    provider: 'claude',
    mode: 'ask',
    useVault: false,
    syncLive: false,
    baseEnv: { FREELLMAPI_UNIFIED_KEY: 'freellmapi-secret-xyz' },
    runner: async () => 'ROUTED_CLAUDE_OK',
  });
  assert.equal(routed.status, 'succeeded');
  assert.equal(routed.provider, 'claude-code');

  const failed = await runClaudeCode('status check', {
    mode: 'ask',
    useVault: false,
    syncLive: false,
    baseEnv: { FREELLMAPI_UNIFIED_KEY: 'freellmapi-secret-xyz' },
    runner: async () => { throw new Error('auth failed with freellmapi-secret-xyz'); },
  });
  assert.equal(failed.status, 'failed');
  assert.ok(!failed.error.includes('freellmapi-secret-xyz'));
});

test('bridge-router and agent-live-sync wire claude-code safely with secret isolation', async t => {
  const selected = selectProvidersForTarget('claude-code');
  assert.deepEqual(selected.map(p => p.name), ['claude-code']);
  const aliasSelected = selectProvidersForTarget('claude');
  assert.deepEqual(aliasSelected.map(p => p.name), ['claude-code']);

  const claudeEnv = buildSanitizedChildEnv('claude-code', {
    FREELLMAPI_UNIFIED_KEY: 'free-key',
    ANTHROPIC_AUTH_TOKEN: 'anth-tok',
    GROQ_API_KEY: 'groq-secret',
  });
  assert.equal(claudeEnv.FREELLMAPI_UNIFIED_KEY, 'free-key');
  assert.equal(claudeEnv.ANTHROPIC_AUTH_TOKEN, 'anth-tok');
  assert.equal(claudeEnv.GROQ_API_KEY, undefined);

  const codexEnv = buildSanitizedChildEnv('codex', {
    FREELLMAPI_UNIFIED_KEY: 'free-key',
    ANTHROPIC_AUTH_TOKEN: 'anth-tok',
    ANTHROPIC_API_KEY: 'anth-api',
  });
  assert.equal(codexEnv.FREELLMAPI_UNIFIED_KEY, undefined);
  assert.equal(codexEnv.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(codexEnv.ANTHROPIC_API_KEY, undefined);

  const tempRoot = process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp' : os.tmpdir();
  mkdirSync(tempRoot, { recursive: true });
  const tempRepo = mkdtempSync(path.join(tempRoot, 'claude-sync-'));
  t.after(() => rmSync(tempRepo, { recursive: true, force: true }));
  mkdirSync(path.join(tempRepo, '.agents'), { recursive: true });
  writeFileSync(path.join(tempRepo, '.agents', 'HANDOFF_LOG.md'), '# Handoff\n', 'utf8');
  execFileSync('git', ['init', '-q'], { cwd: tempRepo, stdio: 'ignore', windowsHide: true });
  const syncRes = await runLiveSync({ mode: 'session-start', harness: 'claude-code', repo: tempRepo, workspaceRoot: tempRoot });
  assert.equal(syncRes.pass, true);
  assert.equal(syncRes.state.harness, 'claude-code');
  assert.ok(Array.isArray(syncRes.state.workspace.claude_skills));
  assert.ok(Array.isArray(syncRes.state.workspace.dsh_skills));
  assert.ok(Array.isArray(syncRes.state.workspace.goose_skills));
  assert.match(syncRes.summary, /Claude/);

  const { handleIngress } = await import('../src/ingress.mjs');
  const badUtf8Res = await handleIngress(
    new Request('https://bridge.example/webhooks/linear', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: new Uint8Array([0xff, 0xfe]),
    }),
    { LINEAR_WEBHOOK_SECRET: 'linear-secret', BRIDGE_STATE: { getByName: () => ({}) } },
  );
  assert.equal(badUtf8Res.status, 400);

  const { executeGatewayTool, handleGatewayRpc } = await import('../scripts/mcp-dynamic-gateway.mjs');
  await assert.rejects(
    executeGatewayTool('bridge_status', {}, { endpoint: 'http://evil.example.com', secret: 'tok' }),
    /HTTPS/,
  );
  const rpcOut = await handleGatewayRpc({
    jsonrpc: '2.0',
    id: 99,
    method: 'tools/call',
    params: { name: 'execute_tool', arguments: { name: 'bridge_unlisted', args: { check: true } } },
  });
  assert.equal(rpcOut.result?.isError, true);
  assert.match(rpcOut.result?.content?.[0]?.text || '', /allowlist/);

  const { isCloudEligible, executeOnCloud } = await import('../src/cloud-executor.mjs');
  assert.equal(isCloudEligible({ targetAgent: 'claude-code', daemonsConnected: 0, env: { ZAI_API_KEY: 'z' } }), true);
  assert.equal(isCloudEligible({ targetAgent: 'claude-code', daemonsConnected: 1, env: { ZAI_API_KEY: 'z' } }), false);
  const offlineRes = await executeOnCloud({
    env: { ZAI_API_KEY: 'z-test' },
    job: { task: 'Reply CLAUDE_CLOUD_FALLBACK_OK', mode: 'ask', target_agent: 'claude-code' },
    daemonsConnected: 0,
    fetchImpl: async () => Response.json({ choices: [{ message: { content: 'CLAUDE_CLOUD_FALLBACK_OK' } }] }),
  });
  assert.match(offlineRes.output, /local Claude Code runtime was offline/i);
  assert.match(offlineRes.output, /CLAUDE_CLOUD_FALLBACK_OK/);

  const { handleOAuthRequest } = await import('../src/oauth-mcp.mjs');
  const badBasic = Buffer.from([0xff, 0xfe, 0x3a, 0x73, 0x65, 0x63]).toString('base64');
  const badAuthRes = await handleOAuthRequest(
    new Request('https://bridge.example/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${badBasic}` },
      body: 'grant_type=authorization_code&code=abc',
    }),
    {},
    () => null,
  );
  assert.equal(badAuthRes.status, 400);

  const museSync = await runLiveSync({ mode: 'session-start', harness: 'muse', repo: tempRepo, workspaceRoot: tempRoot });
  assert.equal(museSync.pass, true);
  assert.equal(museSync.state.harness, 'muse');
  assert.match(museSync.summary, /Muse/);
});
