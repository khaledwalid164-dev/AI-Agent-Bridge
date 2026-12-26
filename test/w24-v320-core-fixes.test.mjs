import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    if (specifier.endsWith('.sql')) return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-workers-stub:DurableObject') {
      return { format: 'module', shortCircuit: true, source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
    }
    if (url.endsWith('.sql')) {
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    }
    return nextLoad(url, context);
  },
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const [
  { BridgeState },
  { handleIngress },
  { executeOnCloud },
  { generateFreeImage, generateFreeSpeech },
  { handleOpenClawChatCompletions },
  { handleTelegramCloudFileGen },
  { runWorkersAiVision, runWorkersAiWhisper },
  { generateMediaImage, handleTelegramStickerImageVoiceIntent },
  { runTelegramSuperpower },
  {
    WORKERS_AI_DAILY_SOFT_CAP,
    estimateWorkersAiNeurons,
    reserveWorkersAiNeurons,
    resolveWorkersAiSoftCap,
    runWorkersAiGuarded,
  },
  { deleteClientPrivacyData, exportClientPrivacyData },
  { telegramChatContextStore },
  { fetchHolidays, fetchWeather, formatPublicApiResult },
] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/ingress.mjs'),
  import('../src/cloud-executor.mjs'),
  import('../src/llm-mesh.mjs'),
  import('../src/openclaw-adapter.mjs'),
  import('../src/telegram-file-gen.mjs'),
  import('../src/telegram-media-extract.mjs'),
  import('../src/telegram-media-gen.mjs'),
  import('../src/telegram-superpower.mjs'),
  import('../src/workers-ai-budget.mjs'),
  import('../src/client-privacy-store.mjs'),
  import('../src/telegram-context.mjs'),
  import('../src/public-apis-toolkit.mjs'),
]);

function makeSqlCtx() {
  const db = new DatabaseSync(':memory:');
  const pending = [];
  let txDepth = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    const hasReturning = /\bRETURNING\b/i.test(sql);
    if (sql.includes(';') && sql.split(';').filter(s => s.trim()).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(sql) || hasReturning) {
      const rows = stmt.all(...params);
      return { rowsWritten: hasReturning ? rows.length : 0, toArray: () => rows };
    }
    const info = stmt.run(...params);
    return { rowsWritten: Number(info.changes ?? 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil(p) { if (p && typeof p.then === 'function') pending.push(p); },
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        if (txDepth > 0) return fn();
        txDepth += 1;
        db.exec('BEGIN IMMEDIATE');
        try {
          const out = fn();
          db.exec('COMMIT');
          return out;
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch { /* noop */ }
          throw err;
        } finally {
          txDepth -= 1;
        }
      },
      async getAlarm() { return null; },
      async setAlarm() {},
    },
  };
  return { db, ctx, sql: ctx.storage.sql, close: () => db.close(), flush: () => Promise.allSettled(pending) };
}

function setupPrivacyDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE client_profiles (user_id TEXT, chat_id TEXT, preferred_name TEXT, preferred_model TEXT, onboarding_stage TEXT, digest_enabled INTEGER DEFAULT 0, updated_at INTEGER, memory_opt_in INTEGER DEFAULT 0, retention_days INTEGER DEFAULT 30, PRIMARY KEY (user_id, chat_id));
    CREATE TABLE client_memory_notes (id TEXT PRIMARY KEY, user_id TEXT, chat_id TEXT, memory_type TEXT, content TEXT, confidence_score REAL, is_verified INTEGER, created_at INTEGER, expires_at INTEGER);
    CREATE TABLE telegram_album_buffer (album_key TEXT PRIMARY KEY, status TEXT, flush_at INTEGER, item_count INTEGER, payload_json TEXT, attempts INTEGER, last_error TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE telegram_inbox (update_id INTEGER PRIMARY KEY, status TEXT, payload_json TEXT, attempts INTEGER, next_attempt_at INTEGER, last_error TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE bridge_meta (key TEXT PRIMARY KEY, value TEXT);
  `);
  const queries = [];
  const sql = {
    exec(query, ...params) {
      const q = String(query).trim();
      queries.push({ q, params });
      const stmt = db.prepare(q);
      if (/^\s*(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(q)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows, rowsWritten: 0, changes: 0 };
      }
      const info = stmt.run(...params);
      return { toArray: () => [], rowsWritten: Number(info.changes || 0), changes: Number(info.changes || 0) };
    },
  };
  return { db, sql, queries };
}

test('W24-1: resolveWorkersAiSoftCap and reserveWorkersAiNeurons handle fractional inputs without truncating to 0', async () => {
  assert.equal(resolveWorkersAiSoftCap({ WORKERS_AI_DAILY_NEURON_CAP: '0.5' }), WORKERS_AI_DAILY_SOFT_CAP);
  assert.equal(resolveWorkersAiSoftCap({ WORKERS_AI_DAILY_NEURON_CAP: 0.9 }), WORKERS_AI_DAILY_SOFT_CAP);
  assert.equal(resolveWorkersAiSoftCap({ WORKERS_AI_DAILY_NEURON_CAP: '125.9' }), 125);
  assert.equal(resolveWorkersAiSoftCap({ WORKERS_AI_DAILY_NEURON_CAP: '999999' }), WORKERS_AI_DAILY_SOFT_CAP);
  assert.equal(resolveWorkersAiSoftCap({ WORKERS_AI_DAILY_NEURON_CAP: Number.NaN }), WORKERS_AI_DAILY_SOFT_CAP);

  const env = { AI: { run: async () => ({ response: 'ok' }) } };
  const model = '@cf/meta/llama-3.1-8b-instruct-fast';
  const input = { prompt: 'hello world' };
  const expectedEst = estimateWorkersAiNeurons(model, input);
  assert.ok(expectedEst > 0);

  const day = Date.UTC(2026, 11, 26, 12, 0, 0);
  const res = await reserveWorkersAiNeurons({ env, model, input, neurons: 0.5, now: day });
  assert.equal(res.allowed, true);
  assert.equal(res.estimated, expectedEst);
  assert.equal(res.used, expectedEst);
});

test('W24-1: reserveWorkersAiNeurons serializes concurrent calls against TOCTOU race and prefers atomic state.reserveWorkersAiUsage', async () => {
  const day = Date.UTC(2026, 11, 26, 14, 0, 0);
  let persisted = 0;
  const legacyState = {
    async getWorkersAiUsage() {
      await new Promise(r => setTimeout(r, 15));
      return persisted;
    },
    async recordWorkersAiUsage({ total }) {
      await new Promise(r => setTimeout(r, 15));
      persisted = Math.max(persisted, total);
    },
  };
  const env = {
    WORKERS_AI_DAILY_NEURON_CAP: '100',
    AI: { run: async () => ({ response: 'ok' }) },
  };
  const results = await Promise.all(
    Array.from({ length: 5 }, () => reserveWorkersAiNeurons({ env, neurons: 40, state: legacyState, now: day })),
  );
  assert.equal(results.filter(r => r.allowed).length, 2);
  assert.equal(results.filter(r => !r.allowed && r.reason === 'workers_ai_daily_budget_exceeded').length, 3);
  assert.equal(persisted, 80);

  // Prefer atomic reserveWorkersAiUsage RPC over separate get/record
  let atomicCalls = 0;
  let legacyReads = 0;
  let legacyWrites = 0;
  const atomicState = {
    async reserveWorkersAiUsage({ estimated, cap }) {
      atomicCalls += 1;
      return { allowed: estimated <= cap, used: estimated, remaining: Math.max(0, cap - estimated) };
    },
    async getWorkersAiUsage() { legacyReads += 1; return 0; },
    async recordWorkersAiUsage() { legacyWrites += 1; },
  };
  const envAtomic = {
    WORKERS_AI_DAILY_NEURON_CAP: '100',
    AI: { run: async (_m, _i, opts) => ({ response: opts?.signal ? 'sig' : 'ok' }) },
  };
  const rpcRes = await runWorkersAiGuarded({
    env: envAtomic,
    model: '@cf/meta/llama-3.1-8b-instruct-fast',
    input: { prompt: 'x' },
    options: { signal: new AbortController().signal },
    neurons: 30,
    state: atomicState,
    now: day,
  });
  assert.equal(rpcRes.ok, true);
  assert.equal(rpcRes.result.response, 'sig');
  assert.equal(atomicCalls, 1);
  assert.equal(legacyReads, 0);
  assert.equal(legacyWrites, 0);
});

test('W24-2: BridgeState atomic Workers AI budget methods persist monotonically and prune keys older than 7 days', async () => {
  const rig = makeSqlCtx();
  try {
    const state = new BridgeState(rig.ctx, {});
    assert.equal(state.getWorkersAiUsage('2026-12-26'), 0);
    assert.equal(state.getWorkersAiUsage('bad-day'), 0);

    // Seed old and recent keys + unrelated bridge_meta key
    rig.db.prepare('INSERT INTO bridge_meta(key, value) VALUES (?, ?)').run('workers_ai_usage:2026-12-10', '500');
    rig.db.prepare('INSERT INTO bridge_meta(key, value) VALUES (?, ?)').run('workers_ai_usage:2026-12-18', '400');
    rig.db.prepare('INSERT INTO bridge_meta(key, value) VALUES (?, ?)').run('workers_ai_usage:2026-12-20', '300');
    rig.db.prepare('INSERT INTO bridge_meta(key, value) VALUES (?, ?)').run('workersXaiXusage:2026-12-01', '999');

    const r1 = state.reserveWorkersAiUsage({ day: '2026-12-26', estimated: 60, cap: 100 });
    assert.deepEqual(r1, { allowed: true, used: 60, remaining: 40 });
    // Old keys (< 2026-12-19) pruned; 2026-12-20 and non-matching GLOB key preserved
    assert.equal(rig.db.prepare("SELECT value FROM bridge_meta WHERE key='workers_ai_usage:2026-12-10'").get(), undefined);
    assert.equal(rig.db.prepare("SELECT value FROM bridge_meta WHERE key='workers_ai_usage:2026-12-18'").get(), undefined);
    assert.ok(rig.db.prepare("SELECT value FROM bridge_meta WHERE key='workers_ai_usage:2026-12-20'").get());
    assert.ok(rig.db.prepare("SELECT value FROM bridge_meta WHERE key='workersXaiXusage:2026-12-01'").get());

    const r2 = state.reserveWorkersAiUsage({ day: '2026-12-26', estimated: 50, cap: 100 });
    assert.deepEqual(r2, { allowed: false, used: 60, remaining: 40 });
    assert.equal(state.getWorkersAiUsage('2026-12-26'), 60);

    assert.equal(state.recordWorkersAiUsage({ day: '2026-12-26', estimated: 10, total: 40 }), 60);
    assert.equal(state.recordWorkersAiUsage({ day: '2026-12-26', estimated: 20, total: 85 }), 85);
    assert.equal(state.getWorkersAiUsage('2026-12-26'), 85);

    assert.equal(state.reserveWorkersAiUsage({ day: '2026-99-99', estimated: 10, cap: 100 }).allowed, false);
    assert.equal(state.reserveWorkersAiUsage({ day: '2026-12-26', estimated: 0.5, cap: 100 }).allowed, false);
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('W24-3: all Workers AI callers are routed through runWorkersAiGuarded and blocked when daily budget is exhausted', async () => {
  // Static check: no raw env.AI.run outside workers-ai-budget.mjs
  for (const rel of [
    'src/ingress.mjs',
    'src/cloud-executor.mjs',
    'src/llm-mesh.mjs',
    'src/openclaw-adapter.mjs',
    'src/telegram-file-gen.mjs',
    'src/telegram-media-extract.mjs',
    'src/telegram-media-gen.mjs',
    'src/telegram-superpower.mjs',
  ]) {
    const content = readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(/env\.AI\??\.run\s*\(/.test(content), false, `Found unguarded env.AI.run in ${rel}`);
    assert.ok(content.includes('runWorkersAiGuarded'), `Missing runWorkersAiGuarded in ${rel}`);
  }

  let aiCalls = 0;
  const makeExhaustedEnv = (extra = {}) => ({
    WORKERS_AI_DAILY_NEURON_CAP: '10',
    AI: { run: async () => { aiCalls += 1; return { response: 'SHOULD_NOT_RUN' }; } },
    ...extra,
  });
  const noFetch = async () => new Response('down', { status: 503 });

  // Pre-exhaust each isolated env with a real DO reservation check via BridgeState
  const rig = makeSqlCtx();
  try {
    const doState = new BridgeState(rig.ctx, {});
    const today = new Date().toISOString().slice(0, 10);
    doState.recordWorkersAiUsage({ day: today, total: 100 });
    const bridgeEnv = {
      BRIDGE_DAEMON_TOKEN: 'fixture-daemon-tok',
      OPENCLAW_API_TOKEN: 'fixture-openclaw-tok',
      BRIDGE_STATE: { getByName: () => doState },
    };

    // ingress.mjs /ai/complete shares DO state across isolates
    const ingRes = await handleIngress(new Request('https://bridge.test/ai/complete', {
      method: 'POST',
      headers: { authorization: 'Bearer fixture-daemon-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'hello' }),
    }), makeExhaustedEnv(bridgeEnv));
    assert.equal(ingRes.status, 429);

    // cloud-executor.mjs
    await assert.rejects(
      () => executeOnCloud({
        job: { idempotency_key: 'w24-ce', target_agent: 'workers-ai', task: 'hi' },
        env: makeExhaustedEnv(),
        fetchImpl: noFetch,
      }),
      /workers_ai_daily_budget_exceeded/,
    );

    // llm-mesh.mjs generateFreeImage & generateFreeSpeech
    const freeImg = await generateFreeImage({ prompt: 'cat', env: makeExhaustedEnv(), fetchImpl: noFetch, state: doState });
    assert.equal(freeImg.ok, false);
    const freeTts = await generateFreeSpeech({ text: 'hello', env: makeExhaustedEnv(), fetchImpl: noFetch, state: doState });
    assert.equal(freeTts.ok, false);

    // openclaw-adapter.mjs
    const ocRes = await handleOpenClawChatCompletions(new Request('https://bridge.test/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer fixture-openclaw-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    }), makeExhaustedEnv(bridgeEnv), null, () => doState);
    assert.equal(ocRes.status, 429);

    // telegram-file-gen.mjs
    const replies = [];
    const fgRes = await handleTelegramCloudFileGen({
      text: '/file notes.md short test',
      env: makeExhaustedEnv(),
      chatId: 'c1',
      isOwner: true,
      fetchImpl: noFetch,
      deps: {
        sendReply: async (_e, _c, t) => { replies.push(t); return true; },
        sendMultipart: async () => true,
      },
    });
    assert.equal(fgRes.handled, true);
    assert.equal(fgRes.generated, undefined);

    // telegram-media-extract.mjs
    const visionAttempts = [];
    const visionOut = await runWorkersAiVision(makeExhaustedEnv(), new Uint8Array([1, 2, 3]), 'describe', visionAttempts, doState);
    assert.equal(visionOut.text, '');
    assert.equal(visionAttempts[0]?.status, 'blocked');

    const whisperAttempts = [];
    const whisperOut = await runWorkersAiWhisper(makeExhaustedEnv(), new Uint8Array([1, 2, 3]), whisperAttempts, doState);
    assert.equal(whisperOut, '');
    assert.equal(whisperAttempts[0]?.status, 'blocked');

    // telegram-media-gen.mjs
    const medImg = await generateMediaImage({ prompt: 'sunrise', env: makeExhaustedEnv(), fetchImpl: noFetch, state: doState });
    assert.equal(medImg.ok, false);
    assert.equal(medImg.attempts[0]?.status, 'blocked');

    const stickerRes = await handleTelegramStickerImageVoiceIntent({
      text: 'draw a tree',
      env: makeExhaustedEnv(),
      chatId: 'c1',
      fetchImpl: noFetch,
      state: doState,
      deps: { sendMultipart: async () => false },
    });
    assert.equal(stickerRes.handled, false);

    // telegram-superpower.mjs
    await assert.rejects(
      () => runTelegramSuperpower({
        prompt: 'hi',
        env: makeExhaustedEnv(),
        fetchImpl: noFetch,
      }),
      /workers_ai_daily_budget_exceeded/,
    );

    assert.equal(aiCalls, 0);
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('W24-4: client-privacy-store paginates >4000 rows, flags memory_notes truncation, and preserves group/DM contexts', () => {
  const { db, sql, queries } = setupPrivacyDb();
  const baseTs = 1_700_000_000_000;
  try {
    db.prepare('INSERT INTO client_profiles(user_id,chat_id,onboarding_stage,digest_enabled,updated_at,memory_opt_in,retention_days) VALUES(?,?,?,?,?,?,?)')
      .run('target', 'target', 'named', 0, baseTs, 1, 30);

    // Insert 4,200 inbox rows and 4,200 album rows with target user's row at the VERY OLDEST position
    const insInbox = db.prepare('INSERT INTO telegram_inbox VALUES(?,?,?,?,?,?,?,?)');
    const insAlbum = db.prepare('INSERT INTO telegram_album_buffer VALUES(?,?,?,?,?,?,?,?,?)');
    db.exec('BEGIN');
    for (let i = 0; i < 4200; i += 1) {
      const uid = i === 0 ? 'target' : `other-${i}`;
      const cid = i === 0 ? 'target' : `other-${i}`;
      const ts = baseTs + i;
      insInbox.run(i + 1, 'done', JSON.stringify({ update_id: i + 1, message: { from: { id: uid }, chat: { id: cid }, text: 'm' } }), 0, ts, null, ts, ts);
      const albumCid = i === 0 ? 'target' : (i <= 4050 ? 'target' : `other-${i}`);
      const albumUid = i === 0 ? 'target' : `other-${i}`;
      insAlbum.run(`${albumCid}:grp-${i}`, 'buffered', ts, 1, JSON.stringify([{ message: { from: { id: albumUid }, chat: { id: albumCid } } }]), 0, null, ts, ts);
    }
    const insNote = db.prepare('INSERT INTO client_memory_notes VALUES(?,?,?,?,?,?,?,?,?)');
    for (let i = 0; i < 105; i += 1) {
      insNote.run(`note-${i}`, 'target', 'target', 'fact', `Memory ${i}`, 1, 1, baseTs + i, null);
    }
    db.exec('COMMIT');

    queries.length = 0;
    const exp = exportClientPrivacyData(sql, 'target', 'target');
    assert.equal(exp.telegram_inbox.length, 1);
    assert.equal(exp.telegram_inbox[0].update_id, 1);
    assert.equal(exp.telegram_album_buffer.length, 1);
    assert.equal(exp.telegram_album_buffer[0].album_key, 'target:grp-0');
    assert.equal(exp.memory_notes.length, 100);
    assert.equal(exp.truncated, true);
    assert.equal(exp.has_more, true);
    assert.equal(exp.memory_notes_has_more, true);

    // Exactly 100 notes should NOT set memory_notes_has_more
    db.prepare('INSERT INTO client_profiles(user_id,chat_id,onboarding_stage,digest_enabled,updated_at,memory_opt_in,retention_days) VALUES(?,?,?,?,?,?,?)')
      .run('exact100', 'exact100', 'named', 0, baseTs, 1, 30);
    for (let i = 0; i < 100; i += 1) {
      insNote.run(`ex-${i}`, 'exact100', 'exact100', 'fact', `Exact ${i}`, 1, 1, baseTs + i, null);
    }
    const expExact = exportClientPrivacyData(sql, 'exact100', 'exact100');
    assert.equal(expExact.memory_notes.length, 100);
    assert.equal(expExact.memory_notes_has_more, undefined);

    const inboxExportQueries = queries.filter(x => x.q.startsWith('SELECT update_id, status, payload_json, created_at, updated_at FROM telegram_inbox'));
    assert.ok(inboxExportQueries.length >= 9, `expected >=9 paginated inbox pages, got ${inboxExportQueries.length}`);
    assert.ok(inboxExportQueries.every(x => /LIMIT \?/.test(x.q) && x.params.at(-1) === 500));

    // Verify group chat privacy delete does NOT wipe shared group chat context or user's unrelated DM context
    const groupCid = '-100999';
    telegramChatContextStore._chats.set(groupCid, { text: [{ text: 'group msg' }], media: [], task: [] });
    telegramChatContextStore._chats.set('target', { text: [{ text: 'dm msg' }], media: [], task: [] });
    const grpDel = deleteClientPrivacyData(sql, 'target', groupCid);
    assert.equal(grpDel.ok, true);
    assert.equal(grpDel.counts.telegram_chat_context_store, 0);
    assert.equal(telegramChatContextStore._chats.has(groupCid), true);
    assert.equal(telegramChatContextStore._chats.has('target'), true);

    // DM delete uses bounded 500-row chunks on telegram_inbox, deletes oldest target row, keeps others, and evicts DM context
    queries.length = 0;
    const dmDel = deleteClientPrivacyData(sql, 'target', 'target');
    assert.equal(dmDel.ok, true);
    assert.equal(dmDel.counts.telegram_inbox, 1);
    assert.equal(dmDel.counts.telegram_album_buffer, 1);
    assert.equal(dmDel.counts.telegram_chat_context_store, 1);
    assert.equal(telegramChatContextStore._chats.has('target'), false);
    assert.equal(telegramChatContextStore._chats.has(groupCid), true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM telegram_inbox').get().n, 4199);

    const inboxDelQueries = queries.filter(x => x.q.startsWith('SELECT update_id, payload_json FROM telegram_inbox'));
    assert.ok(inboxDelQueries.length >= 9, `expected >=9 paginated inbox delete scans, got ${inboxDelQueries.length}`);
    assert.ok(inboxDelQueries.every(x => /LIMIT \?/.test(x.q) && x.params.at(-1) === 500));

    telegramChatContextStore._chats.delete(groupCid);
  } finally {
    db.close();
  }
});

test('W24-5: weather and holiday APIs strip bidi control characters from fields and formatted output', async () => {
  const BIDI_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;

  const weatherRes = await fetchWeather({ city: 'Cairo\u202E' }, {
    fetchImpl: async (url) => {
      if (String(url).includes('geocoding-api.open-meteo.com')) {
        return Response.json({
          results: [{ name: 'Cairo\u202E\u2066', country_code: 'EG\u200F\u061C', latitude: 30.04, longitude: 31.23 }],
        });
      }
      return Response.json({
        current: { temperature_2m: 28, relative_humidity_2m: 40, wind_speed_10m: 12 },
        daily: { temperature_2m_max: [31], temperature_2m_min: [19] },
      });
    },
  });
  assert.equal(weatherRes.ok, true);
  assert.equal(weatherRes.location, 'Cairo, EG');
  assert.equal(BIDI_RE.test(weatherRes.location), false);
  const weatherText = formatPublicApiResult(weatherRes);
  assert.equal(BIDI_RE.test(weatherText), false);
  assert.equal(BIDI_RE.test(formatPublicApiResult({ ...weatherRes, location: 'Alex\u202E, EG\u2069' })), false);

  const holidayRes = await fetchHolidays({ countryCode: 'EG', year: 2026 }, {
    fetchImpl: async () => Response.json([
      { date: '2026-01-07', name: 'Coptic Christmas\u202E', localName: '\u2066عيد الميلاد\u2069' },
      { date: '2026-04-25', name: '\u202E\u200F', localName: 'Sinai Liberation Day\u061C' },
    ]),
  });
  assert.equal(holidayRes.ok, true);
  assert.equal(holidayRes.items[0].name, 'Coptic Christmas');
  assert.equal(holidayRes.items[0].localName, 'عيد الميلاد');
  assert.equal(holidayRes.items[1].name, 'Sinai Liberation Day');
  assert.equal(holidayRes.items[1].localName, 'Sinai Liberation Day');
  const holidayText = formatPublicApiResult(holidayRes);
  assert.equal(BIDI_RE.test(holidayText), false);
  assert.equal(BIDI_RE.test(formatPublicApiResult({
    ...holidayRes,
    countryCode: 'EG\u202E',
    items: [{ date: '2026-01-01\u200F', name: 'New Year\u202E' }],
  })), false);
});
