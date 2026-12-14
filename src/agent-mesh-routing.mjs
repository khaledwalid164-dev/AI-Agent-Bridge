// Direct agent-to-agent mesh routing preference (Khaled, 2026-12-13).
//
// Policy: agent-to-agent communication goes through the bridge's direct
// handoff first. Intermediary apps (GitHub / Slack / Notion / Linear)
// are a communication fallback ONLY when no direct way exists and every
// direct solution is exhausted — never a preference, never a silent
// substitute, and never a way for another model/agent to answer in the
// target agent's place (fallback:false, provider === target_agent).
//
// Honest status: UNPROVEN. This module is the pure, fail-closed routing
// planner + status surface. It dispatches nothing by itself, sends
// nothing to any intermediary, and both gates are exact-'1' default-off:
//   AGENT_MESH_ROUTING_ENABLED             — direct-first planning on
//   AGENT_MESH_INTERMEDIARY_FALLBACK_ENABLED — intermediary leg allowed
// Enabling either gate requires live proof that the named target agent
// completes direct handoffs as itself; until then every plan carries
// proof:'UNPROVEN' and no live claim is made. Secret names only — this
// module reads no secret values.

export const AGENT_MESH_ROUTING_GATE_ENV = 'AGENT_MESH_ROUTING_ENABLED';
export const AGENT_MESH_INTERMEDIARY_GATE_ENV = 'AGENT_MESH_INTERMEDIARY_FALLBACK_ENABLED';
export const DIRECT_MESH_CHANNEL = 'bridge-handoff';
export const INTERMEDIARY_CHANNELS = Object.freeze(['github', 'slack', 'notion', 'linear']);

// Named agents that may be mesh endpoints. Providers/mesh substitutes
// (llm-mesh, gemini, auto, ...) are deliberately absent: a mesh route
// addresses an agent, it never re-targets to a model.
export const MESH_AGENTS = Object.freeze([
  'muse', 'instinct', 'dot', 'chatgpt', 'codex', 'claude', 'claude-code',
  'antigravity-cloud', 'goose', 'dsh',
]);

// Why a direct leg counts as exhausted. Closed allowlist so a vague
// "unavailable" claim can never unlock an intermediary.
export const DIRECT_EXHAUSTED_REASONS = Object.freeze([
  'no_direct_channel',
  'direct_gate_disabled',
  'direct_handoff_expired',
  'direct_handoff_blocked',
  'direct_attempts_exhausted',
]);

// Registry name is antigravity-cloud; 'antigravity' is an alias only.
const AGENT_ALIASES = Object.freeze({ antigravity: 'antigravity-cloud' });
export function normalizeMeshAgent(name) {
  const n = typeof name === 'string' ? name.trim().toLowerCase() : '';
  return AGENT_ALIASES[n] ?? n;
}

function gateOn(env, name) {
  return Boolean(env) && typeof env === 'object' && env[name] === '1';
}

export function isAgentMeshRoutingEnabled(env) {
  return gateOn(env, AGENT_MESH_ROUTING_GATE_ENV);
}

export function isIntermediaryFallbackEnabled(env) {
  return gateOn(env, AGENT_MESH_INTERMEDIARY_GATE_ENV);
}

// Names/booleans only — never secret values.
export function agentMeshRoutingStatus(env) {
  return {
    proof: 'UNPROVEN',
    enabled: isAgentMeshRoutingEnabled(env),
    gate_env: AGENT_MESH_ROUTING_GATE_ENV,
    intermediary_fallback_enabled: isIntermediaryFallbackEnabled(env),
    intermediary_gate_env: AGENT_MESH_INTERMEDIARY_GATE_ENV,
    preference: 'direct_first',
    direct_channel: DIRECT_MESH_CHANNEL,
    intermediary_channels: [...INTERMEDIARY_CHANNELS],
    intermediary_policy: 'fallback_only_when_direct_unavailable_and_exhausted',
    fallback: false,
  };
}

function blocked(from, to, reason) {
  return {
    ok: false, proof: 'UNPROVEN', route: null, channel: null,
    from, to, target_agent: to, fallback: false, reason,
    intermediary_considered: false,
  };
}

