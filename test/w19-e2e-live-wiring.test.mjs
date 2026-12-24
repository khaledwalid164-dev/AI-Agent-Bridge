import test from 'node:test';
import assert from 'node:assert/strict';
import { enforceNoSubstitution, validateTelegramRoutingTarget } from '../src/telegram-routing.mjs';
import { executeOnCloud, VALID_TARGET_AGENTS } from '../src/cloud-executor.mjs';
import { runTelegramSuperpower } from '../src/telegram-superpower.mjs';
import { prepareCloudArtifacts } from '../src/cloud-artifact-attachment.mjs';
import { normalizeArtifacts } from '../src/telegram-artifacts.mjs';
import { extractPlanOrDigestIntent } from '../src/telegram-companion-planner.mjs';
import { parseNaturalReminderExpression } from '../src/telegram-reminders.mjs';

test('W19: chatgpt-cloud is a valid virtual router without mutating the 42-entry registry', async () => {
  assert.equal(VALID_TARGET_AGENTS.length, 42);
  const check = validateTelegramRoutingTarget({ target: 'chatgpt-cloud', source: 'telegram' });
  assert.equal(check.ok, true);
  assert.equal(enforceNoSubstitution({ target: 'chatgpt-cloud', provider: 'groq', source: 'telegram' }).ok, true);
  assert.equal(enforceNoSubstitution({ target: 'chatgpt-cloud', provider: 'muse', source: 'telegram' }).ok, false);
  assert.equal(enforceNoSubstitution({ target: 'chatgpt-cloud', provider: 'chatgpt', source: 'telegram' }).ok, false);

  const res = await executeOnCloud({
    env: { GROQ_API_KEY: 'fixture-groq' },
    job: { task: '2+2 كم؟ رقم فقط', target_agent: 'chatgpt-cloud', source: 'telegram' },
    fetchImpl: async (url) => {
      if (String(url).includes('api.groq.com')) {
        return Response.json({ choices: [{ message: { content: '4' } }] });
      }
      return new Response('unexpected', { status: 500 });
    },
  });
  assert.equal(res.output, '4');
  assert.equal(res.provider, 'groq');
  assert.equal(res.depth_plan.mode, 'exact');
});

test('W19: web photo artifacts & auto RTL HTML5 reports survive prepareCloudArtifacts -> normalizeArtifacts', async () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const sp = await runTelegramSuperpower({
    prompt: 'اشرحلي عمود التقطير بالصور',
    env: { GROQ_API_KEY: 'fixture-key' },
    depthPlan: { mode: 'document', directive: 'Detailed Arabic guide.' },
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('api.groq.com')) {
        return Response.json({ choices: [{ message: { content: `# عمود التقطير\n\n${'شرح عمود التقطير والمراحل [S1]. '.repeat(60)}` } }] });
      }
      if (u.includes('ar.wikipedia.org/w/api.php') || u.includes('en.wikipedia.org/w/api.php')) {
        return Response.json({
          query: { pages: { '1': { title: 'Distillation', fullurl: 'https://en.wikipedia.org/wiki/Distillation', extract: 'Separates mixtures.', thumbnail: { source: 'https://upload.wikimedia.org/col.png', width: 640, height: 480 } } } },
        });
      }
      if (u.includes('col.png')) return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
      if (u.includes('commons.wikimedia.org')) return Response.json({ query: { pages: {} } });
      return new Response('', { status: 404 });
    },
  });
  const prepared = prepareCloudArtifacts({
    execResult: sp,
    deliveryPayload: { ok: true, output: sp.output },
    task: 'اشرحلي عمود التقطير بالصور',
    depthMode: 'document',
    sources: sp.citedSources,
    images: sp.images,
    arabic: true,
  });
  assert.ok(prepared.artifacts.length >= 2, `expected html+photo, got ${prepared.artifacts.length}`);
  const norm = normalizeArtifacts(prepared.artifacts);
  const htmlArt = norm.find(a => a.filename.endsWith('.html'));
  const photoArt = norm.find(a => a.kind === 'photo');
  assert.ok(htmlArt && htmlArt.mimeType === 'text/html');
  assert.ok(photoArt && photoArt.mimeType === 'image/png' && photoArt.required === false);
  assert.ok(photoArt.caption && photoArt.caption.length > 0);

  // Fallback compatibility for legacy bytes_base64 + content_type entries
  const legacyNorm = normalizeArtifacts([{
    kind: 'photo',
    filename: 'legacy.png',
    content_type: 'image/png',
    bytes_base64: Buffer.from(pngBytes).toString('base64'),
    caption: 'Legacy Caption',
    required: false,
  }]);
  assert.equal(legacyNorm.length, 1);
  assert.equal(legacyNorm[0].kind, 'photo');
  assert.equal(legacyNorm[0].caption, 'Legacy Caption');
  assert.equal(legacyNorm[0].required, false);
});

test('W19: one-shot NL reminders strip prefix and parse EN/AR 12h & 24h clock times', () => {
  const now = Date.UTC(2026, 5, 1, 9, 0, 0); // 12:00 Cairo EEST (UTC+3 in June)
  const cases = [
    ['ذكرني بعد ساعتين أشرب مية', 'أشرب مية', now + 2 * 3_600_000],
    ['ذكرني بكرة الساعة 9 أراجع', 'أراجع', Date.UTC(2026, 5, 2, 6, 0, 0)],
    ['ذكرني بكرة الساعة ٨ الصبح أذاكر', 'أذاكر', Date.UTC(2026, 5, 2, 5, 0, 0)],
    ['ذكرني الساعة 7 مساء اتصل بعلي', 'اتصل بعلي', Date.UTC(2026, 5, 1, 16, 0, 0)],
    ['remind me tomorrow at 5pm to call Ali', 'call Ali', Date.UTC(2026, 5, 2, 14, 0, 0)],
    ['remind me at 9pm to review thermo', 'review thermo', Date.UTC(2026, 5, 1, 18, 0, 0)],
  ];
  for (const [input, expectedText, expectedDue] of cases) {
    const plan = extractPlanOrDigestIntent(input, undefined, { nowMs: now, tzOffsetMin: 180 });
    assert.equal(plan?.kind, 'one_shot_reminder', `expected one_shot_reminder for: ${input}`);
    const parsed = parseNaturalReminderExpression(plan.prompt, { now, timeZone: 'Africa/Cairo' });
    assert.ok(parsed && !parsed.error, `failed to parse: ${plan.prompt}`);
    assert.equal(parsed.text, expectedText, `text mismatch for: ${input}`);
    assert.equal(parsed.dueAt, expectedDue, `dueAt mismatch for: ${input}`);
  }
});
