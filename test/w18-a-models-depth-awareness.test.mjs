import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildLiveSelfAwarenessDirective,
  classifyResponseDepth,
} from '../src/telegram-response-depth.mjs';
import {
  buildTelegramAgentsSummaryReply,
  buildTelegramHelpReply,
  parseDirectCloudCommand,
  projectCommandPlaneTargets,
  resolveTelegramCommandPlane,
  resolveTelegramDispatchRoute,
} from '../src/telegram-command-plane.mjs';
import {
  buildEnrichedCloudMessages,
  executeOnCloud,
  isCloudEligible,
} from '../src/cloud-executor.mjs';

test('W18-A: classifyResponseDepth handles EN/AR exact, concise, balanced, deep & document', () => {
  const exAr = classifyResponseDepth('2+2 كام؟ رقم فقط');
  assert.equal(exAr.mode, 'exact');
  assert.equal(exAr.maxTokens, 700);
  assert.equal(exAr.wantAutoDoc, false);

  const exEn = classifyResponseDepth('Give me Python sort code only, no explanation');
  assert.equal(exEn.mode, 'exact');

  const doc = classifyResponseDepth('اعمل لي تقرير كامل وملف pdf عن التقطير');
  assert.equal(doc.mode, 'document');
  assert.equal(doc.wantAutoDoc, true);
  assert.equal(doc.maxTokens, 4096);

  const deep = classifyResponseDepth('اشرحلي كل خطوة بالتفصيل', { preferredFormat: 'detailed' });
  assert.equal(deep.mode, 'deep');
  assert.equal(deep.wantAutoDoc, true);

  const concise = classifyResponseDepth('capital of Egypt', { preferredFormat: 'concise' });
  assert.equal(concise.mode, 'concise');

  const balanced = classifyResponseDepth('Can you help me understand vapor-liquid equilibrium and practical tips for my quiz?');
  assert.equal(balanced.mode, 'balanced');
});

test('W18-A: buildLiveSelfAwarenessDirective reports honest live fleet, laptop state & paused/disabled agents', () => {
  const text = buildLiveSelfAwarenessDirective({
    env: { GEMINI_API_KEY: 'k', GROQ_API_KEY: 'g', AI: { run: () => {} } },
    isOwner: true,
    daemonsConnected: 0,
    depthPlan: classifyResponseDepth('code only'),
  });
  assert.match(text, /Gemini 3\.x/);
  assert.match(text, /GPT-OSS-120B/);
  assert.match(text, /offline/i);
  assert.match(text, /Muse is paused_by_owner/i);
  assert.match(text, /Codex is disabled/i);
  assert.match(text, /EXACT\/STRICT/);
});

test('W18-A: computeGateInfo marks live cloud targets on, /agents shows cloud fleet, EN/AR /help match', () => {
  const env = { GEMINI_API_KEY: 'k', GROQ_API_KEY: 'g', COHERE_API_KEY: 'c', ZAI_API_KEY: 'z', AI: { run: () => {} }, MEDIA_GEN_ENABLED: '1' };
  const rows = projectCommandPlaneTargets(env);
  const byName = new Map(rows.map(r => [r.name, r]));
  assert.equal(byName.get('gemini').gate_on, true);
  assert.equal(byName.get('antigravity-cloud').gate_on, true);
  assert.equal(byName.get('workers-ai').gate_on, true);
  assert.equal(byName.get('llm-mesh').gate_on, true);
  assert.equal(byName.get('chatgpt').gate_on, true);

  const summary = buildTelegramAgentsSummaryReply({ env, doStatus: { daemons_connected: 0 } });
  assert.match(summary, /Live 24\/7 Cloud Fleet/);
  assert.match(summary, /Gemini 3\.x/);
  assert.match(summary, /GPT-OSS-120B/);
  assert.match(summary, /paused_by_owner/);

  const helpAr = buildTelegramHelpReply({ isOwner: true, arabic: true, env });
  const helpEn = buildTelegramHelpReply({ isOwner: true, arabic: false, env });
  assert.match(helpAr, /42 هدف مسجل/);
  assert.match(helpEn, /42 registry targets/);

  const guestHelp = buildTelegramHelpReply({ isOwner: false, arabic: false, env });
  assert.match(guestHelp, /\/gemini/);
  assert.match(guestHelp, /\/chatgpt/);
  assert.match(guestHelp, /\/plans/);
  assert.match(guestHelp, /\/study/);
});

