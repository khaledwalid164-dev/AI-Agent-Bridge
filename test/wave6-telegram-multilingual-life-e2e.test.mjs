// Wave 6 Track 3 tests:
//   1. Universal 21-language detection (incl. AR MSA/Egyptian/Gulf & mixed ar/en),
//      same-language directive injection into cloud-executor, localized copy.
//   2. Real Telegram webhook execution (handleIngress) + life handlers for
//      /fx, /weather, /define, /paper, /holiday, /remind, /reminders,
//      /remind delete <id>, and /sticker (512x512 SVG uploaded via sendDocument).
//   3. /mydata delete removes user reminders (scoped to user_id+chat_id) via
//      both src/client-privacy-store.mjs and src/worker-quota-maintenance.mjs.
//   4. opencode/openbot/freefall (read-only) routing when laptop is online +
//      pure $0 cloud fallback when laptop is offline + honest muse/hex gates +
//      hard-problem deep reasoning & deterministic verifier flags.

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  SUPPORTED_LANGUAGES,
  buildSameLanguageSystemDirective,
  detectUserLanguage,
  getLocalizedCopy,
} from '../src/telegram-language.mjs';
import {
  executeTelegramLifeCommand,
  flushDueTelegramReminders,
  isTelegramLifeCommand,
} from '../src/telegram-life-handlers.mjs';
import { handleIngress } from '../src/ingress.mjs';
import { buildEnrichedCloudMessages } from '../src/cloud-executor.mjs';
import { deleteClientPrivacyData as deletePrivacyStore } from '../src/client-privacy-store.mjs';
import { deleteClientPrivacyData as deletePrivacyMaint } from '../src/worker-quota-maintenance.mjs';
import {
  LOCAL_HARNESS_BOOSTS,
  isCloudRouteConfigured,
  planSmartTaskRoute,
} from '../src/smart-task-router.mjs';
import {
  HARD_PROBLEM_VERIFIERS,
  LOCAL_HARNESS_COMMANDS,
  buildTelegramAgentsSummaryReply,
  isLocalHarnessEnabled,
  resolveTelegramCommandPlane,
} from '../src/telegram-command-plane.mjs';
import { createReminder, ensureRemindersSchema, listReminders } from '../src/telegram-reminders.mjs';

const FIXED_NOW = Date.parse('2026-12-23T12:00:00Z');

function makeDoSqlShim(db) {
  let writes = 0;
  return {
    get writes() { return writes; },
    exec(query, ...params) {
      const isSelect = /^\s*SELECT\b/i.test(query);
      if (!isSelect && !/^\s*PRAGMA\b/i.test(query)) writes += 1;
      const stmt = db.prepare(query);
      if (isSelect || /^\s*PRAGMA\b/i.test(query)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows, rowsWritten: 0 };
      }
      const info = stmt.run(...params);
      return { toArray: () => [], rowsWritten: Number(info.changes ?? 0), changes: Number(info.changes ?? 0) };
    },
  };
}

function makeDoState(db) {
  const sql = makeDoSqlShim(db);
  return {
    ctx: { storage: { sql } },
    storage: { sql },
    sql,
    claimEvent: async () => ({ claimed: true }),
    releaseEvent: async () => {},
    recordTelegramUserActivity: async () => {},
    getMemoryOptIn: () => ({ opted_in: false, memory_opt_in: 0, retention_days: 30 }),
    deleteClientData: (u, c) => deletePrivacyMaint(sql, u, c),
    status: () => ({ daemons_connected: 0, control_mode: 'RUNNING' }),
  };
}

function setupPrivacyDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE client_profiles (
      user_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      onboarding_stage TEXT DEFAULT 'new',
      preferred_name TEXT,
      preferred_model TEXT,
      digest_enabled INTEGER DEFAULT 0,
      memory_opt_in INTEGER NOT NULL DEFAULT 0,
      retention_days INTEGER NOT NULL DEFAULT 30,
      memory_opt_in_at INTEGER,
      updated_at INTEGER,
      PRIMARY KEY (user_id, chat_id)
    );
    CREATE TABLE telegram_users (
      user_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      handle_masked TEXT,
      display_name TEXT,
      first_seen_at INTEGER,
      last_seen_at INTEGER,
      message_count INTEGER,
      active_days_count INTEGER,
      streak_days INTEGER,
      activity_status TEXT,
      PRIMARY KEY (user_id, chat_id)
    );
    CREATE TABLE telegram_user_events (user_id TEXT, chat_id TEXT, event_id TEXT);
    CREATE TABLE telegram_user_interests (user_id TEXT, chat_id TEXT, topic TEXT);
    CREATE TABLE client_memory_notes (id TEXT, user_id TEXT, chat_id TEXT, memory_type TEXT, content TEXT, confidence_score REAL, is_verified INTEGER, created_at INTEGER, expires_at INTEGER);
    CREATE TABLE client_plans (id TEXT, user_id TEXT, chat_id TEXT, status TEXT);
    CREATE TABLE sent_digests (user_id TEXT, chat_id TEXT, digest_id TEXT);
    CREATE TABLE conversation_turns (id TEXT, user_id TEXT, chat_id TEXT, role TEXT, content TEXT, provider TEXT, execution_plane TEXT, created_at INTEGER);
    CREATE TABLE telegram_chat_context (user_id TEXT, chat_id TEXT, summary_text TEXT, recent_turns_json TEXT, active_tasks_json TEXT, media_refs_json TEXT, turn_count INTEGER, updated_at INTEGER, expires_at INTEGER);
  `);
  ensureRemindersSchema(makeDoSqlShim(db));
  return db;
}

// ---- 1. Universal 21-language detection & same-language directive ----

test('telegram-language: detects 21 languages/scripts accurately, Arabic dialects, and mixed ar/en ratios', () => {
  assert.ok(Object.keys(SUPPORTED_LANGUAGES).length >= 20);

  const samples = [
    ['ar', 'ما هو الفرق بين الضغط ودرجة الحرارة في الديناميكا الحرارية؟', 'msa'],
    ['ar', 'ازيك يا صاحبي، عايز اعرف ايه ده عشان اشتغل عليه دلوقتي', 'egy'],
    ['ar', 'شلونك يالغالي، وش رأيك الحين نبدأ المشروع؟', 'gulf'],
    ['en', 'Explain how the event loop works in Node.js please.', null],
    ['fr', 'Bonjour, pouvez-vous expliquer comment fonctionne le réacteur chimique ?', null],
    ['es', 'Hola, ¿puedes explicar cómo funciona el balance de energía por favor?', null],
    ['de', 'Hallo, kannst du bitte erklären, wie dieser Algorithmus funktioniert?', null],
    ['it', 'Ciao, puoi spiegare come funziona questo modello per favore?', null],
    ['pt', 'Olá, você pode explicar como funciona a destilação por favor?', null],
    ['ru', 'Привет, объясни пожалуйста как работает теплообменник.', null],
    ['zh', '你好，请解释一下什么是热力学第二定律。', null],
    ['ja', 'こんにちは、熱力学の第一法則をわかりやすく説明してください。', null],
    ['ko', '안녕하세요, 열역학 제1법칙을 쉽게 설명해 주세요.', null],
    ['tr', 'Merhaba, termodinamik nedir lütfen kısaca anlatabilir misiniz?', null],
    ['hi', 'नमस्ते, कृपया समझाएं कि ऊष्मागतिकी क्या होती है।', null],
    ['ur', 'آپ کیسے ہیں؟ براہ کرم تھرموڈائنامکس کے بارے میں بتائیں۔', null],
    ['fa', 'سلام، لطفاً درباره قانون اول ترمودینامیک توضیح دهید.', null],
    ['he', 'שלום, תוכל להסביר בבקשה איך המערכת עובדת?', null],
    ['el', 'Γεια σας, μπορείτε να εξηγήσετε πώς λειτουργεί το σύστημα;', null],
    ['th', 'สวัสดี ช่วยอธิบายหลักการทำงานของระบบนี้หน่อยได้ไหม', null],
    ['id', 'Halo, bisakah kamu jelaskan bagaimana cara kerja sistem ini dengan singkat?', null],
    ['nl', 'Hallo, kunt u uitleggen hoe dit systeem vandaag werkt alsjeblieft?', null],
    ['pl', 'Cześć, czy możesz wyjaśnić jak działa ten algorytm dzisiaj?', null],
  ];

  for (const [expectedCode, sample, expectedDialect] of samples) {
    const meta = detectUserLanguage(sample);
    assert.equal(meta.code, expectedCode, `expected ${expectedCode} for "${sample}", got ${meta.code}`);
    if (expectedDialect) {
      assert.equal(meta.dialect, expectedDialect, `expected dialect ${expectedDialect} for "${sample}", got ${meta.dialect}`);
    }
    const directive = buildSameLanguageSystemDirective(meta);
    assert.match(directive, new RegExp(`code=${expectedCode}`));
    assert.match(directive, /guest privacy/i);
  }

  // Mixed Arabic/English ratios
  const mostlyEn = detectUserLanguage('Please refactor this TypeScript function and add unit tests for سلام');
  assert.equal(mostlyEn.code, 'en');
  assert.equal(mostlyEn.mixed, true);
  assert.equal(mostlyEn.secondaryCode, 'ar');

  const mixedAr = detectUserLanguage('اشرحلي الفرق بين React server components والـ SSR بالتفصيل');
  assert.equal(mixedAr.code, 'ar');
  assert.equal(mixedAr.mixed, true);
  assert.equal(mixedAr.secondaryCode, 'en');

  // Ambiguous short ASCII falls back cleanly to 'en'
  assert.equal(detectUserLanguage('42 / ok').code, 'en');

  // Localized copy across multiple languages
  assert.match(getLocalizedCopy('ar', 'reminder_saved', { id: 'r1', text: 'test', schedule: 'بعد ساعة', dueIso: '2026-12-23T13:00:00Z' }), /تم حفظ التذكير/);
  assert.match(getLocalizedCopy('fr', 'reminder_deleted', { id: 'r1' }), /supprimé/);
  assert.match(getLocalizedCopy('ja', 'sticker_delivered', { width: 512, height: 512, theme: 'aurora', filename: 'a.svg' }), /SVGステッカー/);
  assert.match(getLocalizedCopy('unknown-xx', 'privacy_hint'), /Guest mode/);
});

test('cloud-executor injects same-language system directive into enriched messages (B25-safe)', async () => {
  const msgsFr = await buildEnrichedCloudMessages({
    task: 'Bonjour, résume cet article scientifique sur la catalyse s’il vous plaît.',
    source: 'telegram',
    userContext: { channel: 'telegram' },
  }, { env: {} });
  assert.equal(msgsFr[0].role, 'system');
  assert.match(msgsFr[0].content, /Reply strictly in French \(Français, code=fr\)/);
  assert.match(msgsFr[0].content, /Respect guest privacy/i);

  const msgsEgy = await buildEnrichedCloudMessages({
    task: 'ازيك عايز اعرف ازاي اظبط المشروع ده عشان يشتغل بسرعة',
    source: 'telegram',
    userContext: { channel: 'telegram' },
  }, { env: {} });
  assert.match(msgsEgy[0].content, /code=ar/);
  assert.match(msgsEgy[0].content, /Egyptian Arabic/);
});

// ---- 2. End-to-End Webhook Execution of Wave 5/6 Life Commands ----

test('webhook e2e: /fx /weather /define /paper /holiday /remind /reminders /remind delete /sticker execute live', async (t) => {
  const db = setupPrivacyDb();
  const doState = makeDoState(db);
  const telegramCalls = [];
  const fetchedUrls = [];

  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    fetchedUrls.push(url);

    // Telegram Bot API calls (sendMessage / sendDocument / sendChatAction)
    if (url.startsWith('https://api.telegram.org/bot')) {
      const method = url.split('/').pop();
      let payload = null;
      if (init.body instanceof FormData) {
        const doc = init.body.get('document');
        payload = {
          chat_id: init.body.get('chat_id'),
          caption: init.body.get('caption'),
          filename: doc?.name ?? null,
          mime: doc?.type ?? null,
          content: doc ? await doc.text() : null,
        };
      } else if (typeof init.body === 'string') {
        payload = JSON.parse(init.body);
      }
      telegramCalls.push({ method, payload });
      return Response.json({ ok: true, result: { message_id: telegramCalls.length } });
    }

    // Mocked keyless public APIs
    if (url.includes('open.er-api.com/v6/latest/USD')) {
      return Response.json({ result: 'success', base_code: 'USD', time_last_update_utc: 'Wed, 23 Dec 2026 00:00:00 +0000', rates: { EGP: 50.25, USD: 1 } });
    }
    if (url.includes('api.frankfurter.dev')) {
      return Response.json({ amount: 100, base: 'USD', date: '2026-12-23', rates: { EGP: 5025.0 } });
    }
    if (url.includes('geocoding-api.open-meteo.com')) {
      return Response.json({ results: [{ name: 'Cairo', country_code: 'EG', latitude: 30.04, longitude: 31.24 }] });
    }
    if (url.includes('api.open-meteo.com')) {
      return Response.json({
        current: { temperature_2m: 22.5, relative_humidity_2m: 44, wind_speed_10m: 12 },
        daily: { temperature_2m_max: [25], temperature_2m_min: [14] },
      });
    }
    if (url.includes('api.dictionaryapi.dev')) {
      return Response.json([{
        word: 'entropy',
        phonetic: '/ˈɛntrəpi/',
        meanings: [{ partOfSpeech: 'noun', definitions: [{ definition: 'A thermodynamic quantity representing disorder.' }] }],
      }]);
    }
    if (url.includes('api.openalex.org')) {
      return Response.json({
        results: [{ display_name: 'Catalyst Selectivity Review', doi: 'https://doi.org/10.1000/cat', cited_by_count: 88, publication_year: 2025 }],
      });
    }
    if (url.includes('date.nager.at')) {
      return Response.json([{ date: '2026-01-07', name: 'Coptic Christmas', localName: 'عيد الميلاد المجيد' }]);
    }

    return new Response('unexpected url: ' + url, { status: 404 });
  };

  const env = {
    TELEGRAM_BOT_TOKEN: 'test-token-123',
    TELEGRAM_WEBHOOK_SECRET: 'hook-secret-123',
    TELEGRAM_ALLOWED_CHAT_ID: '1001',
    TELEGRAM_BOT_USERNAME: 'khaled_bridge_2026_bot',
    BRIDGE_STATE: { getByName: () => doState },
  };

  const sendWebhook = async (updateId, text, { userId = 1001, chatId = 1001 } = {}) => {
    const req = new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': 'hook-secret-123',
      },
      body: JSON.stringify({
        update_id: updateId,
        message: {
          message_id: updateId,
          chat: { id: chatId, type: 'private' },
          from: { id: userId, first_name: 'Khaled' },
          text,
        },
      }),
    });
    const res = await handleIngress(req, env, null);
    assert.equal(res.status, 200);
  };

  const lastMessage = () => telegramCalls.filter(c => c.method === 'sendMessage').at(-1)?.payload?.text ?? '';

  await sendWebhook(1, '/fx 100 USD to EGP');
  assert.match(lastMessage(), /100 USD = 5025\.00 EGP/);

  await sendWebhook(2, '/weather Cairo');
  assert.match(lastMessage(), /Cairo, EG: 22\.5°C/);

  await sendWebhook(3, '/define entropy');
  assert.match(lastMessage(), /entropy \[\/ˈɛntrəpi\/\]/);
  assert.match(lastMessage(), /thermodynamic quantity/);

  await sendWebhook(4, '/paper catalyst selectivity');
  assert.match(lastMessage(), /Catalyst Selectivity Review/);
  assert.match(lastMessage(), /10\.1000\/cat/);

  await sendWebhook(5, '/holiday EG 2026');
  assert.match(lastMessage(), /Coptic Christmas/);

  await sendWebhook(6, '/remind in 2h Check distillation column');
  const savedReply = lastMessage();
  assert.match(savedReply, /Reminder saved \(rem-/);
  const idMatch = savedReply.match(/\((rem-[a-z0-9-]+)\)/);
  assert.ok(idMatch, `expected reminder id in "${savedReply}"`);
  const reminderId = idMatch[1];

  await sendWebhook(7, '/reminders');
  assert.match(lastMessage(), new RegExp(reminderId));
  assert.match(lastMessage(), /Check distillation column/);

  await sendWebhook(8, `/remind delete ${reminderId}`);
  assert.match(lastMessage(), new RegExp(`Deleted reminder ${reminderId}`));

  await sendWebhook(9, '/reminders');
  assert.match(lastMessage(), /no active reminders/i);

  await sendWebhook(10, '/sticker Ship it!');
  const docCall = telegramCalls.find(c => c.method === 'sendDocument');
  assert.ok(docCall, 'expected sendDocument call for /sticker');
  assert.equal(docCall.payload.mime, 'image/svg+xml');
  assert.match(docCall.payload.filename, /^sticker-ship-it-.*\.svg$/);
  assert.match(docCall.payload.content, /width="512" height="512"/);
  assert.match(docCall.payload.content, /Ship it!/);

  // Ensure none of the placeholder sync strings leaked to Telegram
  for (const call of telegramCalls.filter(c => c.method === 'sendMessage')) {
    assert.doesNotMatch(call.payload.text || '', /deferred from the synchronous command plane/i);
    assert.doesNotMatch(call.payload.text || '', /when wired with doState/i);
  }
  assert.ok(fetchedUrls.some(u => u.includes('open.er-api.com')));
  assert.ok(fetchedUrls.some(u => u.includes('api.open-meteo.com')));
});

test('flushDueTelegramReminders is zero-write when telegram_reminders table does not exist', async () => {
  const db = new DatabaseSync(':memory:');
  const sql = makeDoSqlShim(db);
  const res = await flushDueTelegramReminders({
    doState: { ctx: { storage: { sql } } },
    sendReply: async () => true,
    now: FIXED_NOW,
  });
  assert.deepEqual(res, { fired: 0, skipped: 'no_table' });
  assert.equal(sql.writes, 0);
});

// ---- 3. /mydata delete removes user reminders cleanly ----

test('/mydata delete removes scoped user reminders in both privacy stores without touching other users', () => {
  const dbA = setupPrivacyDb();
  const sqlA = makeDoSqlShim(dbA);
  const r1 = createReminder(sqlA, { userId: 'u1', chatId: 'c1', text: 'Owner task', dueAt: FIXED_NOW + 60_000, now: FIXED_NOW, explicitCommand: true });
  const r2 = createReminder(sqlA, { userId: 'u2', chatId: 'c2', text: 'Other user task', dueAt: FIXED_NOW + 60_000, now: FIXED_NOW, explicitCommand: true });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);

  const delStore = deletePrivacyStore(sqlA, 'u1', 'c1');
  assert.equal(delStore.ok, true);
  assert.equal(delStore.counts.telegram_reminders, 1);
  assert.equal(listReminders(sqlA, { userId: 'u1', chatId: 'c1' }).length, 0);
  assert.equal(listReminders(sqlA, { userId: 'u2', chatId: 'c2' }).length, 1);

  const dbB = setupPrivacyDb();
  const sqlB = makeDoSqlShim(dbB);
  createReminder(sqlB, { userId: 'u1', chatId: 'c1', text: 'Guest task', dueAt: FIXED_NOW + 60_000, now: FIXED_NOW, isGuest: true, explicitCommand: true });
  const delMaint = deletePrivacyMaint(sqlB, 'u1', 'c1');
  assert.equal(delMaint.ok, true);
  assert.equal(delMaint.counts.telegram_reminders, 1);
  assert.equal(listReminders(sqlB, { userId: 'u1', chatId: 'c1' }).length, 0);
});

// ---- 4. AI Mesh Router: opencode, openbot, freefall (read-only), cloud-only, muse/hex gates ----

test('smart-task-router & command plane wire opencode/openbot/freefall (read-only), cloud-only $0, honest muse/hex, and hard-problem verifiers', () => {
  assert.equal(LOCAL_HARNESS_BOOSTS.opencode.model, 'opencode/deepseek-v4.1-flash-free');
  assert.equal(LOCAL_HARNESS_BOOSTS.opencode.cost_tier, 'free');
  assert.ok(LOCAL_HARNESS_BOOSTS.openbot);
  assert.equal(LOCAL_HARNESS_BOOSTS.freefall.read_only, true);
  assert.equal(LOCAL_HARNESS_BOOSTS.freefall.mode, 'read-only');
  assert.equal(LOCAL_HARNESS_BOOSTS.codex.model_ceiling, 'gpt-6-luna low');

  assert.equal(LOCAL_HARNESS_COMMANDS.opencode.defaultModel, 'opencode/deepseek-v4.1-flash-free');
  assert.equal(LOCAL_HARNESS_COMMANDS.openbot.targetAgent, 'openbot');
  assert.equal(LOCAL_HARNESS_COMMANDS.freefall.readOnly, true);
  assert.equal(isLocalHarnessEnabled('freefall', { BRIDGE_ALLOW_FREEFALL_OBSERVE: '1' }), true);
  assert.equal(isLocalHarnessEnabled('freefall', {}), false);

  // cloudflare-ai alias resolves cleanly
  assert.equal(isCloudRouteConfigured('cloudflare-ai', { AI: {} }), true);
  assert.equal(isCloudRouteConfigured('cloudflare-ai', {}), false);

  const cloudEnv = {
    AI: {},
    GEMINI_API_KEY: 'g',
    GROQ_API_KEY: 'gr',
    COHERE_API_KEY: 'co',
    ZAI_API_KEY: 'z',
    ENABLE_OVHCLOUD_KEYLESS: '1',
    ENABLE_LLM7_KEYLESS: '1',
    GITHUB_TOKEN: 'gh',
  };

  // Laptop online with opencode + openbot + freefall enabled
  const onlineCode = planSmartTaskRoute({
    text: 'Refactor this Python function',
    env: { ...cloudEnv, OPENCODE_ENABLED: '1', OPENBOT_ENABLED: '1', BRIDGE_ALLOW_FREEFALL_OBSERVE: '1' },
    laptopOnline: true,
    daemonsConnected: 1,
  });
  assert.ok(onlineCode.local_boost_available.includes('opencode'));
  assert.ok(onlineCode.local_boost_available.includes('openbot'));
  assert.equal(onlineCode.honest_agent_gates.muse, 'paused_by_owner');
  assert.equal(onlineCode.honest_agent_gates.hex, 'temp_mic_locked');

  const onlineResearch = planSmartTaskRoute({
    text: 'Conduct a deep research survey comparing catalyst papers',
    env: { ...cloudEnv, OPENCODE_ENABLED: '1', OPENBOT_ENABLED: '1', BRIDGE_ALLOW_FREEFALL_OBSERVE: '1' },
    laptopOnline: true,
    daemonsConnected: 1,
  });
  assert.ok(onlineResearch.local_boost_available.includes('freefall'));
  assert.ok(onlineResearch.local_boost_available.includes('opencode'));
  assert.ok(onlineResearch.local_boost_available.includes('openbot'));
  assert.equal(onlineResearch.hard_problem_reasoning.deeper_reasoning, true);
  assert.equal(onlineResearch.hard_problem_reasoning.verifier, 'claim_source_contradiction_check');

  // Laptop offline -> pure $0 cloud fallback, ZERO local boosts
  const offlineMath = planSmartTaskRoute({
    text: 'Prove the Schrodinger eigenvalue equation for a harmonic oscillator',
    env: cloudEnv,
    laptopOnline: false,
    daemonsConnected: 0,
  });
  assert.equal(offlineMath.ok, true);
  assert.equal(offlineMath.laptop_online, false);
  assert.deepEqual(offlineMath.local_boost_available, []);
  assert.equal(offlineMath.hard_problem_reasoning.verifier, 'verifyPhysicsConsistency');

  // Deterministic verifiers exposed live on command plane
  assert.equal(typeof HARD_PROBLEM_VERIFIERS.verifyPhysicsConsistency, 'function');
  assert.equal(typeof HARD_PROBLEM_VERIFIERS.guardMedicalResponse, 'function');
  assert.equal(HARD_PROBLEM_VERIFIERS.verifyPhysicsConsistency({ lhsDim: 'force', rhsDim: 'force' }).ok, true);
  assert.equal(HARD_PROBLEM_VERIFIERS.guardMedicalResponse({ query: 'dose of ibuprofen 200mg', response: 'Take 800 mg daily.' }).safe, false);

  const medRoute = resolveTelegramCommandPlane('/route summarize PubMed clinical trial meta-analysis', { isOwner: true, env: cloudEnv });
  assert.match(medRoute.text, /guardMedicalResponse/);

  const summary = buildTelegramAgentsSummaryReply({ env: cloudEnv, daemonsConnected: 0 });
  assert.match(summary, /paused_by_owner/);
  assert.match(summary, /temp_mic_locked/);
  assert.match(summary, /opencode\/deepseek-v4\.1-flash-free/);
  assert.match(summary, /freefall \(read-only\)/);

  // isTelegramLifeCommand helper sanity
  assert.equal(isTelegramLifeCommand(resolveTelegramCommandPlane('/fx 10 USD to EGP', { isOwner: true, env: cloudEnv })), true);
  assert.equal(isTelegramLifeCommand(resolveTelegramCommandPlane('/sticker Hi', { isOwner: true, env: cloudEnv })), true);
  assert.equal(isTelegramLifeCommand(resolveTelegramCommandPlane('/time', { isOwner: true, env: cloudEnv })), false);
});
