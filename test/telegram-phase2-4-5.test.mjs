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

const { handleIngress } = await import('../src/ingress.mjs');
const { BridgeState } = await import('../src/worker.mjs');
const { VALID_TARGET_AGENTS, buildEnrichedCloudMessages, executeOnCloud } = await import('../src/cloud-executor.mjs');
const { TELEGRAM_CHANNEL_INSTRUCTION, TELEGRAM_TEXT_CHANNEL_INSTRUCTION } = await import('../src/telegram-identity.mjs');
const { ECOSYSTEM_LANES } = await import('../src/ecosystem-lanes.mjs');
const { deliverReplyTarget } = await import('../src/reply-delivery.mjs');
const { stripInternalTelegramTags } = await import('../src/telegram-format.mjs');
const { AUTHOR_TAG_DISPLAYS, stripForeignAuthorTags } = await import('../src/telegram-agents.mjs');
const {
  CONSENSUS_AGENTS,
  evaluateConsensus,
  parseConsensusVote,
} = await import('../src/dual-consensus.mjs');
const {
  NO_SUBSTITUTE_AGENT_TARGETS,
  ROUTER_TARGETS,
  TELEGRAM_ROUTING_TABLE,
  classifyDeterministicRoutingIntent,
  enforceNoSubstitution,
  formatDisabledAgentRefusal,
  getRoutingRule,
  isIndependentConsensusVoter,
  normalizeRoutingIdentity,
  validateTelegramRoutingTarget,
} = await import('../src/telegram-routing.mjs');
const {
  TELEGRAM_DIRECT_MEDIA_MAX_BYTES,
  TELEGRAM_REFERENCE_MAX_BYTES,
  assessTelegramMediaHonesty,
  classifyTelegramMediaTier,
  createTelegramChatContextStore,
  detectTelegramLanguage,
  resolveTelegramMessageLanguage,
} = await import('../src/telegram-context.mjs');
const {
  applyRtlDirectionMarks,
  formatTelegramErrorReply,
  renderTelegramReply,
  sanitizeTelegramText,
} = await import('../src/telegram-renderer.mjs');
const { resolveTelegramCommandPlane } = await import('../src/telegram-command-plane.mjs');
const { buildTelegramFastPathReply, classifyTelegramFastPath } = await import('../src/telegram-fast-path.mjs');

function makeEnv(extra = {}) {
  return {
    BRIDGE_MASTER_TOKEN: 'test-master-token-xyz-1234',
    CF_WEBHOOK_SHARED_SECRET: 'test-cf-webhook-shared-xyz',
    TELEGRAM_BOT_TOKEN: '123456:TEST_BOT_TOKEN',
    TELEGRAM_WEBHOOK_SECRET: 'tg-webhook-secret-xyz',
    TELEGRAM_ALLOWED_USER_IDS: '1001',
    TELEGRAM_ALLOWED_CHAT_ID: '1001',
    TELEGRAM_BOT_USERNAME: 'khaled_bridge_2026_bot',
    ...extra,
  };
}

function makeTelegramUpdate(text, { updateId = 9001, userId = 1001, chatId = 1001, firstName = 'خالد', languageCode = 'ar' } = {}) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1734400000,
      chat: { id: chatId, type: 'private' },
      from: { id: userId, is_bot: false, first_name: firstName, language_code: languageCode },
      text,
    },
  };
}

function makeMockState() {
  const dispatched = [];
  const telegramSends = [];
  const state = {
    async status() {
      return {
        worker_version: 'test-v1',
        daemons_connected: 1,
        queue_depth: 0,
        jobs: { pending: 0, running: 0, succeeded: 3, failed: 0 },
      };
    },
    async dispatchEvent(key, source, payload, decision, opts) {
      dispatched.push({ key, source, payload, decision, opts });
      return { ok: true, id: key };
    },
    async recordTelegramUserActivity() {},
    async createConsensusSession(s) { return { created: true, ...s }; },
    async recordConsensusVote() { return { action: 'wait' }; },
    async recordCrossChannelActivity() {},
    async recordHopTelemetry() {},
    async isTelegramEventSeen() { return false; },
    async markTelegramEventSeen() {},
    async getClientProfile() { return { user_id: '1001', chat_id: '1001', first_use_notified_at: 1, preferred_name: 'Khaled' }; },
  };
  return { state, dispatched, telegramSends };
}

test('Phase 2: explicit routing table covers registry + external lanes with no-substitution contracts', () => {
  for (const target of NO_SUBSTITUTE_AGENT_TARGETS) {
    const rule = TELEGRAM_ROUTING_TABLE[target];
    assert.ok(rule, `missing routing rule for ${target}`);
    assert.equal(rule.allow_substitution, false);
    assert.equal(rule.single_attempt_when_no_fallback, true);
    assert.ok(rule.provider);
    assert.ok(rule.channel);
    assert.ok(rule.fallback_policy);
    assert.equal(typeof rule.completion_proof_required, 'boolean');
  }
  for (const router of ['auto', 'llm-mesh']) {
    const rule = TELEGRAM_ROUTING_TABLE[router];
    assert.ok(rule);
    assert.equal(rule.disclose_actual_provider, true);
    assert.equal(rule.can_vote_independently, false);
    assert.equal(isIndependentConsensusVoter(router), false);
  }
  assert.equal(TELEGRAM_ROUTING_TABLE.copilot.dispatch_target, false);
  assert.equal(TELEGRAM_ROUTING_TABLE.openclaw.dispatch_target, false);
});

