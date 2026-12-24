// Phase 2: Explicit Telegram routing table & no-substitution contract.
// Pure module: zero I/O, zero LLM calls, zero secret values.
// Enforces:
// - explicit routing contract per registry target & external lane
// - fallback:false => single attempt, provider === target required
// - auto and llm-mesh disclose actual provider, never vote independently,
//   and never answer for muse, instinct, dot, or chatgpt
// - disabled-agent refusals name exact gate + staged order, dispatch nothing
// - deterministic live system-status & enablement query classification

import agentsRegistry from '../registry/agents.json' with { type: 'json' };
import { CONSENSUS_AGENTS, CONSENSUS_MODES, DUAL_CONSENSUS_GATE_ENV, consensusDisplayName, consensusLaneParticipants, isConsensusModeEnabled } from './dual-consensus.mjs';
import { ECOSYSTEM_LANES } from './ecosystem-lanes.mjs';
import { STAGED_ENABLEMENT_ORDER, TELEGRAM_AGENTS, commandSuffixAllowed, isTelegramAgentEnabled } from './telegram-agents.mjs';

function normalizeRoutingText(text) {
  return String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/\u0640/g, '')
    .replace(/[إأآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[!?.؟،,;:~]+$/u, '')
    .trim();
}

export const NO_SUBSTITUTE_AGENT_TARGETS = Object.freeze(['muse', 'instinct', 'dot', 'chatgpt']);
export const ROUTER_TARGETS = Object.freeze(['auto', 'llm-mesh', 'multimodal', 'chat', 'research', 'ask', 'router', 'chatgpt-cloud']);

const LOCAL_RUNTIME_TARGETS = new Set(['codex', 'claude', 'claude-code', 'dsh', 'goose', 'opencode', 'openbot', 'freefall']);
const CLOUD_RUNNER_TARGETS = new Set(['github-runner', 'antigravity-runner', 'chemeng-cloud']);

const PROVIDER_CANONICAL_ALIASES = Object.freeze({
  'gemini-api': 'gemini',
  antigravity: 'antigravity-cloud',
});

export function normalizeRoutingIdentity(name) {
  const cleaned = typeof name === 'string' ? name.trim().toLowerCase() : '';
  return PROVIDER_CANONICAL_ALIASES[cleaned] ?? cleaned;
}

function buildRoutingTable() {
  const table = {};
  const stageByTarget = new Map();
  for (const step of STAGED_ENABLEMENT_ORDER) {
    if (!step.target.includes('+')) stageByTarget.set(step.target, step.stage);
  }
  for (const entry of agentsRegistry.agents) {
    const name = entry.name;
    const isHandoff = NO_SUBSTITUTE_AGENT_TARGETS.includes(name);
    const isRouter = ROUTER_TARGETS.includes(name);
    const kind = isHandoff
      ? 'external_handoff'
      : isRouter
        ? 'router'
        : LOCAL_RUNTIME_TARGETS.has(name)
          ? 'local_runtime'
          : CLOUD_RUNNER_TARGETS.has(name)
            ? 'cloud_runner'
            : 'cloud_provider';
    table[name] = Object.freeze({
      target: name,
      display_name: entry.display_name ?? name,
      kind,
      provider: entry.provider ?? name,
      channel: entry.channel ?? (isHandoff ? `${name}-connector` : isRouter ? 'cloudflare-edge' : CLOUD_RUNNER_TARGETS.has(name) ? 'cloud-runner' : 'local-daemon'),
      fallback_policy: isRouter ? 'disclose_provider' : 'single_attempt_no_fallback',
      completion_proof_required: isHandoff || CLOUD_RUNNER_TARGETS.has(name),
      dispatch_target: name !== 'chatgpt',
      allow_substitution: isRouter,
      disclose_actual_provider: isRouter,
      can_vote_independently: CONSENSUS_AGENTS.includes(name),
      single_attempt_when_no_fallback: true,
      enable_gate: entry.enable_env ?? null,
      consensus_gate: entry.consensus_gate_env ?? null,
      staged_order: stageByTarget.get(name) ?? null,
      never_substitute_for: Object.freeze([...NO_SUBSTITUTE_AGENT_TARGETS]),
    });
  }
  for (const lane of ECOSYSTEM_LANES.filter(l => l.dispatch_target === false)) {
    if (table[lane.entity]) continue;
    table[lane.entity] = Object.freeze({
      target: lane.entity,
      display_name: lane.entity,
      kind: 'external_lane',
      provider: lane.entity,
      channel: lane.channel ?? 'external-lane',
      fallback_policy: 'single_attempt_no_fallback',
      completion_proof_required: true,
      dispatch_target: false,
      allow_substitution: false,
      disclose_actual_provider: false,
      can_vote_independently: false,
      single_attempt_when_no_fallback: true,
      enable_gate: lane.gate_env ?? null,
      consensus_gate: null,
      staged_order: null,
      never_substitute_for: Object.freeze([...NO_SUBSTITUTE_AGENT_TARGETS]),
    });
  }
  // Virtual cloud router alias for direct /chatgpt commands (not in registry/agents.json 42-entry list).
  table['chatgpt-cloud'] = Object.freeze({
    target: 'chatgpt-cloud',
    display_name: 'ChatGPT Cloud (OpenAI / GPT-OSS-120B)',
    kind: 'router',
    provider: 'chatgpt-cloud',
    channel: 'cloudflare-edge',
    fallback_policy: 'disclose_provider',
    completion_proof_required: false,
    dispatch_target: true,
    allow_substitution: true,
    disclose_actual_provider: true,
    can_vote_independently: false,
    single_attempt_when_no_fallback: false,
    enable_gate: null,
    consensus_gate: null,
    staged_order: null,
    never_substitute_for: Object.freeze([...NO_SUBSTITUTE_AGENT_TARGETS]),
  });
  return Object.freeze(table);
}

