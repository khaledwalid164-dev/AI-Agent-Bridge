// Existing-ecosystem activation lanes (Khaled 2026-12-14 08:59 EET).
// Manus/Anthropic surfaces are FUTURE only and intentionally absent.
// Every lane: capability, channel, gate (exact-'1', default-off),
// latency tier, honest proof status. UNPROVEN is never live, named
// agents never fall back or impersonate, attribution comes from the
// lane/job row — never from message body text.

export const PROOF = Object.freeze({ PROVEN: 'PROVEN', CODE: 'CODE', UNPROVEN: 'UNPROVEN' });
export const LATENCY = Object.freeze({ TIER0: 'tier0-seconds', SECONDS: 'seconds', MINUTES: 'minutes', HOURS: 'minutes-hours', LAPTOP: 'laptop-on' });

const lane = (entity, plane, capabilities, channel, gate_env, latency, proof, dispatch_target = true) =>
  Object.freeze({ entity, plane, capabilities: Object.freeze(capabilities), channel, gate_env, latency, proof, fallback: false, dispatch_target });

export const ECOSYSTEM_LANES = Object.freeze([
  lane('muse', 'trio', ['orchestration', 'verification', 'code-waves'], 'slack+whatsapp; telegram after deploy', 'MUSE_ENABLED', LATENCY.SECONDS, PROOF.PROVEN),
  lane('instinct', 'trio', ['independent-review', 'q0-q8', 'dot3-alternative'], 'slack; telegram after deploy', 'INSTINCT_ENABLED', LATENCY.HOURS, PROOF.CODE),
  lane('dot', 'trio', ['openai-hub', 'ci-confirmation', 'q0-q8-table'], 'notion; telegram after deploy', 'DOT_ENABLED', LATENCY.HOURS, PROOF.PROVEN),
  lane('chatgpt', 'trio', ['signed-review', 'consensus-dissent'], 'notion via dot (Business workspace)', 'CHATGPT_ENABLED', LATENCY.HOURS, PROOF.CODE),
  lane('codex', 'local', ['signed-review', 'workflow-audit', 'laptop-execution', 'dot3-reader'], 'github+notion via dot (Business workspace)', 'CODEX_ENABLED', LATENCY.LAPTOP, PROOF.CODE),
  lane('claude', 'local', ['independent-review'], 'daemon', 'CLAUDE_ENABLED', LATENCY.MINUTES, PROOF.CODE),
  lane('claude-code', 'local', ['code-waves', 'test-proof'], 'daemon+loopback harness', 'CLAUDE_CODE_ENABLED', LATENCY.MINUTES, PROOF.CODE),
  lane('goose', 'local', ['recipe-tasks', 'runner-evidence'], 'daemon+github-runner', 'GOOSE_ENABLED', LATENCY.MINUTES, PROOF.CODE),
  lane('dsh', 'local', ['bulk-reasoning-votes'], 'daemon (DeepSeek harness+providers)', 'DSH_ENABLED', LATENCY.MINUTES, PROOF.UNPROVEN),
  lane('antigravity-cloud', 'cloud', ['adversarial-votes', 'steering'], 'bridge dispatch + a2a', 'ANTIGRAVITY_CLOUD_ENABLED', LATENCY.SECONDS, PROOF.PROVEN),
  lane('antigravity-runner', 'cloud', ['runner-execution'], 'github-actions', 'ANTIGRAVITY_RUNNER_ENABLED', LATENCY.MINUTES, PROOF.UNPROVEN),
  lane('gemini', 'provider', ['media-understanding', 'arabic', 'adversarial-votes'], 'bridge dispatch', 'GEMINI_ENABLED', LATENCY.SECONDS, PROOF.PROVEN),
  lane('workers-ai', 'provider', ['independent-votes'], 'worker AI binding', 'WORKERS_AI_ENABLED', LATENCY.SECONDS, PROOF.PROVEN),
  lane('auto', 'cloud', ['routing-only'], 'bridge dispatch', 'AUTO_ENABLED', LATENCY.SECONDS, PROOF.PROVEN),
  lane('llm-mesh', 'cloud', ['provider-cascade'], 'bridge dispatch', 'LLM_MESH_ENABLED', LATENCY.SECONDS, PROOF.CODE),
  lane('github-runner', 'cloud', ['ci-evidence'], 'github-actions', 'GITHUB_RUNNER_ENABLED', LATENCY.MINUTES, PROOF.CODE),
  lane('chemeng-cloud', 'cloud', ['chemeng-proof'], 'github-actions', 'CHEMENG_CLOUD_ENABLED', LATENCY.MINUTES, PROOF.UNPROVEN),
  // Existing external surfaces: lanes for research, NOT dispatch targets.
  lane('copilot', 'external', ['github-oss-research', 'instruction-library'], 'github/local script', 'COPILOT_ENABLED', LATENCY.MINUTES, PROOF.UNPROVEN, false),
  lane('openclaw', 'external', ['external-client-canary'], 'http worker', 'OPENCLAW_ENABLED', LATENCY.SECONDS, PROOF.CODE, false),
  lane('google-search', 'external', ['fact-grounding-cited'], 'muse connectors', 'GOOGLE_SEARCH_ENABLED', LATENCY.SECONDS, PROOF.CODE, false),
  lane('meta-social', 'external', ['social-research-cited'], 'muse connectors', 'META_SOCIAL_ENABLED', LATENCY.SECONDS, PROOF.CODE, false),
]);