test('Phase 2 negative substitution canaries: fallback:false requires provider === target; routers never impersonate named agents', () => {
  // Named agent substitution is always forbidden
  for (const target of NO_SUBSTITUTE_AGENT_TARGETS) {
    for (const fakeProvider of ['gemini', 'auto', 'llm-mesh', 'groq', 'workers-ai']) {
      const res = enforceNoSubstitution({ target, provider: fakeProvider, fallback: false, source: 'telegram' });
      assert.equal(res.ok, false, `${fakeProvider} must not substitute for ${target}`);
      assert.equal(res.reason, 'provider_target_mismatch_substitution_forbidden');
    }
    const selfOk = enforceNoSubstitution({ target, provider: target, fallback: false, source: 'telegram' });
    assert.equal(selfOk.ok, true);
  }

  // fallback:false on any non-router target requires provider === target
  const codexMismatch = enforceNoSubstitution({ target: 'codex', provider: 'gemini', fallback: false });
  assert.equal(codexMismatch.ok, false);
  assert.equal(codexMismatch.reason, 'provider_target_mismatch_substitution_forbidden');

  // auto / llm-mesh must disclose concrete provider and never impersonate muse/instinct/dot/chatgpt
  for (const router of ROUTER_TARGETS.slice(0, 2)) {
    const undisclosed = enforceNoSubstitution({ target: router, provider: router });
    assert.equal(undisclosed.ok, false);
    assert.equal(undisclosed.reason, 'router_must_disclose_actual_provider');

    for (const named of NO_SUBSTITUTE_AGENT_TARGETS) {
      const impersonated = enforceNoSubstitution({ target: router, provider: named });
      assert.equal(impersonated.ok, false);
      assert.equal(impersonated.reason, 'router_cannot_impersonate_named_agent');
    }

    const valid = enforceNoSubstitution({ target: router, provider: 'gemini' });
    assert.equal(valid.ok, true);
    assert.equal(valid.disclosed_provider, 'gemini');
  }

  // Router cannot vote independently in consensus
  const routerVote = validateTelegramRoutingTarget({ target: 'llm-mesh', consensus: true, env: makeEnv() });
  assert.equal(routerVote.ok, false);
  assert.equal(routerVote.reason, 'router_cannot_vote_independently');
});

test('TD-02, TD-05, TD-06, TD-09: disabled agents & consensus refuse with gate + staged order, zero dispatch, zero substitution', () => {
  const refusal = formatDisabledAgentRefusal({ target: 'muse', env: makeEnv(), arabic: false });
  assert.match(refusal, /MUSE_ENABLED=1/);
  assert.match(refusal, /Staged enablement order:/);
  assert.match(refusal, /No task was dispatched/);

  const quadRefusal = formatDisabledAgentRefusal({ mode: 'quad', env: makeEnv(), arabic: false });
  assert.match(quadRefusal, /DUAL_CONSENSUS_ENABLED=1/);
  assert.match(quadRefusal, /CHATGPT_CONSENSUS_ENABLED=1/);
  assert.match(quadRefusal, /No task was dispatched/);

  const enableStatus = resolveTelegramCommandPlane('/enable status', { env: makeEnv(), isOwner: true, arabic: false });
  assert.equal(enableStatus.handled, true);
  assert.match(enableStatus.text, /MUSE_ENABLED=1/);
  assert.match(enableStatus.text, /do NOT enable/i);

  const bareAgent = resolveTelegramCommandPlane('/agent', { env: makeEnv(), isOwner: true, arabic: false });
  assert.equal(bareAgent.handled, true);
  assert.match(bareAgent.text, /Usage: \/agent <name>/);

  const allAgents = resolveTelegramCommandPlane('/agents all', { env: makeEnv(), isOwner: true, arabic: false });
  assert.equal(allAgents.handled, true);
  assert.match(allAgents.text, /copilot/i);
  assert.match(allAgents.text, /openclaw/i);
  assert.match(allAgents.text, /antigravity-local/i);
  assert.match(allAgents.text, /muse-coordinator/i);
});

test('TD-03 & TD-04 & TD-06: deterministic live status and enablement routing in user message language with zero LLM fallback', async () => {
  // Classifier checks
  assert.deepEqual(classifyDeterministicRoutingIntent('What is the current system status?'), { kind: 'status' });
  assert.deepEqual(classifyDeterministicRoutingIntent('Are any agents enabled right now?'), { kind: 'status' });
  assert.deepEqual(classifyDeterministicRoutingIntent('How do I enable muse?'), { kind: 'enable_status' });
  assert.deepEqual(classifyDeterministicRoutingIntent('Does /quad enable agents?'), { kind: 'enable_status' });
  assert.deepEqual(classifyDeterministicRoutingIntent('إيه حالة النظام دلوقتي؟'), { kind: 'status' });
  assert.deepEqual(classifyDeterministicRoutingIntent('ما حاله النظام'), { kind: 'status' });
  assert.deepEqual(classifyDeterministicRoutingIntent('ما حالة النظام؟'), { kind: 'status' });
  assert.deepEqual(classifyDeterministicRoutingIntent('حاله النظام'), { kind: 'status' });
  assert.deepEqual(classifyDeterministicRoutingIntent('حالة النظام'), { kind: 'status' });
  assert.deepEqual(classifyDeterministicRoutingIntent('النظام شغال'), { kind: 'status' });
  assert.deepEqual(classifyDeterministicRoutingIntent('هل النظام شغال؟'), { kind: 'status' });
  // False-positive controls must escalate (return null)
  assert.equal(classifyDeterministicRoutingIntent('Why did job tg-123 fail on status check?'), null);
  assert.equal(classifyDeterministicRoutingIntent('Write a Python script to check system status'), null);

  // End-to-end ingress test: Arabic-named user sends English status question -> English deterministic reply, zero dispatch
  const { state, dispatched, telegramSends } = makeMockState();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('api.telegram.org')) {
      if (String(url).endsWith('/sendMessage')) telegramSends.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 });
    }
    throw new Error(`Unexpected external fetch: ${url}`);
  };
  try {
    const env = makeEnv({
      BRIDGE_STATE: {
        getByName: () => state,
      },
    });
    const body = JSON.stringify(makeTelegramUpdate('What is the current system status?', { firstName: 'خالد', languageCode: 'ar' }));
    const res = await handleIngress(new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET,
      },
      body,
    }), env, { waitUntil: (p) => p });
    // Wait a tick for background promise if any
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(res.status, 200);
    assert.equal(dispatched.length, 0, 'status question must NOT dispatch to LLM');
    assert.ok(telegramSends.length >= 1, 'Telegram reply must be sent');
    const replyText = telegramSends[0].text;
    assert.doesNotMatch(replyText, /[\u0600-\u06FF]/, 'English request must get English reply even if profile name/locale is Arabic');
    assert.doesNotMatch(replyText, /\[Bridge succeeded\]/i);

    // Tier-0 greeting (TD-03) preserved as bridge
    assert.deepEqual(classifyTelegramFastPath('Hello'), { intent: 'greeting' });
    const tier0 = buildTelegramFastPathReply('greeting', { env, arabic: false });
    assert.match(tier0, /bridge itself/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Phase 4: typed expiring per-chat context isolates media from text/status and resets on new topic', () => {
  const store = createTelegramChatContextStore({ mediaTtlMs: 5000 });
  const t0 = 1_000_000;

  store.recordTurn({
    chatId: '1001',
    type: 'photo',
    text: 'Check this invoice',
    media: { type: 'photo', file_id: 'file-abc', file_size: 1024, media_unreadable: false },
    messageId: 10,
    now: t0,
  });

  // Unrelated text question does NOT receive stale media
  const unrelated = store.getContextForDispatch({
    chatId: '1001',
    messageType: 'text',
    text: 'What is the capital of Egypt?',
    now: t0 + 1000,
  });
  assert.equal(unrelated.media.length, 0);
  assert.equal(unrelated.text.length, 1);
  assert.equal(unrelated.text[0].source_message_id, 10);

  // Explicit media back-reference within TTL receives the active media
  const followUp = store.getContextForDispatch({
    chatId: '1001',
    messageType: 'text',
    text: 'What total is shown in the image?',
    now: t0 + 2000,
  });
  assert.equal(followUp.media.length, 1);
  assert.equal(followUp.media[0].file_id, 'file-abc');

  // Expired media never leaks even if referenced
  const expired = store.getContextForDispatch({
    chatId: '1001',
    messageType: 'text',
    text: 'What total is shown in the image?',
    now: t0 + 6000,
  });
  assert.equal(expired.media.length, 0);

  // New topic or status command resets media context immediately
  store.recordTurn({
    chatId: '1001',
    type: 'photo',
    text: 'Another photo',
    media: { type: 'photo', file_id: 'file-def', file_size: 2048 },
    messageId: 11,
    now: t0 + 7000,
  });
  const resetCtx = store.getContextForDispatch({
    chatId: '1001',
    messageType: 'text',
    text: '/status',
    isStatusOrCommand: true,
    now: t0 + 7500,
  });
  assert.equal(resetCtx.mediaReset, true);
  assert.equal(resetCtx.media.length, 0);
});