export const TELEGRAM_ROUTING_TABLE = buildRoutingTable();

export function getRoutingRule(target) {
  const canonical = normalizeRoutingIdentity(target);
  return TELEGRAM_ROUTING_TABLE[canonical] ?? null;
}

export function isIndependentConsensusVoter(target) {
  const canonical = normalizeRoutingIdentity(target);
  return CONSENSUS_AGENTS.includes(canonical);
}

export function validateTelegramRoutingTarget({ target, env = {}, fallback = null, consensus = false, source = null } = {}) {
  const canonical = normalizeRoutingIdentity(target);
  if (!canonical) return { ok: false, reason: 'missing_target', target: null };
  const rule = TELEGRAM_ROUTING_TABLE[canonical];
  if (!rule) return { ok: false, reason: 'unknown_target', target: canonical };

  if (consensus && !rule.can_vote_independently) {
    return { ok: false, reason: 'router_cannot_vote_independently', target: canonical, rule };
  }
  if (!rule.dispatch_target && !(canonical === 'chatgpt' && consensus)) {
    return { ok: false, reason: 'external_lane_not_dispatchable', target: canonical, rule };
  }
  if (canonical === 'muse' || canonical === 'instinct' || canonical === 'dot') {
    if (!isTelegramAgentEnabled(canonical, env)) {
      return {
        ok: false,
        reason: 'agent_gate_disabled',
        target: canonical,
        gate: rule.enable_gate,
        staged_order: rule.staged_order,
        rule,
      };
    }
    if (fallback !== false && source === 'telegram') {
      return { ok: false, reason: 'named_agent_requires_fallback_false', target: canonical, rule };
    }
  }
  if (canonical === 'opencode' || canonical === 'openbot' || canonical === 'freefall') {
    const entry = agentsRegistry.agents.find(a => a.name === canonical);
    const gateEnv = entry?.enable_env ?? null;
    const altGateEnv = entry?.alt_enable_env ?? null;
    const enabled = env?.LOCAL_AGENT_EXEC_ENABLED === '1'
      || (gateEnv && env?.[gateEnv] === '1')
      || (altGateEnv && env?.[altGateEnv] === '1');
    if (!enabled) {
      const gateLabel = altGateEnv ? `${gateEnv}|${altGateEnv}` : gateEnv;
      return {
        ok: false,
        reason: 'agent_gate_disabled',
        target: canonical,
        gate: gateLabel,
        staged_order: rule.staged_order,
        rule,
      };
    }
  }
  if (canonical === 'chatgpt') {
    const enabled = env?.CHATGPT_ENABLED === '1' && (!consensus || env?.CHATGPT_CONSENSUS_ENABLED === '1');
    if (!enabled) {
      return {
        ok: false,
        reason: 'agent_gate_disabled',
        target: canonical,
        gate: consensus ? 'CHATGPT_ENABLED+CHATGPT_CONSENSUS_ENABLED' : 'CHATGPT_ENABLED',
        staged_order: rule.staged_order,
        rule,
      };
    }
  }

  return {
    ok: true,
    target: canonical,
    rule,
    single_attempt: fallback === false,
    allow_substitution: rule.allow_substitution && fallback !== false,
    disclose_actual_provider: rule.disclose_actual_provider,
  };
}

