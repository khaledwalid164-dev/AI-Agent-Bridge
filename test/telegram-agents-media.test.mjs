// Telegram direct agents (Muse/Instinct/dot) + media honesty proof tests.
// Fail-closed gates, owner-only routing, fallback:false (no mesh
// impersonation), generalized handoff lifecycle, provider==target
// completion, and explicit media_unreadable marker/audit with correct
// MIME/size handling (no truncation, animation never to image models).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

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

const { parseTelegramAgentCommand, parseTelegramAgentsCommand, isTelegramAgentEnabled, telegramAgentStatus } =
  await import('../src/telegram-agents.mjs');
const { isCloudEligible, executeOnCloud, CLOUD_ONLY_TARGET_AGENTS } = await import('../src/cloud-executor.mjs');
const { handleIngress, processTelegramMedia, normalizeGeminiMimeType, telegramMediaCapBytes } =
  await import('../src/ingress.mjs');
const { BridgeState } = await import('../src/worker.mjs');
const { parseEnvelope } = await import('../src/protocol.mjs');

function fixture(envExtra = {}) {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null; let txDepth = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(x => x.trim()).length > 1 && params.length === 0) {
      db.exec(sql); return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params); return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = stmt.run(...params); return { rowsWritten: Number(result.changes ?? 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {}, getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        if (txDepth) return fn();
        txDepth++; db.exec('BEGIN IMMEDIATE');
        try { const out = fn(); db.exec('COMMIT'); return out; }
        catch (err) { db.exec('ROLLBACK'); throw err; } finally { txDepth--; }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(v) { alarmAt = v; },
    },
  };
  const env = { CF_WEBHOOK_SHARED_SECRET: 'fixture', ...envExtra };
  return { db, ctx, env, state: new BridgeState(ctx, env) };
}

// ---------- parser / registry / gates ----------
test('parser: slash, @bot suffix, mention, zero-width; exact names only', () => {
  assert.deepEqual(parseTelegramAgentCommand('/muse do x'), { agent: 'muse', task: 'do x' });
  assert.deepEqual(parseTelegramAgentCommand('/instinct@khaled_bridge_2026_bot hi'), { agent: 'instinct', task: 'hi' });
  assert.deepEqual(parseTelegramAgentCommand('@dot: ping'), { agent: 'dot', task: 'ping' });
  assert.deepEqual(parseTelegramAgentCommand('​/muse task'), { agent: 'muse', task: 'task' });
  assert.deepEqual(parseTelegramAgentCommand('/dot'), { agent: 'dot', task: '' });
  for (const bad of ['/muse2 x', '/dotfiles x', 'hi /muse x', 'hi @dot x', '/agents', '', '/instinct2']) {
    assert.equal(parseTelegramAgentCommand(bad), null, bad);
  }
  assert.equal(parseTelegramAgentsCommand('/agents'), true);
  assert.equal(parseTelegramAgentsCommand('/agents@khaled_bridge_2026_bot'), true);
  assert.equal(parseTelegramAgentsCommand('/agentsx'), false);
});

test('gates: exact 1 only, per agent; status has no secret values', () => {
  for (const [agent, envName] of [['muse', 'MUSE_ENABLED'], ['instinct', 'INSTINCT_ENABLED'], ['dot', 'DOT_ENABLED']]) {
    assert.equal(isTelegramAgentEnabled(agent, {}), false);
    assert.equal(isTelegramAgentEnabled(agent, { [envName]: '0' }), false);
    assert.equal(isTelegramAgentEnabled(agent, { [envName]: 'true' }), false);
    assert.equal(isTelegramAgentEnabled(agent, { [envName]: 1 }), false);
    assert.equal(isTelegramAgentEnabled(agent, { [envName]: '1' }), true);
  }
  const status = telegramAgentStatus({ MUSE_ENABLED: '1', DOT_ENABLED: 'yes' });
  assert.deepEqual(status.map(a => [a.agent, a.enabled]), [['muse', true], ['instinct', false], ['dot', false]]);
  assert.doesNotMatch(JSON.stringify(status), /_ENABLED|secret/i);
});