test('Phase 4: language detection (EN/AR/mixed) and honest media tiers', () => {
  assert.equal(detectTelegramLanguage('What is the status?').language, 'en');
  assert.equal(detectTelegramLanguage('إيه حالة النظام؟').language, 'ar');
  assert.equal(detectTelegramLanguage('عايز اعرف حالة الـ bridge دلوقتي لو سمحت').language, 'ar');
  assert.equal(detectTelegramLanguage('Please check the status of النظام').language, 'en');
  assert.equal(resolveTelegramMessageLanguage('Check status', { language_code: 'ar' }, 'خالد'), 'en');
  assert.equal(resolveTelegramMessageLanguage('', { language_code: 'ar' }, 'خالد'), 'ar');

  assert.equal(classifyTelegramMediaTier(TELEGRAM_DIRECT_MEDIA_MAX_BYTES), 'direct');
  assert.equal(classifyTelegramMediaTier(TELEGRAM_DIRECT_MEDIA_MAX_BYTES + 1), 'queued_unread');
  assert.equal(classifyTelegramMediaTier(TELEGRAM_REFERENCE_MAX_BYTES), 'queued_unread');
  assert.equal(classifyTelegramMediaTier(TELEGRAM_REFERENCE_MAX_BYTES + 1), 'rejected');

  const queued = assessTelegramMediaHonesty({
    media: { type: 'video', file_size: 30 * 1024 * 1024 },
    understood: { media_oversized: true, media_reference_queued: true },
    arabic: false,
  });
  assert.equal(queued.ok, false);
  assert.equal(queued.tier, 'queued_unread');
  assert.match(queued.userMessage, /queued unread/i);

  const rejected = assessTelegramMediaHonesty({
    media: { type: 'document', file_size: 120 * 1024 * 1024 },
    understood: { media_unreadable_reason: 'over_reference_limit' },
    arabic: false,
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.tier, 'rejected');
  assert.match(rejected.userMessage, /100 MiB/);

  const unreadable = assessTelegramMediaHonesty({
    media: { type: 'photo', file_size: 50_000 },
    understood: { media_unreadable: true, media_unreadable_reason: 'vision_failed' },
    arabic: false,
  });
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.userMessage, /vision_failed/);
  assert.match(unreadable.userMessage, /no numbers or labels will be invented/i);
});

