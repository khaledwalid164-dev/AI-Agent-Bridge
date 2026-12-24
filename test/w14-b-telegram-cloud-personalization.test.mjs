import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { resolveTelegramCommandPlane, resolveTelegramDispatchRoute } from '../src/telegram-command-plane.mjs';
import { runCloudExecutionForJob } from '../src/mcp.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('W14-B: /file and /doc route immediately to cloudflare-edge when laptop is closed (daemonsConnected=0)', () => {
  const env = { LOCAL_AGENT_EXEC_ENABLED: '1', GEMINI_API_KEY: 'fixture-key' };
  const offline = resolveTelegramDispatchRoute({
    effectiveText: '/file notes.md summary',
    env,
    isOwner: true,
    daemonsConnected: 0,
  });
  assert.equal(offline.executionPlane, 'cloudflare-edge');
  assert.equal(offline.isExplicitLocalTask, false);

  const online = resolveTelegramDispatchRoute({
    effectiveText: '/file notes.md summary',
    env,
    isOwner: true,
    daemonsConnected: 1,
  });
  assert.equal(online.executionPlane, 'local-daemon');
  assert.equal(online.isExplicitLocalTask, true);
});

test('W14-B: /agents summary cites open.er-api.com (not stale frankfurter) and /demo covers 24/7 laptop-off cloud + personalization', () => {
  const agents = resolveTelegramCommandPlane('/agents', { isOwner: true, arabic: false });
  assert.ok(agents?.handled);
  assert.match(agents.text, /open\.er-api\.com/);
  assert.doesNotMatch(agents.text, /frankfurter/i);

  const demoEn = resolveTelegramCommandPlane('/demo', { isOwner: false, arabic: false });
  assert.ok(demoEn?.handled);
  assert.match(demoEn.text, /laptop is closed|24\/7/i);
  assert.match(demoEn.text, /\/interests/);
  assert.match(demoEn.text, /\/preferences/);

  const demoAr = resolveTelegramCommandPlane('/demo', { isOwner: false, arabic: true });
  assert.ok(demoAr?.handled);
  assert.match(demoAr.text, /24\/7/);
  assert.match(demoAr.text, /\/interests/);
});

test('W14-B: runCloudExecutionForJob enriches normalizedUserContext safely with language, preferred_format, channel, active_tasks, and fallback conversation_summary', async () => {
  let capturedJob = null;
  const doState = {
    async claimJobForCloud() {
      return {
        lease_token: 7,
        lease_generation: 2,
        source: 'telegram',
        reply_target: 'telegram:12345:99',
        payload: { task: 'Continue my plan', user_id: 'u1', chat_id: '12345', language_code: 'ar' },
      };
    },
    getCloudExecutionContext() {
      return {
        profile: { preferred_name: 'Nour', preferred_model: 'gemini', language: 'ar', preferred_format: 'bullets' },
        interests: [{ topic: 'chemistry', category: 'science' }],
        memory_notes: [{ content: 'Prefers concise SI examples' }],
        active_tasks: [{ title: 'Review PR #247' }, 'Prepare demo'],
        recent_turns: [
          { role: 'user', content: 'Hi I am studying distillation' },
          { role: 'assistant', content: 'Great, let us review McCabe-Thiele.' },
        ],
      };
    },
    async getProviderHealthMap() { return {}; },
    async recordProviderHealth() {},
    async completeJob() { return { ok: true }; },
  };
  const state = () => doState;
  await runCloudExecutionForJob({
    env: { GEMINI_API_KEY: 'fixture', BRIDGE_STATE: { getByName: () => doState } },
    state,
    key: 'tg:w14b:1',
    decision: { control_mode: 'RUNNING', mode: 'router', target_agent: 'llm-mesh', source: 'telegram', fallback: true, task: 'Continue my plan' },
    daemonsConnected: 0,
    options: {
      executeOnCloud: async ({ job }) => {
        capturedJob = job;
        return { ok: true, output: 'Done', provider: 'gemini', latencyMs: 12 };
      },
    },
  });
  assert.ok(capturedJob?.userContext);
  assert.equal(capturedJob.userContext.language, 'ar');
  assert.equal(capturedJob.userContext.preferred_format, 'bullets');
  assert.equal(capturedJob.userContext.channel, 'telegram');
  assert.deepEqual(capturedJob.userContext.active_tasks, ['Review PR #247', 'Prepare demo']);
  assert.match(capturedJob.userContext.conversation_summary, /distillation/);
  assert.match(capturedJob.userContext.conversation_summary, /McCabe-Thiele/);
});

test('W14-B: telegram-superpower allowlists active_tasks & preferred_format and adapts tone without exposing tags', () => {
  const src = readFileSync(path.join(ROOT, 'src', 'telegram-superpower.mjs'), 'utf8');
  assert.match(src, /'active_tasks'/);
  assert.match(src, /'preferred_format'/);
  assert.match(src, /Adapt tone, depth, and examples/);
  assert.match(src, /without mentioning internal tags or raw profile fields/);
});