test('no mesh impersonation: eligibility + executeOnCloud terminal throw', async () => {
  const env = { AI: { run: async () => ({}) }, GEMINI_API_KEY: 'fixture', ZAI_API_KEY: 'fixture' };
  for (const agent of ['instinct', 'dot']) {
    assert.ok(CLOUD_ONLY_TARGET_AGENTS.includes(agent));
    assert.equal(isCloudEligible({ targetAgent: agent, env, fallback: true, forceCloudFallback: true }), false);
    await assert.rejects(
      executeOnCloud({ env, job: { task: 'x', target_agent: agent, fallback: false } }),
      new RegExp(`unsupported target_agent: ${agent} \\(external handoff only\\)`),
    );
  }
  assert.equal(isCloudEligible({ targetAgent: 'muse', env, fallback: false }), false); // N109 gate
  await assert.rejects(
    executeOnCloud({ env, job: { task: 'x', target_agent: 'muse', fallback: false } }),
    /unsupported target_agent: muse \(external handoff only\)/,
  );
});

test('protocol envelope accepts dot', () => {
  const env = parseEnvelope(JSON.stringify({
    version: 1, messageId: 'm1', taskId: 't1', correlationId: 'c1', parentTaskId: null,
    sender: 'dot', recipient: 'muse', type: 'task', priority: 'normal', status: 'PENDING',
    timestamp: new Date().toISOString(), objective: 'x', context: '',
    authorizedActions: [], deliverables: [], approvalRequirements: [],
    conversationRound: 0, retryCount: 0, result: null, error: null,
  }));
  assert.equal(env.sender, 'dot');
});

// ---------- Telegram handler ----------
const WEBHOOK_SECRET = 'fixture-webhook';
function telegramStub(dispatchResult = { status: 'queued', deduplicated: false }) {
  const dispatched = [];
  const state = {
    async recordTelegramUserActivity() {},
    async recordCrossChannelActivity() {},
    async upsertClientProfile() {},
    async getClientProfile() { return { first_use_notified_at: Date.now() }; },
    async dispatchEvent(key, channel, payload, decision, options) {
      dispatched.push({ key, channel, payload, decision, options });
      return dispatchResult;
    },
  };
  return { state, dispatched };
}
async function sendTelegram(state, envExtra, message, updateId = 1) {
  const sent = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith('/sendMessage')) sent.push(JSON.parse(init.body).text);
    return Response.json({ ok: true, result: { file_path: 'x/y.jpg', file_size: 3 } });
  };
  try {
    const env = {
      TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
      TELEGRAM_ALLOWED_CHAT_ID: '12345',
      TELEGRAM_BOT_TOKEN: 'fixture-bot',
      CF_WEBHOOK_SHARED_SECRET: 'fixture',
      BRIDGE_STATE: { getByName: () => state },
      ...envExtra,
    };
    const res = await handleIngress(new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: updateId, message }),
    }), env, null);
    assert.equal(res.status, 200);
    return sent;
  } finally { globalThis.fetch = originalFetch; }
}
const ownerMsg = text => ({ message_id: 7, chat: { id: 12345 }, from: { id: 99, first_name: 'Owner' }, text });

test('telegram: disabled agent honest reply, no dispatch, no mesh substitute', async () => {
  const { state, dispatched } = telegramStub();
  const sent = await sendTelegram(state, {}, ownerMsg('/instinct hello'));
  assert.equal(dispatched.length, 0);
  assert.match(sent.join('\n'), /Instinct is not enabled yet.*INSTINCT_ENABLED=1.*No task was dispatched/);
});

test('telegram: empty task usage, no dispatch', async () => {
  const { state, dispatched } = telegramStub();
  const sent = await sendTelegram(state, { DOT_ENABLED: '1' }, ownerMsg('/dot'));
  assert.equal(dispatched.length, 0);
  assert.match(sent.join('\n'), /Usage: \/dot &lt;task&gt;/);
});

test('telegram: public user refused even when enabled; owner dispatches fallback:false', async () => {
  const pub = telegramStub();
  const sentPub = await sendTelegram(pub.state, { MUSE_ENABLED: '1', TELEGRAM_ALLOW_PUBLIC_USERS: '1' },
    { message_id: 8, chat: { id: 999 }, from: { id: 777, first_name: 'Pub' }, text: '/muse secret task' }, 2);
  assert.equal(pub.dispatched.length, 0);
  assert.match(sentPub.join('\n'), /owner-only/);

  const own = telegramStub();
  const sent = await sendTelegram(own.state, { INSTINCT_ENABLED: '1' }, ownerMsg('@instinct review this'), 3);
  assert.equal(own.dispatched.length, 1);
  const d = own.dispatched[0];
  assert.equal(d.decision.target_agent, 'instinct');
  assert.equal(d.decision.fallback, false);
  assert.equal(d.decision.untrusted_source, false);
  assert.equal(d.payload.task, 'review this');
  assert.match(sent.join('\n'), /Queued for Instinct.*never answered by another model/);
});