// Enforce completion honesty:
// - Named external agents (muse/instinct/dot/chatgpt) require provider === target.
// - Any target with fallback === false requires provider === target (for routers auto/llm-mesh,
//   the router must disclose a concrete actual provider, never 'auto'/'llm-mesh' or a named agent).
// - Routers (auto/llm-mesh/multimodal) always disclose actual provider and never claim to be muse/instinct/dot/chatgpt.
export function enforceNoSubstitution({ target, provider, fallback = null, source = null } = {}) {
  const normTarget = normalizeRoutingIdentity(target || 'auto');
  const normProvider = normalizeRoutingIdentity(provider);

  if (!normProvider) {
    return { ok: false, reason: 'provider_missing', expected: normTarget, actual: null };
  }

  if (ROUTER_TARGETS.includes(normTarget)) {
    if (normProvider === 'auto' || normProvider === 'llm-mesh') {
      return { ok: false, reason: 'router_must_disclose_actual_provider', expected: 'concrete_provider', actual: normProvider };
    }
    if (NO_SUBSTITUTE_AGENT_TARGETS.includes(normProvider) || consensusLaneParticipants(normProvider)) {
      return { ok: false, reason: 'router_cannot_impersonate_named_agent', expected: 'concrete_provider', actual: normProvider };
    }
    return { ok: true, disclosed_provider: provider, target: normTarget };
  }

  if (NO_SUBSTITUTE_AGENT_TARGETS.includes(normTarget)) {
    if (normProvider !== normTarget) {
      return {
        ok: false,
        reason: 'provider_target_mismatch_substitution_forbidden',
        expected: normTarget,
        actual: normProvider,
      };
    }
    return { ok: true, disclosed_provider: provider, target: normTarget };
  }

  if (fallback === false && normProvider !== normTarget) {
    return {
      ok: false,
      reason: 'provider_target_mismatch_substitution_forbidden',
      expected: normTarget,
      actual: normProvider,
    };
  }

  if (source === 'telegram' && !TELEGRAM_ROUTING_TABLE[normTarget]) {
    if (consensusLaneParticipants(normTarget) && (normTarget === 'consensus' ? consensusLaneParticipants(normProvider) : normProvider === normTarget)) {
      return { ok: true, disclosed_provider: provider, target: normTarget };
    }
    return { ok: false, reason: 'unknown_target', expected: normTarget, actual: normProvider };
  }

  return { ok: true, disclosed_provider: provider, target: normTarget };
}

export function verifyCompletionNoSubstitution({ jobRow = null, result = null, body = {} } = {}) {
  if (body?.ok !== true) return { ok: true };
  const target = result?.target_agent ?? jobRow?.target_agent ?? null;
  if (!target) return { ok: true };
  const replyTarget = result?.reply_target ?? jobRow?.reply_target ?? '';
  const source = result?.source ?? jobRow?.source ?? (/^telegram:/i.test(String(replyTarget)) ? 'telegram' : null);
  const fallback = result?.fallback ?? jobRow?.fallback ?? null;
  if (source !== 'telegram' && fallback !== false) {
    return { ok: true };
  }
  return enforceNoSubstitution({ target, provider: body?.provider, fallback, source });
}