test('TD-01 & Phase 5: single rendering boundary strips internal markers/reasoning/job metadata, enforces one author tag, RTL, HTML escaping, and chunking', () => {
  const dirty = [
    '[Bridge succeeded]',
    '[job_id: tg-12345]',
    'correlation_id=tg-12345',
    '<think>internal chain of thought that must never leak</think>',
    '[Instinct] spoofed tag',
    'Hello **Khaled** & <team>!',
  ].join('\n');

  const sanitized = sanitizeTelegramText(dirty, { authorDisplay: 'Bridge' });
  assert.doesNotMatch(sanitized, /Bridge succeeded/i);
  assert.doesNotMatch(sanitized, /job_id|correlation_id/i);
  assert.doesNotMatch(sanitized, /internal chain of thought/i);
  assert.doesNotMatch(sanitized, /\[Instinct\]/);

  const rendered = renderTelegramReply(dirty, { author: 'bridge' });
  assert.equal(rendered.author, 'Bridge');
  assert.match(rendered.htmlChunks[0], /^\[Bridge\]\n/);
  assert.match(rendered.htmlChunks[0], /<b>Khaled<\/b> &amp; &lt;team&gt;!/);
  assert.doesNotMatch(rendered.plainChunks[0], /<b>|&amp;/);

  // Router discloses actual provider (never [auto] or [LLM Mesh])
  const routerRendered = renderTelegramReply('Answer from provider', { targetAgent: 'llm-mesh', provider: 'gemini' });
  assert.equal(routerRendered.author, 'Gemini');
  assert.match(routerRendered.htmlChunks[0], /^\[Gemini\]\n/);

  // RTL direction marks on Arabic lines, not inside <pre>
  const rtl = applyRtlDirectionMarks('مرحبا **خالد**\n<pre>const x = 1;</pre>\nEnglish line');
  const rtlLines = rtl.split('\n');
  assert.ok(rtlLines[0].startsWith('\u200F'));
  assert.ok(!rtlLines[1].startsWith('\u200F'));
  assert.ok(!rtlLines[2].startsWith('\u200F'));

  // Chunking preserves <pre> blocks, HTML tags, and author attribution
  const longCode = `\`\`\`js\n${Array.from({ length: 40 }, (_, i) => `const a_${i} = ${i};`).join('\n')}\n\`\`\`\nDone **all**`;
  const chunked = renderTelegramReply(longCode, { author: 'muse', maxChars: 260, maxChunks: 6 });
  assert.ok(chunked.htmlChunks.length >= 2);
  for (const ch of chunked.htmlChunks) {
    assert.ok(ch.length <= 260);
    assert.match(ch, /^\[Muse\]\n/);
    const preOpens = (ch.match(/<pre>/g) || []).length;
    const preCloses = (ch.match(/<\/pre>/g) || []).length;
    assert.equal(preOpens, preCloses, 'every chunk must balance <pre> tags');
  }

  // Error replies are short, honest, actionable, without stack traces
  const err = formatTelegramErrorReply({
    blocker: 'Muse is disabled (MUSE_ENABLED=off) at file.mjs:10:5',
    nextStep: 'Operator must set MUSE_ENABLED=1.',
    author: 'bridge',
  });
  assert.match(err, /^\[Bridge\]\n/);
  assert.doesNotMatch(err, /file\.mjs:10:5/);
  assert.match(err, /Next step: Operator must set MUSE_ENABLED=1\./);

  // Inline [Bridge succeeded] is stripped anywhere (beginning, middle, end)
  assert.equal(stripInternalTelegramTags('[Bridge succeeded] Beginning'), 'Beginning');
  assert.equal(stripInternalTelegramTags('Hello [Bridge succeeded] world'), 'Hello world');
  assert.equal(stripInternalTelegramTags('Answer complete [Bridge succeeded]'), 'Answer complete');
  const inlineRendered = renderTelegramReply('Line one [Bridge succeeded] continues\nDone [Bridge failed]', { author: 'bridge' });
  assert.doesNotMatch(inlineRendered.plainChunks.join('\n'), /Bridge\s+(?:succeeded|failed)/i);
  assert.match(inlineRendered.plainChunks[0], /Line one continues\nDone/);
});

