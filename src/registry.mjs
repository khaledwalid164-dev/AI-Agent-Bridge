// Registry + access-matrix validation (deep-audit 2026-12-13).
//
// registry/agents.json and registry/access-matrix.json are the single
// documented source for agent manifests and who-may-do-what. This
// module is the pure, Worker-safe validator + fail-closed access
// check; tests pin the JSON to VALID_TARGET_AGENTS and the MCP scope
// table so the registry cannot silently drift from runtime truth.
// Secret fields carry NAMES only — a value-shaped entry is rejected.

const PLANES = new Set(['trio', 'local', 'cloud', 'provider']);
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

export function validateAgentRegistry(registry) {
  const issues = [];
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) return { ok: false, issues: ['not_an_object'] };
  if (registry.registry_version !== 1) issues.push('registry_version_not_1');
  if (!Array.isArray(registry.agents) || registry.agents.length === 0) {
    issues.push('agents_missing');
    return { ok: false, issues };
  }
  const seen = new Set();
  for (const agent of registry.agents) {
    if (!agent || typeof agent !== 'object') { issues.push('agent_not_object'); continue; }
    if (!NAME_RE.test(agent.name ?? '')) issues.push(`agent_name_invalid:${agent.name}`);
    if (seen.has(agent.name)) issues.push(`agent_duplicate:${agent.name}`);
    seen.add(agent.name);
    if (!PLANES.has(agent.plane)) issues.push(`agent_plane_invalid:${agent.name}`);
    if (!Array.isArray(agent.channels) || agent.channels.length === 0) issues.push(`agent_channels_missing:${agent.name}`);
    if (typeof agent.fallback !== 'boolean') issues.push(`agent_fallback_not_boolean:${agent.name}`);
    if (agent.plane === 'trio' && agent.fallback !== false) issues.push(`trio_fallback_must_be_false:${agent.name}`);
    for (const name of agent.secret_env_names ?? []) {
      if (!SECRET_NAME_RE.test(name)) issues.push(`secret_name_invalid:${agent.name}:${name}`);
    }
    if (agent.enable_env !== undefined && !SECRET_NAME_RE.test(agent.enable_env)) issues.push(`enable_env_invalid:${agent.name}`);
    if (agent.plane === 'trio' && !agent.enable_env) issues.push(`trio_enable_env_missing:${agent.name}`);
    if (agent.consensus_gate_env !== undefined && !SECRET_NAME_RE.test(agent.consensus_gate_env)) issues.push(`consensus_gate_env_invalid:${agent.name}`);
  }
  return { ok: issues.length === 0, issues };
}

export function validateAccessMatrix(matrix) {
  const issues = [];
  if (!matrix || typeof matrix !== 'object' || Array.isArray(matrix)) return { ok: false, issues: ['not_an_object'] };
  if (matrix.registry_version !== 1) issues.push('registry_version_not_1');
  const capabilities = new Set(Array.isArray(matrix.capabilities) ? matrix.capabilities : []);
  if (capabilities.size === 0) issues.push('capabilities_missing');
  const actors = matrix.actors && typeof matrix.actors === 'object' ? matrix.actors : {};
  if (Object.keys(actors).length === 0) issues.push('actors_missing');
  for (const [actor, entry] of Object.entries(actors)) {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.allow)) {
      issues.push(`actor_allow_missing:${actor}`);
      continue;
    }
    for (const cap of entry.allow) {
      if (!capabilities.has(cap)) issues.push(`actor_unknown_capability:${actor}:${cap}`);
    }
    for (const name of entry.secret_env_names ?? []) {
      if (!SECRET_NAME_RE.test(name)) issues.push(`secret_name_invalid:${actor}:${name}`);
    }
    // Hard rules, enforced structurally.
    if (actor !== 'khaled' && entry.allow.includes('deploy')) issues.push(`deploy_not_owner_only:${actor}`);
    if (actor !== 'khaled' && entry.allow.includes('secret_admin')) issues.push(`secret_admin_not_owner_only:${actor}`);
  }
  if (!actors.khaled?.allow?.includes('deploy')) issues.push('owner_must_hold_deploy');
  return { ok: issues.length === 0, issues };
}

// Fail-closed: unknown actor, unknown capability, or malformed matrix
// all deny. Only an explicit allow entry grants.
export function canAccess(matrix, actor, capability) {
  if (!matrix || typeof matrix !== 'object') return false;
  if (!Array.isArray(matrix.capabilities) || !matrix.capabilities.includes(capability)) return false;
  const entry = matrix.actors?.[actor];
  return Array.isArray(entry?.allow) && entry.allow.includes(capability);
}