// Plan one agent-to-agent route. Pure: no I/O, no dispatch.
//
// direct:        { available, proven, exhausted, exhausted_reason }
// intermediaries: [{ channel, available, proven }] in caller order.
// fallback must be exactly false — anything else is rejected so no
// substitute can ever answer for `to`.
export function planAgentMeshRoute({ from, to, env, direct, intermediaries, fallback } = {}) {
  const src = normalizeMeshAgent(from);
  const dst = normalizeMeshAgent(to);
  if (!MESH_AGENTS.includes(src)) return blocked(src || null, dst || null, 'unknown_source_agent');
  if (!MESH_AGENTS.includes(dst)) return blocked(src, dst || null, 'unknown_target_agent');
  if (src === dst) return blocked(src, dst, 'self_route_not_a_mesh_handoff');
  if (fallback !== false) return blocked(src, dst, 'fallback_must_be_false_no_substitute');
  if (!isAgentMeshRoutingEnabled(env)) return blocked(src, dst, 'mesh_routing_gate_disabled_unproven');

  const d = direct && typeof direct === 'object' ? direct : {};
  // Direct first: a proven direct handoff always wins and intermediaries
  // are not even considered, however available they are.
  if (d.available === true && d.proven === true) {
    return {
      ok: true, proof: 'UNPROVEN', route: 'direct', channel: DIRECT_MESH_CHANNEL,
      from: src, to: dst, target_agent: dst, fallback: false,
      reason: 'direct_bridge_handoff_first', intermediary_considered: false,
    };
  }
  // Direct exists but is unproven: prove it, do not route around it.
  if (d.available === true) return blocked(src, dst, 'direct_available_but_unproven');
  // Direct unavailable but not documented-exhausted: still no intermediary.
  if (d.exhausted !== true) return blocked(src, dst, 'direct_unavailable_not_exhausted');
  if (!DIRECT_EXHAUSTED_REASONS.includes(d.exhausted_reason)) {
    return blocked(src, dst, 'direct_exhausted_reason_missing_or_unknown');
  }
  // Only here — direct unavailable AND exhausted with a documented
  // reason — may an intermediary be considered, and only behind its
  // own exact-'1' gate.
  if (!isIntermediaryFallbackEnabled(env)) {
    return { ...blocked(src, dst, 'intermediary_fallback_gate_disabled'), intermediary_considered: true, direct_exhausted_reason: d.exhausted_reason };
  }
  const candidates = Array.isArray(intermediaries) ? intermediaries : [];
  const seen = new Set();
  let sawUnproven = false;
  for (const candidate of candidates) {
    const channel = typeof candidate?.channel === 'string' ? candidate.channel.trim().toLowerCase() : '';
    if (!INTERMEDIARY_CHANNELS.includes(channel) || seen.has(channel)) continue;
    seen.add(channel);
    if (candidate.available !== true) continue;
    if (candidate.proven !== true) { sawUnproven = true; continue; } // later proven may win
    return {
      ok: true, proof: 'UNPROVEN', route: 'intermediary_fallback', channel,
      from: src, to: dst, target_agent: dst, fallback: false,
      reason: 'direct_unavailable_and_exhausted_documented_fallback',
      intermediary_considered: true, direct_exhausted_reason: d.exhausted_reason,
    };
  }
  return { ...blocked(src, dst, sawUnproven ? 'intermediary_available_but_unproven' : 'no_proven_intermediary_available'), intermediary_considered: true, direct_exhausted_reason: d.exhausted_reason };
}

// Completion honesty: only the target agent itself may complete a mesh
// route, on either leg. Any other provider is impersonation, rejected.
export function validateMeshCompletion({ to, provider } = {}) {
  const dst = normalizeMeshAgent(to);
  const who = normalizeMeshAgent(provider);
  if (!MESH_AGENTS.includes(dst)) return { ok: false, reason: 'unknown_target_agent' };
  if (who !== dst) return { ok: false, reason: 'provider_must_equal_target_agent_no_impersonation' };
  return { ok: true, reason: 'completed_by_target_agent_itself' };
}

// Audit-shaped record for a plan: names/codes only, no task text, no
// secret values, safe to log or persist.
export function meshRouteAuditRecord(plan) {
  if (!plan || typeof plan !== 'object') return null;
  return {
    event: 'agent_mesh_route_plan',
    proof: 'UNPROVEN',
    ok: plan.ok === true,
    route: plan.route ?? null,
    channel: plan.channel ?? null,
    from: plan.from ?? null,
    to: plan.to ?? null,
    fallback: false,
    reason: typeof plan.reason === 'string' ? plan.reason : 'unknown',
    intermediary_considered: plan.intermediary_considered === true,
    ...(plan.direct_exhausted_reason ? { direct_exhausted_reason: plan.direct_exhausted_reason } : {}),
  };
}
