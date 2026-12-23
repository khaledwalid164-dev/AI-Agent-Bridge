// Tier-0 Telegram fast-path proof tests (Instinct proposal).
// Exact whole-message intents only; owner gate first; audit per
// decision; no dispatch job for Tier-0; complex questions containing
// greeting/help words escalate; non-owners get zero fast-path info.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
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

const { classifyTelegramFastPath, buildTelegramFastPathReply, TELEGRAM_FAST_PATH_INTENTS } =
  await import('../src/telegram-fast-path.mjs');
const { handleIngress } = await import('../src/ingress.mjs');

// ---------- classifier: exact intents ----------
test('fast-path classifier: exact Tier-0 intents only (EN + AR + @bot)', () => {
  const cases = [
    ['hi', 'greeting'], ['Hello!', 'greeting'], ['السلام عليكم', 'greeting'],
    ['صباح الخير', 'greeting'], ['إزيك؟', 'greeting'], ['أهلاً وسهلاً', 'greeting'],
    ['/help', 'help'], ['/help@khaled_bridge_2026_bot', 'help'], ['help', 'help'], ['مساعدة', 'help'],
    ['/agents', 'agents'], ['/agents@khaled_bridge_2026_bot', 'agents'],
    ['/status', 'status'], ['status', 'status'], ['الحالة', 'status'], ['bridge status', 'status'],
    ['/time', 'time'], ['time', 'time'], ['الساعة كام؟', 'time'], ['what time is it', 'time'],
  ];
  for (const [text, intent] of cases) {
    assert.deepEqual(classifyTelegramFastPath(text), { intent }, text);
  }
  assert.deepEqual([...TELEGRAM_FAST_PATH_INTENTS], ['greeting', 'help', 'agents', 'status', 'time']);
});

test('fast-path classifier: false-positive controls escalate (null)', () => {
  const escalate = [
    'hello, help me debug the bridge dispatch queue',
    'hi, what is the status of job tg-123 and why did it fail?',
    'help me write a status report about the agents',
    'السلام عليكم، ممكن تساعدني في إصلاح خطأ الـ dispatch؟',
    'مساعدة في كتابة كود يقرأ الحالة من قاعدة البيانات',
    '/help me deploy', '/status of the last job', '/agents please review this',
    '/muse hello', '/instinct help', '/dot status', '@muse hi',
    'agents', 'hello world', 'good morning team, standup notes attached',
    'what time is the deploy window tomorrow?', 'الساعة كام هيبدأ الاجتماع بكرة؟',
    '', '   ', 'x'.repeat(200), '/helpful', '/statusx', 'hi hi hi',
  ];
  for (const text of escalate) {
    assert.equal(classifyTelegramFastPath(text), null, text);
  }
});

test('fast-path replies: bridge voice, no impersonation/tools/secrets', () => {
  const env = { MUSE_ENABLED: '1' };
  for (const intent of TELEGRAM_FAST_PATH_INTENTS) {
    const reply = buildTelegramFastPathReply(intent, { env, now: Date.UTC(2026, 11, 13, 17, 46, 27) });
    assert.ok(reply && reply.length > 10, intent);
    assert.doesNotMatch(reply, /_ENABLED|_TOKEN|_SECRET|api[_ ]?key/i, intent);
    assert.doesNotMatch(reply, /I am (Muse|Instinct|dot)\b|أنا (Muse|Instinct|dot)\b/, intent);
  }
  assert.match(buildTelegramFastPathReply('greeting', { env }), /not Muse, Instinct, or dot/);
  assert.match(buildTelegramFastPathReply('agents', { env }), /\/muse Muse: enabled/);
  assert.match(buildTelegramFastPathReply('agents', { env }), /\/instinct Instinct: disabled/);
  assert.match(buildTelegramFastPathReply('agents', { env }), /\/both Muse\+Instinct consensus: disabled/);
  assert.match(buildTelegramFastPathReply('help', { env }), /19\.5MiB/);
  assert.match(buildTelegramFastPathReply('help', { env }), /100MiB/);
  const time = buildTelegramFastPathReply('time', { env, now: Date.UTC(2026, 11, 13, 17, 46, 27) });
  assert.match(time, /Africa\/Cairo/);
  assert.match(time, /2026-12-13T17:46:27\.000Z/);
  assert.equal(buildTelegramFastPathReply('nope', { env }), null);
});

