import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { deflateSync } from 'node:zlib';

import { exportClientPrivacyData } from '../src/client-privacy-store.mjs';
import { buildEnrichedCloudMessages } from '../src/cloud-executor.mjs';
import { MESH_PROVIDER_CONFIGS } from '../src/llm-mesh.mjs';
import { extractPlanOrDigestIntent } from '../src/telegram-companion-planner.mjs';
import {
  extractPdfTextFromBytes,
  extractPdfTextFromBytesAsync,
} from '../src/telegram-media-extract.mjs';
import {
  parseNaturalReminderExpression,
  parseTelegramReminderCommand,
} from '../src/telegram-reminders.mjs';
import {
  isCorruptedReasoningOutput,
  stripReasoningLeak,
} from '../src/telegram-renderer.mjs';
import {
  isLiteralUrlEchoOnlyPrompt,
  runTelegramSuperpower,
  shouldAttachWebImages,
  shouldAutoSearchWeb,
} from '../src/telegram-superpower.mjs';

function createSqliteAdapter() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE client_profiles (user_id TEXT, chat_id TEXT, preferred_name TEXT, memory_opt_in INTEGER, retention_days INTEGER, updated_at TEXT);
    CREATE TABLE telegram_users (user_id TEXT, chat_id TEXT, username TEXT, first_name TEXT, updated_at TEXT);
    CREATE TABLE memory_notes (id TEXT, user_id TEXT, chat_id TEXT, note TEXT, tags_json TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE conversation_turns (id TEXT, user_id TEXT, chat_id TEXT, role TEXT, content TEXT, created_at TEXT);
    CREATE TABLE telegram_chat_context (user_id TEXT, chat_id TEXT, summary TEXT, updated_at TEXT);
    CREATE TABLE telegram_reminders (id TEXT, user_id TEXT, chat_id TEXT, text TEXT, due_at INTEGER, created_at INTEGER, is_guest INTEGER, status TEXT, fired_at INTEGER);
    CREATE TABLE telegram_user_events (id TEXT, user_id TEXT, chat_id TEXT, media_type TEXT, topics_json TEXT, created_at TEXT);
    CREATE TABLE telegram_user_interests (user_id TEXT, chat_id TEXT, topic TEXT, category TEXT, score REAL, hit_count INTEGER, last_seen_at TEXT);
    CREATE TABLE client_plans (id TEXT, user_id TEXT, chat_id TEXT, title TEXT, task_prompt TEXT, cadence_minutes INTEGER, next_run_at INTEGER, status TEXT, last_run_at INTEGER, last_summary TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE sent_digests (id TEXT, user_id TEXT, chat_id TEXT, topic TEXT, summary TEXT, sent_at TEXT);
    CREATE TABLE user_preferences (channel TEXT, user_id TEXT, display_name TEXT, language TEXT, preferred_channel TEXT, preferred_format TEXT, proactive_opt_in INTEGER, quiet_hours_utc TEXT, muted_topics_json TEXT, updated_at TEXT);
    CREATE TABLE cross_channel_interests (channel TEXT, user_id TEXT, topic TEXT, category TEXT, score REAL, hit_count INTEGER, confidence REAL, source TEXT, sentiment TEXT, last_seen_at TEXT);
    CREATE TABLE proactive_recommendations (id TEXT, channel TEXT, user_id TEXT, topic TEXT, category TEXT, title TEXT, suggestion_text TEXT, reason TEXT, status TEXT, created_at TEXT, sent_at TEXT);
    CREATE TABLE telegram_album_buffer (album_key TEXT, status TEXT, item_count INTEGER, payload_json TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE telegram_inbox (update_id INTEGER, status TEXT, payload_json TEXT, created_at TEXT, updated_at TEXT);
  `);
  return {
    db,
    exec(query, ...params) {
      const stmt = db.prepare(query);
      const isRead = /^\s*(?:SELECT|PRAGMA)\b/i.test(query);
      if (isRead) {
        const rows = stmt.all(...params);
        return { toArray: () => rows };
      }
      stmt.run(...params);
      return { toArray: () => [] };
    },
  };
}

function buildSyntheticFlatePdf(streamPayloadBytes) {
  const compressed = deflateSync(streamPayloadBytes);
  const head = Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`,
    'latin1',
  );
  const tail = Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1');
  return new Uint8Array(Buffer.concat([head, compressed, tail]));
}

test('W26 (1): exportClientPrivacyData exports 7/7 stores + bounded telegram_album_buffer & telegram_inbox payload_excerpt with strict (uid, cid) isolation', () => {
  const sql = createSqliteAdapter();
  const uidA = '1001';
  const cidA = '2001';
  const uidB = '9999';
  const cidB = '8888';

  const bigCaption = 'A'.repeat(5000);
  const bigInboxText = 'B'.repeat(5000);

  // Seed user A across all 7 extended stores + album buffer + inbox
  sql.exec("INSERT INTO telegram_user_events VALUES ('e1', ?, ?, 'photo', '[\"chem\"]', '2026-12-26T00:00:00Z')", uidA, cidA);
  sql.exec("INSERT INTO telegram_user_interests VALUES (?, ?, 'distillation', 'tech', 0.9, 3, '2026-12-26T00:00:00Z')", uidA, cidA);
  sql.exec("INSERT INTO client_plans VALUES ('p1', ?, ?, 'Digest', 'daily notes', 1440, 1766707200000, 'active', NULL, '', '2026-12-26T00:00:00Z', '2026-12-26T00:00:00Z')", uidA, cidA);
  sql.exec("INSERT INTO sent_digests VALUES ('d1', ?, ?, 'tech', 'summary A', '2026-12-26T00:00:00Z')", uidA, cidA);
  sql.exec("INSERT INTO user_preferences VALUES ('telegram', ?, 'Alice', 'en', 'telegram', 'concise', 1, '', '[]', '2026-12-26T00:00:00Z')", uidA);
  sql.exec("INSERT INTO cross_channel_interests VALUES ('telegram', ?, 'workers', 'cloud', 0.8, 2, 0.9, 'telegram', 'pos', '2026-12-26T00:00:00Z')", uidA);
  sql.exec("INSERT INTO proactive_recommendations VALUES ('r1', 'telegram', ?, 'workers', 'cloud', 'Tip', 'Use D1', 'fit', 'pending', '2026-12-26T00:00:00Z', NULL)", uidA);
  sql.exec(
    'INSERT INTO telegram_album_buffer VALUES (?, ?, ?, ?, ?, ?)',
    `${cidA}:grp1`,
    'pending',
    2,
    JSON.stringify([
      { message: { from: { id: Number(uidA) }, chat: { id: Number(cidA) }, caption: bigCaption } },
      { message: { from: { id: Number(uidB) }, chat: { id: Number(cidA) }, caption: 'OTHER_USER_SECRET' } },
    ]),
    '2026-12-26T00:00:00Z',
    '2026-12-26T00:00:00Z',
  );
  sql.exec(
    'INSERT INTO telegram_inbox VALUES (?, ?, ?, ?, ?)',
    501,
    'done',
    JSON.stringify({ message: { from: { id: Number(uidA) }, chat: { id: Number(cidA) }, text: bigInboxText } }),
    '2026-12-26T00:00:00Z',
    '2026-12-26T00:00:00Z',
  );

  // Seed user B across stores (must NEVER appear in user A export)
  sql.exec("INSERT INTO telegram_user_events VALUES ('e2', ?, ?, 'text', '[\"other\"]', '2026-12-26T00:00:00Z')", uidB, cidB);
  sql.exec("INSERT INTO telegram_user_interests VALUES (?, ?, 'secret_b', 'other', 0.5, 1, '2026-12-26T00:00:00Z')", uidB, cidB);
  sql.exec("INSERT INTO client_plans VALUES ('p2', ?, ?, 'B plan', 'b', 60, 1766707200000, 'active', NULL, '', '2026-12-26T00:00:00Z', '2026-12-26T00:00:00Z')", uidB, cidB);
  sql.exec("INSERT INTO sent_digests VALUES ('d2', ?, ?, 'other', 'summary B', '2026-12-26T00:00:00Z')", uidB, cidB);
  sql.exec("INSERT INTO user_preferences VALUES ('telegram', ?, 'Bob', 'ar', 'telegram', 'detailed', 0, '', '[]', '2026-12-26T00:00:00Z')", uidB);
  sql.exec("INSERT INTO cross_channel_interests VALUES ('telegram', ?, 'secret_cross', 'other', 0.5, 1, 0.5, 'telegram', 'pos', '2026-12-26T00:00:00Z')", uidB);
  sql.exec("INSERT INTO proactive_recommendations VALUES ('r2', 'telegram', ?, 'other', 'other', 'B tip', 'nope', 'fit', 'pending', '2026-12-26T00:00:00Z', NULL)", uidB);
  sql.exec(
    'INSERT INTO telegram_album_buffer VALUES (?, ?, ?, ?, ?, ?)',
    `${cidB}:grp2`,
    'pending',
    1,
    JSON.stringify([{ message: { from: { id: Number(uidB) }, chat: { id: Number(cidB) }, caption: 'BOB_ONLY' } }]),
    '2026-12-26T00:00:00Z',
    '2026-12-26T00:00:00Z',
  );
  sql.exec(
    'INSERT INTO telegram_inbox VALUES (?, ?, ?, ?, ?)',
    502,
    'done',
    JSON.stringify({ message: { from: { id: Number(uidB) }, chat: { id: Number(cidB) }, text: 'BOB_INBOX' } }),
    '2026-12-26T00:00:00Z',
    '2026-12-26T00:00:00Z',
  );

  const exported = exportClientPrivacyData(sql, uidA, cidA);
  assert.equal(exported.user_id, uidA);
  assert.equal(exported.chat_id, cidA);

  // All 7 extended stores present and strictly isolated
  assert.equal(exported.telegram_user_events.length, 1);
  assert.equal(exported.telegram_user_events[0].id, 'e1');
  assert.equal(exported.telegram_user_interests.length, 1);
  assert.equal(exported.telegram_user_interests[0].topic, 'distillation');
  assert.equal(exported.client_plans.length, 1);
  assert.equal(exported.client_plans[0].id, 'p1');
  assert.equal(exported.sent_digests.length, 1);
  assert.equal(exported.sent_digests[0].id, 'd1');
  assert.equal(exported.user_preferences.length, 1);
  assert.equal(exported.user_preferences[0].display_name, 'Alice');
  assert.equal(exported.cross_channel_interests.length, 1);
  assert.equal(exported.cross_channel_interests[0].topic, 'workers');
  assert.equal(exported.proactive_recommendations.length, 1);
  assert.equal(exported.proactive_recommendations[0].id, 'r1');

  // Album buffer + inbox bounded payload_excerpt (<= 4096) and cross-user isolation
  assert.equal(exported.telegram_album_buffer.length, 1);
  assert.ok(exported.telegram_album_buffer[0].payload_excerpt.length > 0);
  assert.ok(exported.telegram_album_buffer[0].payload_excerpt.length <= 4096);
  assert.equal(exported.telegram_album_buffer[0].payload_excerpt.includes('OTHER_USER_SECRET'), false);
  assert.equal(exported.telegram_album_buffer[0].payload_excerpt.includes('BOB_ONLY'), false);

  assert.equal(exported.telegram_inbox.length, 1);
  assert.equal(exported.telegram_inbox[0].update_id, 501);
  assert.ok(exported.telegram_inbox[0].payload_excerpt.length > 0);
  assert.ok(exported.telegram_inbox[0].payload_excerpt.length <= 4096);
  assert.equal(exported.telegram_inbox[0].payload_excerpt.includes('BOB_INBOX'), false);

  sql.db.close();
});

test('W26 (2): bare EN "remind me in 20 minutes", AR bare reminder, and /remind command non-regression', () => {
  const now = Date.UTC(2026, 5, 1, 9, 0, 0);

  const enPlan = extractPlanOrDigestIntent('remind me in 20 minutes', undefined, { nowMs: now, tzOffsetMin: 180 });
  assert.equal(enPlan?.kind, 'one_shot_reminder');
  const enParsed = parseNaturalReminderExpression(enPlan.prompt, { now, timeZone: 'Africa/Cairo' });
  assert.ok(enParsed && !enParsed.error);
  assert.equal(enParsed.dueAt, now + 20 * 60_000);
  assert.equal(enParsed.text, 'Reminder');

  const arPlan = extractPlanOrDigestIntent('ذكرني بعد 20 دقيقة', undefined, { nowMs: now, tzOffsetMin: 180 });
  assert.equal(arPlan?.kind, 'one_shot_reminder');
  const arParsed = parseNaturalReminderExpression(arPlan.prompt, { now, timeZone: 'Africa/Cairo' });
  assert.ok(arParsed && !arParsed.error, `expected AR bare reminder to parse, got: ${JSON.stringify(arParsed)}`);
  assert.equal(arParsed.dueAt, now + 20 * 60_000);

  // /remind non-regression
  const slash = parseTelegramReminderCommand('/remind in 15m check pump pressure', { now, timeZone: 'Africa/Cairo' });
  assert.equal(slash?.command, 'remind');
  assert.equal(slash?.action, 'create');
  assert.equal(slash?.dueAt, now + 15 * 60_000);
  assert.equal(slash?.text, 'check pump pressure');
});

test('W26 (3): extractPdfTextFromBytesAsync inflates /FlateDecode, rejects zip-bombs, and sync suppresses binary gibberish', async () => {
  const pdfText = 'BT /F1 12 Tf (Invoice W26 Total: 420.50 USD) Tj ET';
  const validFlatePdf = buildSyntheticFlatePdf(Buffer.from(pdfText, 'latin1'));
  const extracted = await extractPdfTextFromBytesAsync(validFlatePdf);
  assert.match(extracted, /Invoice W26 Total: 420\.50 USD/);

  // Zip-bomb: > 512 KiB inflated from tiny compressed payload must fail safely to ''
  const bombPayload = Buffer.from(`BT (${'X'.repeat(600_000)}) Tj ET`, 'latin1');
  const bombPdf = buildSyntheticFlatePdf(bombPayload);
  assert.ok(bombPdf.byteLength < 10_000, 'bomb should compress tightly');
  const bombOut = await extractPdfTextFromBytesAsync(bombPdf);
  assert.equal(bombOut, '');

  // Sync extractor suppresses binary gibberish
  const gibberish = new Uint8Array([
    ...Buffer.from('%PDF-1.4\n1 0 obj\n(', 'latin1'),
    0xFF, 0xFE, 0x01, 0x02, 0x9C, 0x8F, 0xEE, 0xAA, 0x03, 0x04, 0xD1, 0xC2, 0xB3, 0xA4, 0x05, 0x06,
    ...Buffer.from(')\n%%EOF', 'latin1'),
  ]);
  assert.equal(extractPdfTextFromBytes(gibberish), '');
});

test('W26 (4): document mode emits HTML5 guide, Skydive self-contained prompts emit 0 guides, QA-FMT-462 suppresses auto-search while audit URL keeps it', async () => {
  // Literal URL echo helper & search suppression
  const qaFmtPrompt = 'QA-FMT-462: Compute 6 + 8 and include exactly this requested link https://example.com/qa-fmt-462 in your reply. Do NOT attach or create any file or report. Reply concisely with the number and that URL only.';
  assert.equal(isLiteralUrlEchoOnlyPrompt(qaFmtPrompt), true);
  assert.equal(shouldAutoSearchWeb(qaFmtPrompt), false);
  assert.equal(shouldAttachWebImages(qaFmtPrompt), false);
  assert.equal(isLiteralUrlEchoOnlyPrompt('احسب 6+8 وأرجع الرابط المطلوب كما هو https://example.com/qa-fmt-462'), true);
  assert.equal(shouldAutoSearchWeb('احسب 6+8 وأرجع الرابط المطلوب كما هو https://example.com/qa-fmt-462'), false);

  // Inspection/audit verbs MUST keep auto-search enabled
  assert.equal(isLiteralUrlEchoOnlyPrompt('audit https://example.com'), false);
  assert.equal(shouldAutoSearchWeb('audit https://example.com'), true);
  assert.equal(isLiteralUrlEchoOnlyPrompt('Review https://example.com and include this exact link'), false);
  assert.equal(shouldAutoSearchWeb('Review https://example.com and include this exact link'), true);

  // depthMode === 'document' emits HTML5 guide for open-ended guide prompt
  const guideRes = await runTelegramSuperpower({
    prompt: 'اشرحلي عمود التقطير بالصور',
    env: { GROQ_API_KEY: 'fixture-groq' },
    depthPlan: { mode: 'document', directive: 'Detailed Arabic guide.' },
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('api.groq.com')) {
        return Response.json({ choices: [{ message: { content: `# عمود التقطير\n\n${'شرح تفصيلي لعمود التقطير والمراحل [S1]. '.repeat(40)}` } }] });
      }
      return new Response('', { status: 404 });
    },
  });
  assert.equal(guideRes.ok, true);
  assert.ok(Array.isArray(guideRes.artifacts) && guideRes.artifacts.some((a) => a.filename.endsWith('.html')));

  // Skydive self-contained prompts emit 0 unsolicited guides even when depthMode === 'document'
  for (const prompt of [
    'PDF-684: extract the invoice number and return only verified fields.',
    'COMPLEX-451: tasks A(4h) and B(6h) in parallel then C(2h). Total duration?',
    'MISSING-FILE: ملف غير مرفق، وضح ما لا يمكن التحقق منه.',
  ]) {
    const res = await runTelegramSuperpower({
      prompt,
      env: { GROQ_API_KEY: 'fixture-groq' },
      depthPlan: { mode: 'document', directive: 'Detailed.' },
      fetchImpl: async (url) => {
        if (String(url).includes('api.groq.com')) {
          const isAr = /[\u0600-\u06ff]/.test(prompt);
          const body = isAr
            ? Array.from({ length: 25 }, (_, i) => `البند ${i + 1}: الملف غير مرفق ولا يمكن التحقق من القيمة رقم ${i + 10}.`).join(' ')
            : Array.from({ length: 25 }, (_, i) => `Item ${i + 1}: verified record #${i + 10} without inventing values.`).join(' ');
          return Response.json({ choices: [{ message: { content: body } }] });
        }
        throw new Error(`Unexpected web fetch for ${prompt}: ${url}`);
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.webUsed, false);
    assert.equal(res.artifacts, undefined, `must emit 0 guides for: ${prompt}`);
  }
});

test('W26 (5): buildEnrichedCloudMessages injects quantitative directive directly for invoice/math/schedule prompts', async () => {
  const quantPrompts = [
    'Invoice: 3 units at $10.50, 10% discount, 14% VAT, $5 shipping. Total?',
    'Compute round half-up 3.465 to 2 decimals.',
    'Schedule tasks A(4h) and B(6h) in parallel then C(2h). Total duration?',
  ];
  for (const task of quantPrompts) {
    const msgs = await buildEnrichedCloudMessages(
      { task, source: 'telegram' },
      { env: {}, daemonsConnected: 0, liveAwareness: 'Engines online.' },
    );
    const sys = msgs.find((m) => m.role === 'system')?.content ?? '';
    assert.match(sys, /half-up|AFTER tax|max\(durations\)|Quantitative/i, `missing quant directive for: ${task}`);
  }

  // Non-math prompt stays clean without quantitative directive injection
  const plainMsgs = await buildEnrichedCloudMessages(
    { task: 'Hello, how are you today?', source: 'telegram' },
    { env: {}, daemonsConnected: 0, liveAwareness: 'Engines online.' },
  );
  const plainSys = plainMsgs.find((m) => m.role === 'system')?.content ?? '';
  assert.doesNotMatch(plainSys, /max\(durations\)|AFTER tax/i);
});

test('W26 (6): kilo.defaultModels.reasoning excludes nemotron-3.5-lightning and nemotron is never first in kilo/nvidia-nim', () => {
  assert.equal(
    MESH_PROVIDER_CONFIGS.kilo.defaultModels.reasoning.includes('nvidia/nemotron-3.5-lightning:free'),
    false,
  );
  assert.deepEqual(MESH_PROVIDER_CONFIGS.kilo.defaultModels.reasoning, [
    'recursive/flint-v1.1:free',
    'meta/muse-ember-1.1:free',
    'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  ]);
  for (const providerId of ['kilo', 'nvidia-nim']) {
    for (const [taskClass, models] of Object.entries(MESH_PROVIDER_CONFIGS[providerId].defaultModels)) {
      assert.equal(
        /nemotron-3\.5-lightning/i.test(models[0]),
        false,
        `${providerId}.${taskClass} must not put nemotron-3.5-lightning first`,
      );
    }
  }
});

test('W26 (7): stripReasoningLeak preserves final numeric answers (129, 5/3) on CoT-prefixed short math outputs and still strips pure CoT/CJK leaks', () => {
  // Blank-line separated concise numeric answers
  const separated = 'We need to compute both answers.\n\n129\n5/3';
  assert.equal(stripReasoningLeak(separated, { userLang: 'en' }), '129\n5/3');
  assert.equal(isCorruptedReasoningOutput(separated, 'en'), false);

  // Single-paragraph CoT followed immediately by concise numeric answer lines (no blank line)
  const tight = 'Thinking Process:\n1. Sum of first 10 primes = 129\n2. Monatomic Cp/Cv = 5/3\n129\n5/3';
  assert.equal(stripReasoningLeak(tight, { userLang: 'en' }), '129\n5/3');
  assert.equal(isCorruptedReasoningOutput(tight, 'en'), false);

  // Dangling truncated fragment ("Cp/Cv for") must NOT be shipped as clean output
  const truncatedFrag = 'Thinking Process:\n1. Compute sum of first 10 primes\n\nCp/Cv for';
  assert.equal(isCorruptedReasoningOutput(truncatedFrag, 'en'), true);

  // Pure CoT and CJK leaks still caught/stripped
  assert.equal(isCorruptedReasoningOutput('Thinking Process:\n1. Analyze the Request:\n2. Respond in Egyptian Arabic.', 'ar'), true);
  assert.equal(isCorruptedReasoningOutput("Let's analyze the user's request and respond in Egyptian Arabic.", 'ar'), true);
  assert.equal(isCorruptedReasoningOutput('تسمم باللحم酸 اللاكتية يسبب إجهاد العضلات.', 'ar'), true);
  assert.equal(
    stripReasoningLeak('تسمم باللحم酸 اللاكتية\n```python\n# 酸 stays inside code\n```', { userLang: 'ar' }),
    'تسمم باللحم اللاكتية\n```python\n# 酸 stays inside code\n```',
  );
});
