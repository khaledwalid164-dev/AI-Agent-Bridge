import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  isCorruptedReasoningOutput,
  renderTelegramReply,
  sanitizeTelegramText,
  stripReasoningLeak,
} from '../src/telegram-renderer.mjs';
import {
  MESH_PROVIDER_CONFIGS,
  executeLlmMeshCascade,
  invokeOpenAiMeshProvider,
} from '../src/llm-mesh.mjs';
import {
  buildLiveSelfAwarenessDirective,
  classifyResponseDepth,
} from '../src/telegram-response-depth.mjs';
import { cleanOutput } from '../src/telegram-superpower.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('W21-D (a)-(b): stripReasoningLeak strips closed and unclosed <think>/<thought>/<reasoning> blocks case-insensitively', () => {
  assert.equal(stripReasoningLeak('<think>internal plan</think>Direct answer.'), 'Direct answer.');
  assert.equal(stripReasoningLeak('<THOUGHT>hidden step</THOUGHT>\nFinal line'), 'Final line');
  assert.equal(stripReasoningLeak('<Reasoning>draft</Reasoning>Cairo'), 'Cairo');
  assert.equal(stripReasoningLeak('<think>unclosed reasoning leak'), '');
  assert.equal(stripReasoningLeak('Clean answer.\n<thought>dangling leak'), 'Clean answer.');
});

test('W21-D (c): stripReasoningLeak strips Nemotron-style English scratchpad before Egyptian Arabic answer', () => {
  const leaky = [
    'Thinking Process:',
    '',
    '1. **Analyze the Request:**',
    '   * User asks in Egyptian Arabic: "ازيك عامل ايه؟"',
    '   * Need to respond in Egyptian Arabic warmly.',
    '2. **Drafting Response:**',
    '   * Keep it concise.',
    '',
    'أهلاً بيك يا صديقي! الحمد لله كله تمام، أخبارك إيه؟',
  ].join('\n');

  assert.equal(
    stripReasoningLeak(leaky, { userLang: 'ar' }),
    'أهلاً بيك يا صديقي! الحمد لله كله تمام، أخبارك إيه؟',
  );

  const stepLeaky = [
    "Let's analyze the user's request.",
    'Step 1: Understand the question.',
    'Wait, the user is asking in Arabic, so okay, let\'s respond cleanly.',
    '',
    'بص يا سيدي، الإجابة المباشرة هي ٤٢.',
  ].join('\n');

  assert.equal(
    stripReasoningLeak(stepLeaky, { userLang: 'ar' }),
    'بص يا سيدي، الإجابة المباشرة هي ٤٢.',
  );

  // Also works end-to-end inside renderTelegramReply and cleanOutput
  const rendered = renderTelegramReply(leaky, { provider: 'groq', userLang: 'ar' });
  assert.doesNotMatch(rendered.plainChunks[0], /Thinking Process|Analyze the Request/);
  assert.match(rendered.plainChunks[0], /أهلاً بيك يا صديقي/);
  assert.equal(cleanOutput(leaky, { userLang: 'ar' }), 'أهلاً بيك يا صديقي! الحمد لله كله تمام، أخبارك إيه؟');
});

test('W21-D (d)-(e): stripReasoningLeak preserves fenced code containing <think> and clean Arabic+code replies', () => {
  const fencedThink = [
    'Example tag:',
    '```xml',
    '<think>keep inside code fence</think>',
    '```',
    'Done.',
  ].join('\n');

  assert.equal(stripReasoningLeak(fencedThink), fencedThink);

  const arabicWithCode = [
    'تقدر تشغل السيرفر بالأمر ده:',
    '```bash',
    'npm run dev',
    '```',
    'وبعدها افتح `http://localhost:3000` عادي.',
  ].join('\n');

  assert.equal(stripReasoningLeak(arabicWithCode, { userLang: 'ar' }), arabicWithCode);
  assert.equal(isCorruptedReasoningOutput(arabicWithCode, 'ar'), false);
  assert.equal(sanitizeTelegramText(arabicWithCode, { userLang: 'ar' }), arabicWithCode);
});

test('W21-D (f): isCorruptedReasoningOutput catches empty, raw CoT, and pure English scratchpad for userLang="ar"', () => {
  assert.equal(isCorruptedReasoningOutput('<think>only thinking</think>', 'en'), true);
  assert.equal(isCorruptedReasoningOutput('Thinking Process:\n1. Analyze the Request:\n2. Respond in Egyptian Arabic.', 'ar'), true);
  assert.equal(isCorruptedReasoningOutput("Let's analyze the user's request and respond in Egyptian Arabic.", 'ar'), true);
  assert.equal(isCorruptedReasoningOutput('The user is asking a question in Arabic so I should explain it clearly in English first.', 'ar'), true);
  // Exact numeric or code-only answers must NOT be flagged as corrupted
  assert.equal(isCorruptedReasoningOutput('42', 'ar'), false);
  assert.equal(isCorruptedReasoningOutput('```js\nconsole.log(42);\n```', 'ar'), false);
  assert.equal(isCorruptedReasoningOutput('الإجابة هي القاهرة.', 'ar'), false);
});