// 24 mesh providers: stateless, answer only as themselves.
export const MESH_PROVIDER_LANES = Object.freeze([
  'workers-ai', 'gemini', 'gemini-api', 'multimodal', 'zai', 'cohere',
  'nvidia-nim', 'sambanova', 'groq', 'ovhcloud', 'llm7', 'kilo',
  'siliconflow', 'modelscope', 'mistral', 'huggingface', 'ollama',
  'routeway', 'bazaarlink', 'orcarouter', 'unorouter', 'agnes',
  'longcat', 'cheapllm',
].map((name) => lane(name, 'provider', ['answer-as-self', 'structured-verdict'], 'worker', `${name.replaceAll('-', '_').toUpperCase()}_ENABLED`, LATENCY.SECONDS,
  ['workers-ai', 'gemini'].includes(name) ? PROOF.PROVEN : PROOF.UNPROVEN)));

export const INGRESS_LANES = Object.freeze([
  Object.freeze({ channel: 'telegram', proof: PROOF.CODE, gate: 'owner-allowlist', note: '19.5MiB direct + queue to 100MiB' }),
  Object.freeze({ channel: 'slack', proof: PROOF.PROVEN, gate: 'signed-webhook', note: '[Muse → Instinct] signatures' }),
  Object.freeze({ channel: 'notion', proof: PROOF.CODE, gate: 'webhook-resume-HOLD', note: 'dot hub comments proven; webhook paused' }),
  Object.freeze({ channel: 'linear', proof: PROOF.CODE, gate: 'fail-closed', note: 'signed webhook; LINEAR_PROJECT_ID/LINEAR_TEAM_ID allowlist when configured, else workspace-wide untrusted-downgraded' }),
  Object.freeze({ channel: 'github', proof: PROOF.PROVEN, gate: 'branch-protection-pending-readback', note: 'Issue #162 + aggregate ci on main' }),
]);

export function laneFor(entity) {
  return ECOSYSTEM_LANES.find((l) => l.entity === entity)
    ?? MESH_PROVIDER_LANES.find((l) => l.entity === entity) ?? null;
}

// Activation is fail-closed: gate must be exact '1' AND proof must not
// be UNPROVEN. CODE lanes activate only after deploy+canary proof is
// recorded by flipping proof in a reviewed wave — never by env alone.
export function activationPlan(env = {}) {
  return ECOSYSTEM_LANES.map((l) => {
    const gateOn = env[l.gate_env] === '1';
    const live = gateOn && l.proof === PROOF.PROVEN;
    return Object.freeze({
      entity: l.entity, gate_env: l.gate_env, gate_on: gateOn,
      proof: l.proof, live,
      reason: live ? 'gate-on+proven' : !gateOn ? 'gate-off-default' : `proof-${l.proof.toLowerCase()}-not-live`,
    });
  });
}