test('P1 live wiring 1: handleIngress wires chat context isolation + assessTelegramMediaHonesty for >19.5MiB, >100MiB, and unreadable media', async () => {
  const { state, dispatched } = makeMockState();
  const store = createTelegramChatContextStore();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('api.telegram.org')) {
      return Response.json({ ok: true, result: { message_id: 77 } });
    }
    throw new Error(`Unexpected external fetch: ${url}`);
  };
  try {
    const env = makeEnv({
      BRIDGE_STATE: { getByName: () => state },
      __telegramChatContextStore: store,
    });
    const postUpdate = (update) => handleIngress(new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET },
      body: JSON.stringify(update),
    }), env, { waitUntil() {} });

    // 1. >19.5 MiB document -> queued_unread honesty notice
    const bigDocUpdate = {
      update_id: 9501,
      message: {
        message_id: 9501,
        chat: { id: 1001, type: 'private' },
        from: { id: 1001, first_name: 'Khaled', language_code: 'en' },
        document: { file_id: 'doc-25mb', file_name: 'report.pdf', mime_type: 'application/pdf', file_size: 25 * 1024 * 1024 },
        caption: 'Summarize this report',
      },
    };
    assert.equal((await postUpdate(bigDocUpdate)).status, 200);
    assert.match(dispatched[0].payload.task, /queued_unread/);

    // 2. Unrelated text message does NOT receive stale media context
    assert.equal((await postUpdate(makeTelegramUpdate('What is the capital of Egypt?', { updateId: 9502, languageCode: 'en' }))).status, 200);
    assert.equal(dispatched[1].payload.chat_context_media, undefined);
    assert.doesNotMatch(dispatched[1].payload.task, /Recent chat media referenced/);

    // 3. /status resets prior media context so even a media-referencing follow-up cannot read wiped media
    assert.equal((await postUpdate(makeTelegramUpdate('/status', { updateId: 9503, languageCode: 'en' }))).status, 200);
    assert.equal((await postUpdate(makeTelegramUpdate('What total is shown in the image?', { updateId: 9504, languageCode: 'en' }))).status, 200);
    assert.equal(dispatched[2].payload.chat_context_media, undefined);

    // 4. >100 MiB document -> over_reference_limit honesty notice
    const over100Update = {
      update_id: 9505,
      message: {
        message_id: 9505,
        chat: { id: 1001, type: 'private' },
        from: { id: 1001, first_name: 'Khaled', language_code: 'en' },
        document: { file_id: 'doc-120mb', file_name: 'huge.zip', mime_type: 'application/zip', file_size: 120 * 1024 * 1024 },
        caption: 'Check huge zip',
      },
    };
    assert.equal((await postUpdate(over100Update)).status, 200);
    assert.match(dispatched[3].payload.task, /\[media_unreadable: over_reference_limit\][\s\S]*100MiB/);

    // 5. Explicit media back-reference within TTL carries active media context
    assert.equal((await postUpdate(makeTelegramUpdate('What was inside the document?', { updateId: 9506, languageCode: 'en' }))).status, 200);
    assert.equal(dispatched[4].payload.chat_context_media?.length, 1);
    assert.equal(dispatched[4].payload.chat_context_media[0].file_id, 'doc-120mb');
    assert.match(dispatched[4].payload.task, /Recent chat media referenced/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('P1 live wiring 2: routing validation and enforceNoSubstitution fail closed across /jobs/complete, executeOnCloud, and deliverReplyTarget', async () => {
  // 1. /jobs/complete rejects provider/target mismatch on fallback:false or named-agent Telegram job
  const env = makeEnv({
    BRIDGE_STATE: {
      getByName: () => ({
        jobStatus: async () => ({
          idempotency_key: 'tg-sub-1',
          target_agent: 'codex',
          fallback: false,
          source: 'telegram',
          reply_target: 'telegram:1001:1',
        }),
        completeJob: async () => {
          throw new Error('completeJob must not be called when substitution is rejected');
        },
      }),
    },
  });
  const completeRes = await handleIngress(new Request('https://bridge.example/jobs/complete', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.CF_WEBHOOK_SHARED_SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify({ idempotency_key: 'tg-sub-1', ok: true, provider: 'gemini', output: 'impersonated' }),
  }), env, null);
  assert.equal(completeRes.status, 409);
  const completeBody = await completeRes.json();
  assert.equal(completeBody.substitution_forbidden, true);
  assert.equal(completeBody.reason, 'provider_target_mismatch_substitution_forbidden');

  // 2. executeOnCloud fails closed when Telegram routing target is disabled or non-dispatchable
  await assert.rejects(
    executeOnCloud({ env: makeEnv(), job: { idempotency_key: 'tg-ext', source: 'telegram', reply_target: 'telegram:1001', target_agent: 'copilot', task: 'hi' } }),
    /routing_rejected: external_lane_not_dispatchable/,
  );
  await assert.rejects(
    executeOnCloud({ env: makeEnv(), job: { idempotency_key: 'tg-muse-off', source: 'telegram', reply_target: 'telegram:1001', target_agent: 'muse', fallback: false, task: 'hi' } }),
    /routing_rejected: agent_gate_disabled/,
  );

  // 3. deliverReplyTarget refuses to send Telegram message when fallback:false provider mismatches target
  let telegramCalled = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { telegramCalled = true; return Response.json({ ok: true }); };
  try {
    const delivered = await deliverReplyTarget({
      env: makeEnv(),
      replyTarget: 'telegram:1001:1',
      idempotencyKey: 'tg-sub-2',
      taskSummary: 'run local check',
      resultSummary: 'ok',
      ok: true,
      provider: 'gemini',
      trustedAuthorAgent: 'codex',
      fallback: false,
      source: 'telegram',
    });
    assert.equal(delivered.delivered, false);
    assert.equal(delivered.substitution_forbidden, true);
    assert.equal(delivered.error, 'provider_target_mismatch_substitution_forbidden');
    assert.equal(telegramCalled, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

function createConsensusWorkerRig(envExtra = {}) {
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
  const env = makeEnv({ CLOUD_CALLBACK_SECRET: 'fixture-cb-secret', ...envExtra });
  const state = new BridgeState(ctx, env);
  env.BRIDGE_STATE = { getByName: () => state };
  return { db, ctx, env, state };
}

test('Instinct review 1: full parity between 42 VALID_TARGET_AGENTS + external lanes and TELEGRAM_ROUTING_TABLE', () => {
  assert.equal(VALID_TARGET_AGENTS.length, 42);
  const externalLanes = ECOSYSTEM_LANES.filter(l => l.dispatch_target === false).map(l => l.entity);
  assert.ok(externalLanes.length >= 6);

  for (const target of VALID_TARGET_AGENTS) {
    const rule = TELEGRAM_ROUTING_TABLE[target];
    assert.ok(rule, `TELEGRAM_ROUTING_TABLE missing VALID_TARGET_AGENT ${target}`);
    assert.equal(getRoutingRule(target).target, normalizeRoutingIdentity(target));
    assert.equal(rule.allow_substitution, ROUTER_TARGETS.includes(target), `${target} allow_substitution`);
    assert.equal(rule.can_vote_independently, CONSENSUS_AGENTS.includes(target), `${target} can_vote_independently`);
    assert.equal(rule.dispatch_target, target !== 'chatgpt', `${target} dispatch_target`);
  }

  for (const lane of externalLanes) {
    const rule = TELEGRAM_ROUTING_TABLE[lane];
    assert.ok(rule, `TELEGRAM_ROUTING_TABLE missing external lane ${lane}`);
    assert.equal(rule.dispatch_target, false);
    assert.equal(rule.allow_substitution, false);
    assert.equal(rule.can_vote_independently, false);
  }

  const virtualTargets = ['chatgpt-cloud'];
  for (const vt of virtualTargets) {
    assert.ok(TELEGRAM_ROUTING_TABLE[vt], `TELEGRAM_ROUTING_TABLE missing virtual target ${vt}`);
    assert.equal(TELEGRAM_ROUTING_TABLE[vt].dispatch_target, true);
    assert.equal(TELEGRAM_ROUTING_TABLE[vt].allow_substitution, true);
    assert.equal(TELEGRAM_ROUTING_TABLE[vt].can_vote_independently, false);
  }

  const expectedKeys = [...new Set([...VALID_TARGET_AGENTS, ...externalLanes, ...virtualTargets])].sort();
  assert.deepEqual(Object.keys(TELEGRAM_ROUTING_TABLE).sort(), expectedKeys);
});

test('Instinct review 2: exhaustive approved author tags preserved while internal/foreign/spoofed tags are stripped', () => {
  // Named external + consensus + bridge + every router provider label
  const approvedCases = [
    [{ author: 'muse' }, 'Muse'],
    [{ author: 'instinct' }, 'Instinct'],
    [{ author: 'dot' }, 'dot'],
    [{ author: 'chatgpt' }, 'ChatGPT'],
    [{ author: 'bridge' }, 'Bridge'],
    [{ targetAgent: 'llm-mesh', provider: 'gemini' }, 'Gemini'],
    [{ targetAgent: 'auto', provider: 'gemini-api' }, 'Gemini'],
    [{ targetAgent: 'auto', provider: 'groq' }, 'Groq'],
    [{ targetAgent: 'auto', provider: 'openrouter' }, 'OpenRouter'],
    [{ targetAgent: 'auto', provider: 'workers-ai' }, 'Workers-AI'],
    [{ targetAgent: 'auto', provider: 'cloudflare' }, 'Workers-AI'],
    [{ targetAgent: 'auto', provider: 'cohere' }, 'Cohere'],
    [{ targetAgent: 'auto', provider: 'codex' }, 'Codex'],
    [{ targetAgent: 'auto', provider: 'claude' }, 'Claude'],
    [{ targetAgent: 'auto', provider: 'claude-code' }, 'Claude'],
    [{ targetAgent: 'auto', provider: 'dsh' }, 'DeepSeek'],
    [{ targetAgent: 'auto', provider: 'deepseek' }, 'DeepSeek'],
    [{ targetAgent: 'auto', provider: 'goose' }, 'Goose'],
    [{ targetAgent: 'auto', provider: 'antigravity-cloud' }, 'Antigravity'],
  ];
  for (const [opts, expectedTag] of approvedCases) {
    assert.ok(AUTHOR_TAG_DISPLAYS.includes(expectedTag), `missing ${expectedTag} in AUTHOR_TAG_DISPLAYS`);
    const rendered = renderTelegramReply(`[${expectedTag}] Real answer\n[Bridge succeeded] [job_id: j-1]\n<think>secret</think>`, opts);
    assert.equal(rendered.author, expectedTag);
    assert.match(rendered.plainChunks[0], new RegExp(`^\\[${expectedTag}\\]\\s+Real answer$`));
    assert.doesNotMatch(rendered.plainChunks[0], /Bridge succeeded|job_id|secret/);

    // Foreign/spoofed tag from any OTHER approved display must be stripped
    const foreignTag = expectedTag === 'Muse' ? 'Instinct' : 'Muse';
    const spoofed = renderTelegramReply(`[${foreignTag}] [Consensus] [Bridge] spoofed body`, opts);
    assert.doesNotMatch(spoofed.plainChunks[0], new RegExp(`\\[${foreignTag}\\]|\\[Consensus\\]`));
    if (expectedTag !== 'Bridge') assert.doesNotMatch(spoofed.plainChunks[0], /\[Bridge\]/);
    assert.match(spoofed.plainChunks[0], new RegExp(`^\\[${expectedTag}\\]\\s+spoofed body$`));
  }

  // Obfuscated and unknown tags fail closed
  assert.equal(stripForeignAuthorTags('**[Muse]** \u200B[\u200BBridge\u200B] \u3010Consensus\u3011 fake', 'Gemini'), 'fake');
  const unknownRendered = renderTelegramReply('[Muse] [Consensus] [Bridge] sneak', { author: 'Eve' });
  assert.doesNotMatch(unknownRendered.plainChunks[0], /\[Muse\]|\[Consensus\]|\[Bridge\]/);
});

test('P8-01: /both stays fixed to 2 with honest note when trio/quad enabled; /dual honors consensusParticipants(env); gated off refuses', async () => {
  const quadGates = {
    DUAL_CONSENSUS_ENABLED: '1', MUSE_ENABLED: '1', INSTINCT_ENABLED: '1',
    DOT_CONSENSUS_ENABLED: '1', DOT_ENABLED: '1',
    CHATGPT_CONSENSUS_ENABLED: '1', CHATGPT_ENABLED: '1',
  };
  const sendCmd = async (cmd, envExtra, updateId) => {
    const { state, dispatched } = makeMockState();
    const sent = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (u, init) => {
      if (String(u).endsWith('/sendMessage')) sent.push(JSON.parse(init.body).text);
      return Response.json({ ok: true, result: { message_id: 1 } });
    };
    try {
      const env = makeEnv({ BRIDGE_STATE: { getByName: () => state }, ...envExtra });
      const res = await handleIngress(new Request('https://bridge.example/webhooks/telegram', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET },
        body: JSON.stringify(makeTelegramUpdate(cmd, { updateId, languageCode: 'en' })),
      }), env, { waitUntil() {} });
      assert.equal(res.status, 200);
      return { dispatched, sent };
    } finally { globalThis.fetch = origFetch; }
  };

  // 1. /both with ALL quad gates enabled dispatches ONLY ['muse', 'instinct'] AND emits honest fixed-roster note
  const bothRes = await sendCmd('/both What is 2+2?', quadGates, 9601);
  assert.equal(bothRes.dispatched.length, 2, '/both must dispatch exactly 2 participants');
  assert.deepEqual(bothRes.dispatched.map(d => d.decision.target_agent).sort(), ['instinct', 'muse']);
  assert.deepEqual(bothRes.dispatched[0].payload.consensus.participants, ['muse', 'instinct']);
  assert.match(bothRes.sent[0], /\(2: muse\+instinct\)/);
  assert.match(bothRes.sent[0], /Note: \/both fixes participants to \[muse, instinct\]/);

  // 2. /dual with ALL quad gates enabled honors consensusParticipants(env) -> 4 participants with explicit count
  const dualQuadRes = await sendCmd('/dual What is 2+2?', quadGates, 9603);
  assert.equal(dualQuadRes.dispatched.length, 4, '/dual must honor consensusParticipants(env) quad override');
  assert.deepEqual(dualQuadRes.dispatched.map(d => d.decision.target_agent).sort(), ['chatgpt', 'dot', 'instinct', 'muse']);
  assert.deepEqual(dualQuadRes.dispatched[0].payload.consensus.participants, ['muse', 'instinct', 'dot', 'chatgpt']);
  assert.match(dualQuadRes.sent[0], /\(4: muse\+instinct\+dot\+chatgpt\)/);

  // 3. /dual with dual-only gates dispatches 2 participants with explicit count
  const dualOnlyRes = await sendCmd('/dual What is 2+2?', { DUAL_CONSENSUS_ENABLED: '1', MUSE_ENABLED: '1', INSTINCT_ENABLED: '1' }, 9604);
  assert.equal(dualOnlyRes.dispatched.length, 2);
  assert.match(dualOnlyRes.sent[0], /\(2: muse\+instinct\)/);

  // 4. /trio with quad gates enabled stays 3 and emits honest fixed-roster note
  const trioRes = await sendCmd('/trio What is 2+2?', quadGates, 9605);
  assert.equal(trioRes.dispatched.length, 3);
  assert.deepEqual(trioRes.dispatched[0].payload.consensus.participants, ['muse', 'instinct', 'dot']);
  assert.match(trioRes.sent[0], /Note: \/trio fixes participants to \[muse, instinct, dot\]/);

  // 5. When DUAL_CONSENSUS_ENABLED !== '1', /both refuses naming DUAL_CONSENSUS_ENABLED even if MUSE_ENABLED=1 & INSTINCT_ENABLED=1
  const refused = await sendCmd('/both test refusal', { MUSE_ENABLED: '1', INSTINCT_ENABLED: '1', DUAL_CONSENSUS_ENABLED: '0' }, 9602);
  assert.equal(refused.dispatched.length, 0);
  assert.match(refused.sent[0], /DUAL_CONSENSUS_ENABLED=1/);
  assert.match(refused.sent[0], /No task was dispatched/);
});

test('P8-02: expired consensus handoff and schema-rejected callback record fail-closed vote immediately', async () => {
  const rig = createConsensusWorkerRig({ DUAL_CONSENSUS_ENABLED: '1', MUSE_ENABLED: '1', INSTINCT_ENABLED: '1' });
  rig.state.setControlMode('RUNNING');
  const sent = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/sendMessage')) sent.push(JSON.parse(init.body).text);
    return Response.json({ ok: true, result: { message_id: 10 } });
  };
  try {
    // Part A: handoff expiry records ok:false and alarm delivers single_agent without waiting 30 minutes
    await handleIngress(new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': rig.env.TELEGRAM_WEBHOOK_SECRET },
      body: JSON.stringify(makeTelegramUpdate('/dual Expire one leg?', { updateId: 9701, userId: 1001, chatId: 1001, languageCode: 'en' })),
    }), rig.env, { waitUntil() {} });

    await handleIngress(new Request('https://bridge.example/jobs/cloud-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-cb-secret' },
      body: JSON.stringify({
        idempotency_key: 'tg-9701:dual:muse:r1',
        ok: true,
        provider: 'muse',
        output: JSON.stringify({ answer: 'Muse survived handoff.', confidence: 0.9, claims: [], uncertainties: [] }),
      }),
    }), rig.env, null);

    // Expire Instinct's handoff immediately (do NOT age consensus_sessions 30m!)
    rig.db.prepare("UPDATE jobs SET handoff_expires_at=? WHERE idempotency_key='tg-9701:dual:instinct:r1'").run(Date.now() - 1000);
    await rig.state.alarm();
    const s1 = rig.db.prepare("SELECT status, final_outcome, final_delivered_at FROM consensus_sessions WHERE session_id='tg-9701'").get();
    assert.equal(s1.status, 'done');
    assert.equal(s1.final_outcome, 'single_agent');
    assert.ok(s1.final_delivered_at > 0);
    assert.ok(sent.some(t => t.startsWith('[Muse] Muse survived handoff.')));

    // Part B: sql_trigger_rejected / schema_validation_failed dead-letter records ok:false and decides immediately
    await handleIngress(new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': rig.env.TELEGRAM_WEBHOOK_SECRET },
      body: JSON.stringify(makeTelegramUpdate('/dual Reject bad callback?', { updateId: 9702, userId: 1001, chatId: 1001, languageCode: 'en' })),
    }), rig.env, { waitUntil() {} });

    await handleIngress(new Request('https://bridge.example/jobs/cloud-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-cb-secret' },
      body: JSON.stringify({
        idempotency_key: 'tg-9702:dual:muse:r1',
        ok: true,
        provider: 'muse',
        output: JSON.stringify({ answer: 'Muse valid answer.', confidence: 0.9, claims: [], uncertainties: [] }),
      }),
    }), rig.env, null);

    const expectedSchema = JSON.stringify({ expected_output_schema: { type: 'object', required: ['answer', 'confidence'] } });
    rig.db.prepare("UPDATE jobs SET decision_json=? WHERE idempotency_key='tg-9702:dual:instinct:r1'").run(expectedSchema);
    const badCb = await handleIngress(new Request('https://bridge.example/jobs/cloud-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-cb-secret' },
      body: JSON.stringify({
        idempotency_key: 'tg-9702:dual:instinct:r1',
        ok: true,
        provider: 'instinct',
        output: JSON.stringify({ only: 'wrong_schema' }),
      }),
    }), rig.env, null);
    assert.equal(badCb.status, 409);
    const badJson = await badCb.json();
    assert.equal(badJson.consensus.action, 'final');
    assert.equal(badJson.consensus.outcome, 'single_agent');
    assert.ok(sent.some(t => t.startsWith('[Muse] Muse valid answer.')));
  } finally { globalThis.fetch = origFetch; }
});