export function isExplicitTelegramLocalTask(effectiveText, modeResolution, prefix, { isMultimodal = false, isOwner = false } = {}) {
  return !isMultimodal && isOwner && (
    ['code', 'ops', 'review', 'builder-reviewer'].includes(modeResolution?.mode) ||
    ['code', 'ops', 'review'].includes(prefix) ||
    (/\b(run|execute|edit|write|read|open|check|fix|commit|push|pull|deploy|شغّل|شغل|نفّذ|نفذ|عدّل|عدل|اصلح|إصلاح)\b/i.test(effectiveText)
      && /\b(git|repo|repository|commit|branch|worktree|worktrees|stash|daemon|localhost|powershell|bash|terminal|run command|run tests|npm test|cargo test|edit file|write file|read file|local files)\b/i.test(effectiveText)
      && !/^\s*(what|why|how|explain|define|يعني|اشرح|ما\s|ليه|ازاي|إزاي)\b/i.test(effectiveText))
  );
}

function stagedOrderSummaryLines({ arabic = false } = {}) {
  if (arabic) {
    return STAGED_ENABLEMENT_ORDER.map(
      step => `${step.stage}. ${step.gate}=1 -> ${step.command} (${step.requirement})`,
    );
  }
  return STAGED_ENABLEMENT_ORDER.map(
    step => `${step.stage}. ${step.gate}=1 -> ${step.command} (${step.requirement})`,
  );
}

export function formatDisabledAgentRefusal({ target = null, mode = null, env = {}, arabic = false } = {}) {
  const stageLines = stagedOrderSummaryLines({ arabic }).join(' | ');
  if (mode && CONSENSUS_MODES[mode]) {
    const participants = CONSENSUS_MODES[mode];
    const gateHint = mode === 'quad'
      ? `${DUAL_CONSENSUS_GATE_ENV}=1 with MUSE_ENABLED=1, INSTINCT_ENABLED=1, DOT_CONSENSUS_ENABLED=1, DOT_ENABLED=1, CHATGPT_CONSENSUS_ENABLED=1 and CHATGPT_ENABLED=1`
      : mode === 'trio'
        ? `${DUAL_CONSENSUS_GATE_ENV}=1 with MUSE_ENABLED=1, INSTINCT_ENABLED=1, DOT_CONSENSUS_ENABLED=1 and DOT_ENABLED=1`
        : `${DUAL_CONSENSUS_GATE_ENV}=1 with MUSE_ENABLED=1 and INSTINCT_ENABLED=1`;
    if (arabic) {
      return [
        `وضع الإجماع ${mode} (${participants.map(consensusDisplayName).join('+')}) غير مفعّل بعد — لازم نشر Operator وضبط ${gateHint} (فقط بعد إثبات كل مشارك للـ handoff بنفسه).`,
        `الترتيب المرحلي للتفعيل: ${stageLines}`,
        'لم يتم إرسال أي مهمة (No task was dispatched)، ولم يتم تقليص المشاركين صمتاً (not silently reduced)، ولن يجاوب أي نموذج بديل مكانهم.',
      ].join('\n');
    }
    return [
      `${mode} consensus (${participants.map(consensusDisplayName).join('+')}) is not enabled yet — operator must deploy and set ${gateHint} (only after each participant proves it completes handoffs as itself).`,
      `Staged enablement order: ${stageLines}`,
      'No task was dispatched, it was not silently reduced to fewer participants, and no other model will answer in their place.',
    ].join('\n');
  }

  const entry = TELEGRAM_AGENTS[target];
  const displayName = entry?.displayName ?? (target === 'chatgpt' ? 'ChatGPT' : String(target || 'Agent'));
  const gateEnv = entry?.enableEnv ?? (target === 'chatgpt' ? 'CHATGPT_ENABLED' : 'UNKNOWN_GATE');
  const gateState = env?.[gateEnv] === '1' ? '1' : 'off';

  if (arabic) {
    return [
      `${displayName} غير مفعّل حالياً (gate: ${gateEnv}=${gateState}؛ المطلوب ${gateEnv}=1 من خلال نشر الـ operator). لم يتم إرسال أي مهمة (No task was dispatched)، ولن يجاوب أي نموذج أو راوتر بديل (auto / llm-mesh / Gemini) مكانه.`,
      `الترتيب المرحلي للتفعيل: ${stageLines}`,
    ].join('\n');
  }
  return [
    `${displayName} is not enabled yet — operator must deploy and set ${gateEnv}=1 (current gate ${gateEnv}=${gateState}). No task was dispatched and no other model will answer in its place.`,
    `Staged enablement order: ${stageLines}`,
  ].join('\n');
}