// ---------- handler integration ----------
const WEBHOOK_SECRET = ['fast-path','fixture','secret'].join('-');
function stub() {
  const dispatched = [];
  const audits = [];
  const state = {
    async recordTelegramUserActivity() {},
    async recordCrossChannelActivity() {},
    async upsertClientProfile() {},
    async getClientProfile() { return { first_use_notified_at: Date.now() }; },
    async recordHopTelemetry(jobId, event, opts) { audits.push({ jobId, event, opts }); },
    async dispatchEvent(key, channel, payload, decision, options) {
      dispatched.push({ key, channel, payload, decision, options });
      return { status: 'queued', deduplicated: false };
    },
  };
  return { state, dispatched, audits };
}
async function send(state, envExtra, message, updateId) {
  const sent = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/sendMessage')) sent.push(JSON.parse(init.body).text);
    return Response.json({ ok: true, result: { file_path: 'x/y.jpg', file_size: 3 } });
  };
  try {
    const env = {
      TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
      TELEGRAM_ALLOWED_CHAT_ID: '12345',
      TELEGRAM_BOT_TOKEN: ['fixture','bot','token'].join('-'),
      CF_WEBHOOK_SHARED_SECRET: ['fixture','shared'].join('-'),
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
const publicMsg = text => ({ message_id: 8, chat: { id: 999 }, from: { id: 777, first_name: 'Pub' }, text });

test('handler: owner Tier-0 handled, no dispatch job, audit emitted per decision', async () => {
  let updateId = 100;
  for (const [text, intent, pattern] of [
    ['hello', 'greeting', /bridge itself/],
    ['/help', 'help', /Bridge commands/],
    ['/agents', 'agents', /Bridge agents:/],
    ['/status', 'status', /Agent gate status/],
    ['الساعة كام؟', 'time', /Africa\/Cairo/],
  ]) {
    const { state, dispatched, audits } = stub();
    const sent = await send(state, {}, ownerMsg(text), updateId++);
    assert.equal(dispatched.length, 0, `${text}: no dispatch job for Tier-0`);
    assert.match(sent.join('\n'), pattern, text);
    const audit = audits.filter(a => a.event === 'telegram_fast_path');
    assert.equal(audit.length, 1, `${text}: exactly one telegram_fast_path audit`);
    assert.equal(audit[0].opts.status, 'handled');
    assert.equal(audit[0].opts.extra.intent, intent);
    assert.equal(audit[0].opts.extra.owner, true);
    assert.doesNotMatch(JSON.stringify(audit[0]), /hello|الساعة/, 'audit carries no message text');
  }
});

test('handler: complex question with greeting/help words escalates to dispatch', async () => {
  const { state, dispatched, audits } = stub();
  await send(state, {}, ownerMsg('hello, help me debug why the status job failed'), 200);
  assert.equal(dispatched.length, 1, 'escalated to normal dispatch');
  assert.equal(audits.filter(a => a.event === 'telegram_fast_path').length, 0);
});

test('handler: non-owner gets no fast-path info leak; audited denied, guest /help+/time local', async () => {
  for (const text of ['/status', 'hello']) {
    const { state, dispatched, audits } = stub();
    const sent = await send(state, { TELEGRAM_ALLOW_PUBLIC_USERS: '1', MUSE_ENABLED: '1' }, publicMsg(text), 300 + text.length);
    assert.doesNotMatch(sent.join('\n'), /Bridge commands|Agent gate status|Tier-0|enabled|disabled/, `${text}: no fast-path leak`);
    const audit = audits.filter(a => a.event === 'telegram_fast_path');
    assert.equal(audit.length, 1, `${text}: denied decision audited`);
    assert.equal(audit[0].opts.status, 'denied_non_owner');
    assert.equal(audit[0].opts.extra.owner, false);
    assert.equal(dispatched.length, 1, `${text}: falls through to normal dispatch unchanged`);
    assert.equal(dispatched[0].decision.untrusted_source, true);
  }
  // C03/C04: guest /help and /time return local guest-safe replies ($0, 0 LLM jobs, no owner leak).
  for (const [text, pattern] of [['/help', /What you can do here/], ['/time', /Current time/]]) {
    const { state, dispatched, audits } = stub();
    const sent = await send(state, { TELEGRAM_ALLOW_PUBLIC_USERS: '1', MUSE_ENABLED: '1' }, publicMsg(text), 350 + text.length);
    assert.equal(dispatched.length, 0, `${text}: no LLM job for guest`);
    assert.match(sent.join('\n'), pattern, text);
    assert.doesNotMatch(sent.join('\n'), /Bridge commands|Agent gate status|Tier-0|enabled|disabled|\/file|\/agents|\/enable|\/muse/, `${text}: no owner leak`);
    const audit = audits.filter(a => a.event === 'telegram_fast_path');
    assert.equal(audit.length, 1, `${text}: denied owner fast-path audited`);
    assert.equal(audit[0].opts.status, 'denied_non_owner');
  }
  // /agents non-owner keeps the existing owner-only refusal, no gate leak.
  const { state, dispatched, audits } = stub();
  const sent = await send(state, { TELEGRAM_ALLOW_PUBLIC_USERS: '1', MUSE_ENABLED: '1' }, publicMsg('/agents'), 399);
  assert.equal(dispatched.length, 0);
  assert.match(sent.join('\n'), /owner-only/);
  assert.doesNotMatch(sent.join('\n'), /enabled|disabled/);
  assert.equal(audits.filter(a => a.event === 'telegram_fast_path' && a.opts.status === 'denied_non_owner').length, 1);
});

test('handler: named-agent gates unchanged by fast-path (exact-1, fallback:false)', async () => {
  const disabled = stub();
  const sentDisabled = await send(disabled.state, {}, ownerMsg('/instinct hello'), 400);
  assert.equal(disabled.dispatched.length, 0);
  assert.match(sentDisabled.join('\n'), /Instinct is not enabled yet/);
  assert.equal(disabled.audits.filter(a => a.event === 'telegram_fast_path').length, 0);

  const enabled = stub();
  await send(enabled.state, { INSTINCT_ENABLED: '1' }, ownerMsg('/instinct hello'), 401);
  assert.equal(enabled.dispatched.length, 1);
  assert.equal(enabled.dispatched[0].decision.target_agent, 'instinct');
  assert.equal(enabled.dispatched[0].decision.fallback, false);
});

test('handler: media caption greeting is not fast-pathed (media rules unchanged)', async () => {
  const { state, dispatched, audits } = stub();
  const message = {
    message_id: 9, chat: { id: 12345 }, from: { id: 99, first_name: 'Owner' },
    caption: 'hello', photo: [{ file_id: 'ph1', file_size: 3 }],
  };
  await send(state, {}, message, 500);
  assert.equal(dispatched.length, 1, 'media message escalates to normal media dispatch');
  assert.equal(audits.filter(a => a.event === 'telegram_fast_path').length, 0);
});

test('handler: Arabic status variants (ما حاله النظام / حالة النظام / النظام شغال) hit Tier-0 /status with zero LLM dispatch', async () => {
  const variants = ['ما حاله النظام', 'ما حالة النظام', 'حاله النظام', 'حالة النظام', 'النظام شغال', 'النظام شغال؟', 'هل النظام شغال؟'];
  for (let i = 0; i < variants.length; i++) {
    const text = variants[i];
    assert.deepEqual(classifyTelegramFastPath(text), { intent: 'status' }, text);
    const { state, dispatched, audits } = stub();
    const sent = await send(state, { MUSE_ENABLED: '1' }, ownerMsg(text), 600 + i);
    assert.equal(dispatched.length, 0, `${text} must not dispatch to LLM`);
    assert.equal(sent.length, 1, `${text} must send deterministic status reply`);
    assert.match(sent[0], /Muse|حالة|bridge/i, text);
    assert.equal(audits.filter(a => a.event === 'telegram_fast_path' && a.opts.status === 'handled' && a.opts.extra?.intent === 'status').length, 1, text);
  }
});