test('telegram: /agents owner status reflects gates; queue-full acked truthfully', async () => {
  const { state, dispatched } = telegramStub();
  const sent = await sendTelegram(state, { MUSE_ENABLED: '1' }, ownerMsg('/agents'), 4);
  assert.equal(dispatched.length, 0);
  assert.match(sent.join('\n'), /\/muse Muse: enabled/);
  assert.match(sent.join('\n'), /\/dot dot: disabled/);

  const full = telegramStub({ queue_full: true, queue_depth: 50, max_queued: 50 });
  const sentFull = await sendTelegram(full.state, { DOT_ENABLED: '1' }, ownerMsg('/dot work'), 5);
  assert.match(sentFull.join('\n'), /NOT queued for dot/);
});

// ---------- handoff lifecycle (worker) ----------
test('handoff lifecycle per agent: plane/TTL, no offline deadline, expiry blocked', async () => {
  for (const agent of ['muse', 'instinct', 'dot']) {
    const f = fixture({ [`${agent.toUpperCase()}_HANDOFF_TTL_MS`]: '60000' });
    f.state.setControlMode('RUNNING');
    const before = Date.now();
    const out = await f.state.dispatchEvent(`tg-${agent}`, 'telegram',
      { task: 'x', reply_target: 'telegram:12345:1', target_agent: agent },
      { mode: 'router', source: 'telegram', task: 'x', target_agent: agent, fallback: false, reply_target: 'telegram:12345:1' });
    assert.equal(out.status, 'queued');
    const row = f.db.prepare('SELECT status,target_agent,execution_plane,handoff_expires_at,offline_deadline_at FROM jobs WHERE idempotency_key=?').get(`tg-${agent}`);
    assert.equal(row.execution_plane, `${agent}-connector`);
    assert.equal(row.offline_deadline_at, null);
    assert.ok(row.handoff_expires_at >= before + 59000 && row.handoff_expires_at <= Date.now() + 61000);
    // daemon claim must not steal a cloud-only handoff job
    assert.equal(f.state.claimNextJob({}), null);
    // resume schedules nothing for handoff agents
    assert.equal((await f.state.resumeCloudJobs(Date.now())).scheduled, 0);
    // expiry -> blocked, never succeeded
    f.db.prepare('UPDATE jobs SET handoff_expires_at=? WHERE idempotency_key=?').run(Date.now() - 1, `tg-${agent}`);
    f.state.sweepExpiredLeases(Date.now());
    const after = f.db.prepare('SELECT status,last_error FROM jobs WHERE idempotency_key=?').get(`tg-${agent}`);
    assert.equal(after.status, 'blocked');
    assert.match(after.last_error, /external handoff expired/);
  }
});

test('handoff completion: provider must equal target; false-success rejected', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('tg-inst', 'telegram', { task: 'x', target_agent: 'instinct' },
    { mode: 'router', task: 'x', target_agent: 'instinct', fallback: false });
  const wrong = f.state.completeExternalHandoff('tg-inst', { ok: true, provider: 'muse', output: 'done in detail here' });
  assert.equal(wrong.updated, false);
  assert.equal(wrong.reason, 'provider_mismatch');
  assert.equal(f.db.prepare("SELECT status FROM jobs WHERE idempotency_key='tg-inst'").get().status, 'queued');
  const mesh = f.state.completeExternalHandoff('tg-inst', { ok: true, provider: 'cohere', output: 'done in detail here' });
  assert.equal(mesh.updated, false);
  const bad = f.state.completeExternalHandoff('tg-inst', { ok: true, provider: 'instinct', output: '{"success":false,"error":"boom"}' });
  assert.equal(bad.updated, false);
  assert.equal(bad.invalid_success, true);
  const good = f.state.completeExternalHandoff('tg-inst', { ok: true, provider: 'instinct', output: 'Instinct completed the requested review with full detail.' });
  assert.equal(good.updated, true);
  assert.equal(good.status, 'succeeded');
  const row = f.db.prepare("SELECT status,provider,execution_plane FROM jobs WHERE idempotency_key='tg-inst'").get();
  assert.deepEqual([row.status, row.provider, row.execution_plane], ['succeeded', 'instinct', 'instinct-connector']);
});

