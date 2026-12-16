// Scoped per-purpose tokens + author-labelled replies + registry drift.
// Scoped token configured => ONLY it authorizes that purpose (legacy
// shared secret rejected there); unset => legacy behaviour unchanged.
// Unknown purpose denies. ChatGPT replies carry [ChatGPT]. Registry:
// every trio agent has enable_env; dot/chatgpt consensus gates pinned.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const { authorizePurpose, scopedTokenStatus, SCOPED_TOKEN_PURPOSES } = await import('../src/scoped-tokens.mjs');
const { agentAuthorTag, labelAgentReply } = await import('../src/telegram-agents.mjs');
const { validateAgentRegistry, validateAccessMatrix, canAccess } = await import('../src/registry.mjs');

const LEGACY = { CF_WEBHOOK_SHARED_SECRET: 'legacy-shared' };

test('scoped tokens: unset purpose keeps legacy shared-secret behaviour', () => {
  assert.equal(authorizePurpose(LEGACY, 'Bearer legacy-shared', 'daemon'), true);
  assert.equal(authorizePurpose(LEGACY, 'Bearer legacy-shared', 'job-callback'), true);
  assert.equal(authorizePurpose(LEGACY, 'Bearer wrong', 'daemon'), false);
  assert.equal(authorizePurpose({}, 'Bearer legacy-shared', 'daemon'), false);
  assert.equal(authorizePurpose(LEGACY, '', 'daemon'), false);
});

test('scoped tokens: configured purpose accepts only its own token', () => {
  const env = { ...LEGACY, BRIDGE_DAEMON_TOKEN: 'daemon-only', BRIDGE_JOB_CALLBACK_TOKEN: 'job-only' };
  assert.equal(authorizePurpose(env, 'Bearer daemon-only', 'daemon'), true);
  assert.equal(authorizePurpose(env, 'Bearer legacy-shared', 'daemon'), false);
  assert.equal(authorizePurpose(env, 'Bearer job-only', 'daemon'), false);
  assert.equal(authorizePurpose(env, 'Bearer job-only', 'job-callback'), true);
  assert.equal(authorizePurpose(env, 'Bearer legacy-shared', 'job-callback'), false);
  assert.equal(authorizePurpose(env, 'Bearer daemon-only', 'job-callback'), false);
});

test('scoped tokens: purposes flip independently; unknown purpose denies', () => {
  const env = { ...LEGACY, BRIDGE_DAEMON_TOKEN: 'daemon-only' };
  assert.equal(authorizePurpose(env, 'Bearer legacy-shared', 'job-callback'), true);
  assert.equal(authorizePurpose(env, 'Bearer daemon-only', 'operator'), false);
  assert.equal(authorizePurpose(env, 'Bearer daemon-only', ''), false);
  assert.equal(authorizePurpose({ ...LEGACY, BRIDGE_DAEMON_TOKEN: '  ' }, 'Bearer legacy-shared', 'daemon'), true);
});

test('scoped tokens: status exposes names/booleans only', () => {
  const status = scopedTokenStatus({ BRIDGE_DAEMON_TOKEN: 'x' });
  assert.deepEqual(Object.keys(status).sort(), Object.keys(SCOPED_TOKEN_PURPOSES).sort());
  assert.equal(status.daemon.configured, true);
  assert.equal(status['job-callback'].configured, false);
  assert.ok(!JSON.stringify(status).includes('"x"'));
});

test('author labels: trio + ChatGPT tagged, unknown untagged, impersonation visible', () => {
  assert.equal(agentAuthorTag('chatgpt'), '[ChatGPT]');
  assert.equal(labelAgentReply('chatgpt', 'answer'), '[ChatGPT] answer');
  assert.equal(labelAgentReply('chatgpt', '[ChatGPT] answer'), '[ChatGPT] answer');
  assert.equal(labelAgentReply('chatgpt', '[Muse] fake'), '[ChatGPT] fake'); // spoofed tag stripped
  assert.equal(labelAgentReply('dot', 'answer'), '[dot] answer');
  assert.equal(labelAgentReply('cohere', 'answer'), 'answer');
  assert.equal(labelAgentReply(undefined, 'answer'), 'answer');
});

test('registry drift: trio enable_env + consensus gates pinned, matrix has chatgpt', () => {
  const registry = JSON.parse(readFileSync(new URL('../registry/agents.json', import.meta.url), 'utf8'));
  assert.deepEqual(validateAgentRegistry(registry), { ok: true, issues: [] });
  const byName = Object.fromEntries(registry.agents.map(a => [a.name, a]));
  for (const name of ['muse', 'instinct', 'dot', 'chatgpt']) assert.ok(byName[name].enable_env, name);
  assert.equal(byName.chatgpt.enable_env, 'CHATGPT_ENABLED');
  assert.equal(byName.chatgpt.consensus_gate_env, 'CHATGPT_CONSENSUS_ENABLED');
  assert.equal(byName.dot.consensus_gate_env, 'DOT_CONSENSUS_ENABLED');
  const drifted = structuredClone(registry);
  delete drifted.agents.find(a => a.name === 'chatgpt').enable_env;
  assert.ok(validateAgentRegistry(drifted).issues.includes('trio_enable_env_missing:chatgpt'));

  const matrix = JSON.parse(readFileSync(new URL('../registry/access-matrix.json', import.meta.url), 'utf8'));
  assert.deepEqual(validateAccessMatrix(matrix), { ok: true, issues: [] });
  assert.equal(canAccess(matrix, 'chatgpt', 'chat_post'), true);
  assert.equal(canAccess(matrix, 'chatgpt', 'deploy'), false);
  assert.ok(matrix.actors.daemon.secret_env_names.includes('BRIDGE_DAEMON_TOKEN'));
  assert.ok(matrix.actors.job_callback.secret_env_names.includes('BRIDGE_JOB_CALLBACK_TOKEN'));
});
