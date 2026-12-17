import assert from 'node:assert/strict';
import test from 'node:test';

import { handleIngress } from '../src/ingress.mjs';
import {
  NO_SUBSTITUTE_AGENT_TARGETS,
  ROUTER_TARGETS,
  TELEGRAM_ROUTING_TABLE,
  classifyDeterministicRoutingIntent,
  enforceNoSubstitution,
  formatDisabledAgentRefusal,
  isIndependentConsensusVoter,
  validateTelegramRoutingTarget,
} from '../src/telegram-routing.mjs';
import {
  TELEGRAM_DIRECT_MEDIA_MAX_BYTES,
  TELEGRAM_REFERENCE_MAX_BYTES,
  assessTelegramMediaHonesty,
  classifyTelegramMediaTier,
  createTelegramChatContextStore,
  detectTelegramLanguage,
  resolveTelegramMessageLanguage,
} from '../src/telegram-context.mjs';
import {
  applyRtlDirectionMarks,
  formatTelegramErrorReply,
  renderTelegramReply,
  sanitizeTelegramText,
} from '../src/telegram-renderer.mjs';
import { resolveTelegramCommandPlane } from '../src/telegram-command-plane.mjs';
import { buildTelegramFastPathReply, classifyTelegramFastPath } from '../src/telegram-fast-path.mjs';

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
});