test('P8-03: consensus attribution tags preserved for consensus lanes and stripped for non-consensus spoofing', async () => {
  for (const [tag, provider] of [
    ['[Muse]', 'muse+instinct'],
    ['[Instinct]', 'muse+instinct'],
    ['[dot]', 'muse+instinct+dot'],
    ['[ChatGPT]', 'muse+instinct+dot+chatgpt'],
    ['[Consensus]', 'muse+instinct'],
  ]) {
    const rendered = renderTelegramReply(`${tag} Verified answer`, { provider });
    assert.match(rendered.plainChunks[0], new RegExp(`^\\${tag.slice(0, -1)}\\]`), `${tag} must survive for ${provider}`);
  }

  // Spoofed foreign tag inside consensus lane (e.g. [dot] in dual-only lane, or [Codex]) is stripped
  const dualStripped = renderTelegramReply('[Codex] [dot] [Muse] Clean', { provider: 'muse+instinct' });
  assert.doesNotMatch(dualStripped.plainChunks[0], /\[Codex\]|\[dot\]/);
  assert.match(dualStripped.plainChunks[0], /^\[Muse\]/);

  // Non-consensus router job cannot spoof consensus lane provider
  const routerSpoof = enforceNoSubstitution({ target: 'auto', provider: 'muse+instinct', source: 'telegram' });
  assert.equal(routerSpoof.ok, false);
  assert.equal(routerSpoof.reason, 'router_cannot_impersonate_named_agent');

  // deliverReplyTarget preserves [Muse] when provider is muse+instinct (even with trustedAuthorAgent=null)
  const sent = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (_u, init) => { sent.push(JSON.parse(init.body).text); return Response.json({ ok: true, result: { message_id: 11 } }); };
  try {
    const res = await deliverReplyTarget({
      env: makeEnv(), replyTarget: 'telegram:1001:5', idempotencyKey: 'tg-c1',
      taskSummary: 'consensus', resultSummary: '[Muse] Agreed answer here', ok: true, provider: 'muse+instinct',
    });
    assert.equal(res.delivered, true);
    assert.match(sent[0], /^\[Muse\] Agreed answer here/);
  } finally { globalThis.fetch = origFetch; }
});