test('W18-A: direct cloud commands route cleanly and bare usage works', () => {
  assert.equal(parseDirectCloudCommand('/gemini explain entropy')?.targetAgent, 'antigravity-cloud');
  assert.equal(parseDirectCloudCommand('/chatgpt 2+2')?.targetAgent, 'chatgpt-cloud');
  assert.equal(parseDirectCloudCommand('/groq hello')?.targetAgent, 'groq');
  assert.equal(resolveTelegramCommandPlane('/gemini explain entropy', { isOwner: false }), null);
  assert.equal(resolveTelegramCommandPlane('/chatgpt 2+2', { isOwner: false })?.handled, undefined);
  assert.equal(resolveTelegramCommandPlane('/gif waves', { isOwner: false }), null);
  assert.equal(resolveTelegramCommandPlane('/pdf report', { isOwner: false }), null);
  assert.equal(resolveTelegramCommandPlane('/plans', { isOwner: false }), null);
  assert.equal(resolveTelegramCommandPlane('/study thermo', { isOwner: false }), null);
  assert.equal(resolveTelegramCommandPlane('/gemini', { isOwner: false })?.handled, true);

  const route = resolveTelegramDispatchRoute({ effectiveText: '/chatgpt 2+2 رقم فقط', env: { GROQ_API_KEY: 'g' }, isOwner: false });
  assert.equal(route.executionPlane, 'cloudflare-edge');
  assert.equal(route.targetAgent, 'chatgpt-cloud');
});

test('W18-A: chatgpt-cloud falls back to $0 Groq/OVH while external chatgpt stays non-cloud', async () => {
  assert.equal(isCloudEligible({ targetAgent: 'chatgpt', consensus: true, env: { GROQ_API_KEY: 'g' } }), false);
  assert.equal(isCloudEligible({ targetAgent: 'chatgpt', fallback: false, env: { GROQ_API_KEY: 'g' } }), false);
  assert.equal(isCloudEligible({ targetAgent: 'chatgpt-cloud', env: { GROQ_API_KEY: 'g' } }), true);

  const res = await executeOnCloud({
    env: { GROQ_API_KEY: 'fixture-groq' },
    job: { task: '2+2 رقم فقط', target_agent: 'chatgpt-cloud', source: 'telegram' },
    fetchImpl: async (url) => {
      if (String(url).includes('api.groq.com')) {
        return Response.json({ choices: [{ message: { content: '4' } }] });
      }
      return new Response('unexpected', { status: 500 });
    },
  });
  assert.equal(res.output, '4');
  assert.equal(res.provider, 'groq');
  assert.equal(res.fallback_from, 'no_openai_key');
  assert.equal(res.depth_plan.mode, 'exact');

  const msgs = await buildEnrichedCloudMessages({ task: 'code only', userContext: { channel: 'telegram', is_owner: true } }, { env: { GEMINI_API_KEY: 'k' }, daemonsConnected: 0 });
  assert.match(msgs[0].content, /EXACT\/STRICT/);
});

test('W18-A: src/telegram-format.mjs stays within strict line & byte ratchets', () => {
  const buf = fs.readFileSync(new URL('../src/telegram-format.mjs', import.meta.url));
  const lines = buf.toString('utf8').split('\n').length;
  assert.ok(lines <= 229, `lines=${lines}`);
  assert.ok(buf.length <= 12947, `bytes=${buf.length}`);
});