// ---------- media ----------
function mediaFetch(bytes, { geminiText = null, geminiCalls = [], zaiCalls = [] } = {}) {
  return async (url, init = {}) => {
    const target = String(url);
    if (target.includes('/getFile?')) return Response.json({ ok: true, result: { file_path: 'media/file.bin', file_size: bytes.length } });
    if (target.includes('/file/bot')) return new Response(bytes);
    if (target.includes('generativelanguage.googleapis.com')) {
      geminiCalls.push(JSON.parse(init.body));
      return geminiText
        ? Response.json({ candidates: [{ content: { parts: [{ text: geminiText }] } }] })
        : new Response('unavailable', { status: 503 });
    }
    if (target.includes('api.z.ai')) { zaiCalls.push(JSON.parse(init.body)); return new Response('no', { status: 429 }); }
    return Response.json({ ok: true });
  };
}
async function withFetch(fetchImpl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try { return await fn(); } finally { globalThis.fetch = original; }
}
const mediaEnv = extra => ({ TELEGRAM_BOT_TOKEN: 'fixture-bot', ...extra });

test('media: photo vision failure -> media_unreadable vision_failed, no fabricated description', async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const out = await withFetch(mediaFetch(bytes), () => processTelegramMedia(
    { type: 'photo', file_id: 'p1', file_size: 3 },
    mediaEnv({ AI: { run: async () => { throw new Error('llava down'); } } }), null, {}));
  assert.equal(out.media_unreadable, true);
  assert.equal(out.media_unreadable_reason, 'vision_failed');
  assert.equal(out.image_description, undefined);
});

test('media: >4MB photo skips LLaVA (no truncation), Gemini still reads it', async () => {
  const bytes = new Uint8Array(5 * 1024 * 1024).fill(7);
  let aiCalls = 0; const geminiCalls = [];
  const out = await withFetch(mediaFetch(bytes, { geminiText: 'a large photo', geminiCalls }), () => processTelegramMedia(
    { type: 'photo', file_id: 'p2', file_size: bytes.length },
    mediaEnv({ AI: { run: async () => { aiCalls++; return { description: 'truncated lie' }; } }, GEMINI_API_KEY: 'fixture' }), null, {}));
  assert.equal(aiCalls, 0);
  assert.equal(out.image_description, 'a large photo');
  assert.equal(geminiCalls[0].contents[0].parts[1].inlineData.mimeType, 'image/jpeg');
  assert.equal(out.media_unreadable, undefined);
});

test('media: animation never sent to image models; Gemini video MIME; failure marked', async () => {
  const bytes = new Uint8Array([9, 9, 9]);
  let aiCalls = 0; const geminiCalls = []; const zaiCalls = [];
  const env = mediaEnv({ AI: { run: async () => { aiCalls++; return { description: 'lie' }; } }, GEMINI_API_KEY: 'fixture', ZAI_API_KEY: 'fixture' });
  const ok = await withFetch(mediaFetch(bytes, { geminiText: 'a looping clip', geminiCalls, zaiCalls }),
    () => processTelegramMedia({ type: 'animation', file_id: 'a1', file_size: 3, mime_type: 'video/mp4' }, env, null, {}));
  assert.equal(aiCalls, 0); assert.equal(zaiCalls.length, 0);
  assert.equal(ok.image_description, 'a looping clip');
  assert.equal(geminiCalls[0].contents[0].parts[1].inlineData.mimeType, 'video/mp4');
  const bad = await withFetch(mediaFetch(bytes), () => processTelegramMedia(
    { type: 'animation', file_id: 'a2', file_size: 3, mime_type: 'video/mp4' }, mediaEnv({}), null, {}));
  assert.equal(bad.media_unreadable, true);
  assert.equal(bad.media_unreadable_reason, 'vision_failed');
});

test('media: MIME passthrough truthful — png stays png, heic skipped not mislabeled', async () => {
  assert.equal(normalizeGeminiMimeType('image/png', 'photo'), 'image/png');
  assert.equal(normalizeGeminiMimeType('image/heic', 'photo'), null);
  assert.equal(normalizeGeminiMimeType('video/avi', 'video'), null);
  assert.equal(normalizeGeminiMimeType(null, 'photo'), 'image/jpeg');
  assert.equal(normalizeGeminiMimeType(null, 'animation'), 'video/mp4');
  const bytes = new Uint8Array([1, 2]);
  const geminiCalls = []; const zaiCalls = [];
  const env = mediaEnv({ GEMINI_API_KEY: 'fixture', ZAI_API_KEY: 'fixture' });
  const png = await withFetch(mediaFetch(bytes, { geminiText: 'PNG diagram: total 42.50 USD, label Billing, date 2026-12-20.', geminiCalls, zaiCalls }),
    () => processTelegramMedia({ type: 'document', file_id: 'd1', file_size: 2, mime_type: 'image/png', file_name: 'x.png' }, env, null, {}));
  assert.match(png.image_description, /42\.50/);
  assert.equal(geminiCalls[0].contents[0].parts[1].inlineData.mimeType, 'image/png');
  const heic = await withFetch(mediaFetch(bytes, { geminiText: 'lie', geminiCalls, zaiCalls }),
    () => processTelegramMedia({ type: 'document', file_id: 'd2', file_size: 2, mime_type: 'image/heic', file_name: 'x.heic' }, env, null, {}));
  assert.equal(geminiCalls.length, 1); // heic never reached Gemini
  assert.equal(zaiCalls.length, 0);
  assert.equal(heic.media_unreadable, true);
  assert.equal(heic.image_description, undefined);
});