test('P8-04: omitted numeric confidence fails <0.4 gate and Round-2 escalation propagates chat_id, user_id, and media', async () => {
  // 1. Omitted numeric confidence on structured votes must NOT bypass <0.4 gate
  const aNoConf = parseConsensusVote(JSON.stringify({ answer: 'Water boils at 100 degrees Celsius at sea level.', claims: [] }));
  const bNoConf = parseConsensusVote(JSON.stringify({ answer: 'At sea level water boils at 100 degrees Celsius.', claims: [] }));
  assert.equal(aNoConf.confidence, null);
  const evalNoConf = evaluateConsensus(aNoConf, bNoConf);
  assert.equal(evalNoConf.agreed, false);
  assert.equal(evalNoConf.reason, 'low_confidence');

  const bNullConf = parseConsensusVote(JSON.stringify({ answer: 'At sea level water boils at 100 degrees Celsius.', confidence: null }));
  assert.equal(bNullConf.confidence, null);
  assert.equal(evaluateConsensus({ ...aNoConf, confidence: 0.9 }, bNullConf).reason, 'low_confidence');

  // 2. Round-2 escalation dispatchEvent propagates chat_id, user_id, message_id, and media from Round 1
  const rig = createConsensusWorkerRig({ DUAL_CONSENSUS_ENABLED: '1', MUSE_ENABLED: '1', INSTINCT_ENABLED: '1' });
  rig.state.setControlMode('RUNNING');
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('api.telegram.org')) return Response.json({ ok: true, result: { file_path: 'photos/1.jpg', file_size: 1200, message_id: 21 } });
    return Response.json({ ok: true });
  };
  try {
    await handleIngress(new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': rig.env.TELEGRAM_WEBHOOK_SECRET },
      body: JSON.stringify({
        update_id: 9801,
        message: {
          message_id: 9801,
          chat: { id: 1001, type: 'private' },
          from: { id: 1001, first_name: 'Khaled', language_code: 'en' },
          document: { file_id: 'doc-r2', file_name: 'spec.pdf', mime_type: 'application/pdf', file_size: 25 * 1024 * 1024 },
          caption: '/dual Compare options A vs B',
        },
      }),
    }), rig.env, { waitUntil() {} });

    await handleIngress(new Request('https://bridge.example/jobs/cloud-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-cb-secret' },
      body: JSON.stringify({
        idempotency_key: 'tg-9801:dual:muse:r1',
        ok: true,
        provider: 'muse',
        output: JSON.stringify({ answer: 'Choose option Alpha cleanly.', confidence: 0.9, claims: [], uncertainties: [] }),
      }),
    }), rig.env, null);

    await handleIngress(new Request('https://bridge.example/jobs/cloud-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-cb-secret' },
      body: JSON.stringify({
        idempotency_key: 'tg-9801:dual:instinct:r1',
        ok: true,
        provider: 'instinct',
        output: JSON.stringify({ answer: 'Choose option Beta instead.', confidence: 0.9, claims: [], uncertainties: [] }),
      }),
    }), rig.env, null);

    const r2Muse = rig.db.prepare("SELECT payload_json FROM jobs WHERE idempotency_key='tg-9801:dual:muse:r2'").get();
    assert.ok(r2Muse, 'round-2 job must be dispatched');
    const p2 = JSON.parse(r2Muse.payload_json);
    assert.equal(p2.chat_id, '1001');
    assert.equal(p2.user_id, '1001');
    assert.equal(p2.message_id, 9801);
    assert.equal(p2.media?.type, 'document');
  } finally { globalThis.fetch = origFetch; }
});