test('W21-D mesh shield: corrupted CoT candidate fails over to next clean model/provider and nemotron is demoted', async () => {
  // Kilo puts clean multilingual models ahead of nemotron
  assert.equal(MESH_PROVIDER_CONFIGS.kilo.defaultModels.text[0], 'meta/muse-ember-1.1:free');
  assert.equal(MESH_PROVIDER_CONFIGS.kilo.defaultModels.coding[0], 'recursive/flint-v1.1:free');
  assert.ok(
    MESH_PROVIDER_CONFIGS.kilo.defaultModels.text.indexOf('nvidia/nemotron-3.5-lightning:free')
      > MESH_PROVIDER_CONFIGS.kilo.defaultModels.text.indexOf('recursive/flint-v1.1:free'),
  );

  // Corrupted reasoning output on first model falls through to clean second model on kilo
  const triedModels = [];
  const res = await invokeOpenAiMeshProvider('kilo', {
    task: 'اشرحلي التقطير بالعامية المصرية',
    env: { ENABLE_KILO_KEYLESS: '1' },
    fetchImpl: async (_url, init) => {
      const model = JSON.parse(init.body).model;
      triedModels.push(model);
      if (triedModels.length === 1) {
        return Response.json({
          choices: [{ message: { content: 'Thinking Process:\n1. Analyze the Request:\n2. Respond in Egyptian Arabic.' } }],
        });
      }
      return Response.json({
        choices: [{ message: { content: 'التقطير ببساطة هو فصل السوائل حسب درجة غليان كل مادة.' } }],
      });
    },
  });
  assert.equal(triedModels.length, 2);
  assert.equal(res.output, 'التقطير ببساطة هو فصل السوائل حسب درجة غليان كل مادة.');

  // Cascade skips nvidia-nim first when Arabic query is detected, preferring clean multilingual providers
  const cascadeHosts = [];
  const cascadeRes = await executeLlmMeshCascade({
    task: 'اشرحلي الفرق بين HTTP و WebSocket',
    env: { NVIDIA_NIM_API_KEY: 'nvapi-fixture', GROQ_API_KEY: 'groq-fixture' },
    fetchImpl: async (url) => {
      cascadeHosts.push(new URL(url).hostname);
      return Response.json({
        choices: [{ message: { content: 'HTTP طلب ورد، إنما WebSocket اتصال مفتوح في الاتجاهين.' } }],
      });
    },
  });
  assert.equal(cascadeRes.provider, 'groq');
  assert.deepEqual(cascadeHosts, ['api.groq.com']);
});

test('W21-D prompts: response depth and live awareness enforce verdict-first, zero meta-talk, and tool honesty', () => {
  const exact = classifyResponseDepth('2+2 رقم فقط');
  assert.match(exact.directive, /EXACT\/STRICT/);
  assert.match(exact.directive, /Zero.*meta-talk/i);

  const balanced = classifyResponseDepth('Explain how Docker layers work');
  assert.match(balanced.directive, /Egyptian Arabic/i);
  assert.match(balanced.directive, /\[S#\]/);

  const awareness = buildLiveSelfAwarenessDirective({
    env: { GEMINI_API_KEY: 'k', GROQ_API_KEY: 'g' },
    daemonsConnected: 0,
    depthPlan: balanced,
  });
  assert.match(awareness, /verdict\/answer first/i);
  assert.match(awareness, /Never fabricate/i);
});

test('W21-D (g)-(h) & DX-07: README.md has 0 Arabic chars and 3.20.0, CLAIMS.md has no 014b835, ARCHITECTURE-STATUS.md lists 5 test-only modules', () => {
  const readme = read('README.md');
  assert.equal(/[\u0600-\u06FF]/.test(readme), false, 'README.md must contain 0 Arabic characters');
  assert.ok(readme.includes('3.20.0'), 'README.md missing 3.20.0');

  const claims = read('docs/CLAIMS.md');
  assert.equal(claims.includes('014b835'), false, 'docs/CLAIMS.md must not contain stale 014b835');
  assert.ok(claims.includes('v3.20.0'), 'docs/CLAIMS.md missing v3.20.0');

  const arch = read('docs/ARCHITECTURE-STATUS.md');
  assert.ok(arch.includes('v3.20.0'), 'docs/ARCHITECTURE-STATUS.md missing v3.20.0');
  for (const mod of ['src/agent-mesh.mjs', 'src/registry.mjs', 'src/protocol.mjs', 'src/skill-patterns.mjs', 'src/providers.mjs']) {
    assert.ok(arch.includes(mod), `docs/ARCHITECTURE-STATUS.md missing ${mod}`);
  }
  assert.match(arch, /tree-shaken/i);
});