test('media: uniform 19.5MiB Bot-API-ceiling cap; oversized marked before download', async () => {
  assert.equal(telegramMediaCapBytes('photo'), Math.floor(19.5 * 1024 * 1024));
  assert.equal(telegramMediaCapBytes('document'), Math.floor(19.5 * 1024 * 1024));
  assert.equal(telegramMediaCapBytes('animation'), Math.floor(19.5 * 1024 * 1024));
  let fetchCalls = 0;
  const out = await withFetch(async () => { fetchCalls++; return Response.json({ ok: true }); },
    () => processTelegramMedia({ type: 'photo', file_id: 'big', file_size: 100 * 1024 * 1024 }, mediaEnv({}), null, {}));
  assert.equal(fetchCalls, 0);
  assert.equal(out.media_oversized, true);
  assert.equal(out.media_unreadable, true);
  assert.equal(out.media_unreadable_reason, 'oversized');
});

test('media: voice/video/download/sticker failures carry explicit reasons', async () => {
  const bytes = new Uint8Array([4, 5]);
  const voice = await withFetch(mediaFetch(bytes), () => processTelegramMedia(
    { type: 'voice', file_id: 'v1', file_size: 2, mime_type: 'audio/ogg' }, mediaEnv({}), null, {}));
  assert.deepEqual([voice.media_unreadable, voice.media_unreadable_reason, voice.transcript], [true, 'transcription_failed', undefined]);
  const video = await withFetch(mediaFetch(bytes), () => processTelegramMedia(
    { type: 'video', file_id: 'v2', file_size: 2, mime_type: 'video/mp4' }, mediaEnv({}), null, {}));
  assert.deepEqual([video.media_unreadable, video.media_unreadable_reason], [true, 'vision_failed']);
  const dl = await withFetch(async () => new Response('no', { status: 404 }), () => processTelegramMedia(
    { type: 'photo', file_id: 'p9', file_size: 2 }, mediaEnv({}), null, {}));
  assert.deepEqual([dl.media_unreadable, dl.media_unreadable_reason], [true, 'download_failed']);
  const sticker = await withFetch(mediaFetch(bytes), () => processTelegramMedia(
    { type: 'sticker', file_id: 's1', file_size: 2, mime_type: 'image/webp', emoji: 'x' }, mediaEnv({}), null, {}));
  assert.equal(sticker.media_unreadable, true);
  assert.match(sticker.image_description, /Sticker/); // metadata only, not fabricated vision
});

test('media: ingress task carries marker; worker audit records media_unreadable reason', async () => {
  const { state, dispatched } = telegramStub();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mediaFetch(new Uint8Array([1, 2, 3]));
  try {
    const env = {
      TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET, TELEGRAM_ALLOWED_CHAT_ID: '12345',
      TELEGRAM_BOT_TOKEN: 'fixture-bot', CF_WEBHOOK_SHARED_SECRET: 'fixture',
      BRIDGE_STATE: { getByName: () => state },
    };
    const res = await handleIngress(new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: 42, message: { message_id: 42, chat: { id: 12345 }, from: { id: 99 }, photo: [{ file_id: 'ph1', file_size: 3 }] } }),
    }), env, null);
    assert.equal(res.status, 200);
  } finally { globalThis.fetch = originalFetch; }
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].payload.media_unreadable, true);
  assert.equal(dispatched[0].payload.media_unreadable_reason, 'vision_failed');
  assert.match(dispatched[0].payload.task, /\[media_unreadable: vision_failed\]/);
  assert.doesNotMatch(dispatched[0].payload.task, /Image description:/);

  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('tg-media-audit', 'telegram',
    { task: 'x', media: { type: 'photo', media_unreadable: true, media_unreadable_reason: 'vision_failed' }, media_unreadable: true, media_unreadable_reason: 'vision_failed' },
    { mode: 'router', task: 'x', target_agent: 'multimodal', fallback: true });
  const audit = f.db.prepare("SELECT detail FROM audit_events WHERE event_type='media_unreadable'").get();
  assert.ok(audit, 'media_unreadable audit row');
  assert.match(audit.detail, /vision_failed/);
});