test('PR195-P2: sweepExpiredExternalHandoffs uses parameterized SQL and guarded displayName fallback', () => {
  const rig = createConsensusWorkerRig();
  const now = Date.now();
  rig.db.prepare(
    `INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, target_agent, execution_plane, handoff_expires_at, updated_at)
     VALUES (?, '{}', '{}', 'queued', ?, ?, ?, ?)`,
  ).run('tg-exp-dot', 'dot', 'dot-connector', now - 1000, now - 5000);
  rig.db.prepare(
    `INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, target_agent, execution_plane, handoff_expires_at, updated_at)
     VALUES (?, '{}', '{}', 'queued', ?, ?, NULL, ?)`,
  ).run('tg-leg-chatgpt', 'chatgpt', 'chatgpt-connector', now - 5000);

  const count = rig.state.sweepExpiredExternalHandoffs(now);
  assert.equal(count, 2);
  const dotRow = rig.db.prepare("SELECT status, last_error FROM jobs WHERE idempotency_key='tg-exp-dot'").get();
  assert.equal(dotRow.status, 'blocked');
  assert.match(dotRow.last_error, /^dot external handoff expired/);
  const gptRow = rig.db.prepare("SELECT status, last_error FROM jobs WHERE idempotency_key='tg-leg-chatgpt'").get();
  assert.equal(gptRow.status, 'blocked');
  assert.match(gptRow.last_error, /^ChatGPT target has no configured executor/);

  const sweepSrc = readFileSync(new URL('../src/consensus-sweep.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(sweepSrc, /TELEGRAM_AGENTS\[agent\]\.displayName/);
  assert.doesNotMatch(sweepSrc, /\$\{handoffSql\}/);
});

test('Telegram ordinary chat prompt guardrails: forbid /enable status claims and media offers when no media is attached', async () => {
  const messages = await buildEnrichedCloudMessages({
    task: 'كيف حالك',
    source: 'telegram',
    reply_target: 'telegram:12345:1',
    media: { type: 'text' },
  }, { env: {} });
  const sys = messages.find(m => m.role === 'system')?.content ?? '';
  assert.match(sys, /Never claim you can enable, disable, or toggle agents or \/enable status/i);
  assert.match(sys, /\/muse, \/instinct, \/dot, or \/quad enablement/i);
  assert.match(sys, /No media is attached to this message: do NOT ask for, offer to analyze, or reference photos, videos, or files/i);
  assert.doesNotMatch(sys, /19\.5MiB/);

  assert.match(TELEGRAM_TEXT_CHANNEL_INSTRUCTION, /Never claim you can enable, disable, or toggle agents or \/enable status/i);
  assert.match(TELEGRAM_TEXT_CHANNEL_INSTRUCTION, /No media is attached to this message/i);
  assert.doesNotMatch(TELEGRAM_TEXT_CHANNEL_INSTRUCTION, /19\.5MB/);
  assert.match(TELEGRAM_CHANNEL_INSTRUCTION, /Never claim you can enable, disable, or toggle agents or \/enable status/i);

  const mediaMessages = await buildEnrichedCloudMessages({
    task: 'حلل الصورة',
    source: 'telegram',
    reply_target: 'telegram:12345:2',
    media: { type: 'photo' },
  }, { env: {} });
  const mediaSys = mediaMessages.find(m => m.role === 'system')?.content ?? '';
  assert.match(mediaSys, /19\.5MiB/);
  assert.match(mediaSys, /Never claim you can enable, disable, or toggle agents or \/enable status/i);
});