export function formatDualPartialGateNotice({ target, env = {}, arabic = false } = {}) {
  const entry = TELEGRAM_AGENTS[target];
  if (!entry) return formatDisabledAgentRefusal({ target, env, arabic });
  if (arabic) {
    return `${entry.displayName} غير مفعّل بعد (${entry.enableEnv}=${env?.[entry.enableEnv] === '1' ? '1' : 'off'}، المطلوب ${entry.enableEnv}=1 بعد النشر) — لم يتم إرسال مهمة لـ ${entry.displayName} ولن يجاوب أي نموذج بديل مكانه.`;
  }
  return `${entry.displayName} is not enabled yet (${entry.enableEnv} must be exact 1 after deploy) — no task was dispatched for ${entry.displayName} and no other model will answer in its place.`;
}

// Deterministic classifier for natural-language live system-status and
// agent-enablement questions (TD-04, TD-06). Deliberately excludes job-specific
// failures or drafting/coding requests so false-positive controls escalate.
export function classifyDeterministicRoutingIntent(text, { expectedBotUsername = null } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > 220) return null;
  if (raw.startsWith('/')) {
    const m = raw.match(/^\/(status|enable)(?:@([A-Za-z0-9_]+))?$/i);
    if (!m || !commandSuffixAllowed(m[2], expectedBotUsername)) return null;
    return { kind: m[1].toLowerCase() === 'enable' ? 'enable_status' : 'status' };
  }
  const norm = normalizeRoutingText(raw);

  // Exclude specific job diagnostics, writing/code tasks, or debugging requests.
  if (/\b(?:job|tg-\d+|idempotency|write|draft|report|code|debug|why did|failed|fail|error|deploy|script)\b/i.test(raw)) {
    return null;
  }
  if (/(كود|اكتب|تقرير|مهمه|ليه\s+فشل|سبب\s+الخطا|تصلح|صلح|تصحيح|برمجه)/.test(norm)) {
    return null;
  }

  const asksEnablement = /\b(?:how\s+(?:do\s+i|to|can\s+i)\s+enable|does\s+\/(?:muse|instinct|dot|both|dual|trio|quad)\s+enable|can\s+i\s+enable|enable\s+(?:muse|instinct|dot|chatgpt|quad|trio|dual|agents))\b/i.test(raw)
    || /(?:ازاي|كيف)\s+(?:افعل|تفعيل)|هل\s+(?:\/?(?:muse|instinct|dot|quad)|الاوامر)\s+(?:بتفعل|تفعل|بتشغل)/.test(norm);
  if (asksEnablement) return { kind: 'enable_status' };

  const asksLiveStatus = /^(?:what(?:'s|\s+is)\s+(?:the\s+)?(?:current\s+|live\s+)?(?:system|bridge|agent|agents|daemon|daemons)\s+status|show\s+(?:me\s+)?(?:the\s+)?(?:current\s+|live\s+)?(?:system|bridge)\s+status|check\s+(?:the\s+)?(?:system|bridge)\s+status|(?:give\s+me|tell\s+me)\s+(?:the\s+)?(?:current\s+|live\s+)?(?:system|bridge)\s+status|(?:are|which)\s+(?:any\s+)?(?:agents|muse|instinct|dot)\s+(?:are\s+)?(?:enabled|active|online|running)\b|are\s+muse\b.*enabled)/i.test(raw)
    || /^(?:(?:ايه|ما\s+هي|ما)\s+)?حاله\s+(?:النظام|البريدج|الوكلاء)(?:\s+(?:دلوقتي|الان|الحاليه))?$/.test(norm)
    || /^(?:هل\s+)?النظام\s+شغال(?:\s+(?:دلوقتي|الان))?$/.test(norm)
    || /^(?:اي|هل)\s+(?:الوكلاء|الادوات)\s+(?:شغالين|مفعلين)$/.test(norm);
  if (asksLiveStatus) return { kind: 'status' };

  return null;
}