// All-to-all reachability (Khaled 2026-12-14: decentralized, every
// entity reaches every entity and helps it). Pure planner, honest by
// construction: a pair is 'direct-live' only when BOTH lanes are live
// under activationPlan (exact-'1' gate + PROVEN); CODE pairs are
// 'direct-code-pending-proof' (never claimed live); any UNPROVEN side
// is 'blocked-unproven'; external lanes are research-only, never
// dispatch targets. No pair ever falls back to a substitute agent.
export function reachabilityMatrix(env = {}) {
  const live = new Map(activationPlan(env).map((r) => [r.entity, r.live]));
  const rows = [];
  for (const from of ECOSYSTEM_LANES) {
    for (const to of ECOSYSTEM_LANES) {
      if (from.entity === to.entity) continue;
      let status;
      if (!from.dispatch_target || !to.dispatch_target) status = 'external-research-only';
      else if (live.get(from.entity) && live.get(to.entity)) status = 'direct-live';
      else if (from.proof === PROOF.UNPROVEN || to.proof === PROOF.UNPROVEN) status = 'blocked-unproven';
      else status = 'direct-code-pending-proof';
      rows.push(Object.freeze({
        from: from.entity, to: to.entity, status, fallback: false,
        channel: status === 'direct-live' ? 'bridge-handoff' : to.channel,
        intermediary_policy: 'fallback-only-when-direct-unavailable-and-exhausted',
      }));
    }
  }
  return Object.freeze(rows);
}

export function allToAllSummary(env = {}) {
  const rows = reachabilityMatrix(env);
  const counts = {};
  for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return Object.freeze({
    entities: ECOSYSTEM_LANES.length,
    ordered_pairs: rows.length,
    counts: Object.freeze(counts),
    fully_live: rows.every((r) => r.status === 'direct-live' || r.status === 'external-research-only'),
  });
}

// Expanding circle: given entities already reached live, propose the
// next entities to recruit — PROVEN first, then CODE, UNPROVEN last —
// each with a reached recruiter and the exact proof still required.
// Proposals only: nothing here marks an entity reached or live.
export function expandingCircle(reached = [], env = {}) {
  const reachedSet = new Set(reached);
  const live = new Map(activationPlan(env).map((r) => [r.entity, r.live]));
  const rank = { [PROOF.PROVEN]: 0, [PROOF.CODE]: 1, [PROOF.UNPROVEN]: 2 };
  return Object.freeze(ECOSYSTEM_LANES
    .filter((l) => l.dispatch_target && !reachedSet.has(l.entity))
    .sort((a, b) => rank[a.proof] - rank[b.proof] || a.entity.localeCompare(b.entity))
    .map((l) => Object.freeze({
      entity: l.entity, proof: l.proof, gate_env: l.gate_env,
      recruit_via: [...reachedSet].find((e) => laneFor(e)?.dispatch_target) ?? null,
      live_now: live.get(l.entity) === true,
      proof_required: l.proof === PROOF.PROVEN
        ? `exact-1 ${l.gate_env} + signed round-trip as itself`
        : l.proof === PROOF.CODE
          ? 'deploy+canary signed round-trip, then reviewed proof flip'
          : 'live proof path must be built first; never env alone',
      fallback: false,
    })));
}

// Claim/conflict: first claim wins, same task never double-claimed,
// attribution is the claiming lane — body text cannot re-attribute.
export function claimLane(claims, taskId, entity) {
  if (!laneFor(entity)) return Object.freeze({ ok: false, reason: 'unknown-entity' });
  if (!taskId) return Object.freeze({ ok: false, reason: 'task-id-required' });
  const existing = claims.get(taskId);
  if (existing) return Object.freeze({ ok: false, reason: 'already-claimed', claimed_by: existing });
  claims.set(taskId, entity);
  return Object.freeze({ ok: true, task_id: taskId, claimed_by: entity, attribution: entity });
}
