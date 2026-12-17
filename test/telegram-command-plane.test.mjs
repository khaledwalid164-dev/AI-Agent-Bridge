// Phase 1 proof tests: deterministic Telegram command plane projected
// from registry/agents.json + ecosystem-lanes.mjs. Zero LLM calls, zero
// external fetches, zero secret leaks, and no unknown slash fallthrough.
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

const registry = JSON.parse(readFileSync(new URL('../registry/agents.json', import.meta.url), 'utf8'));
const { VALID_TARGET_AGENTS } = await import('../src/cloud-executor.mjs');
const { ECOSYSTEM_LANES, laneFor } = await import('../src/ecosystem-lanes.mjs');
const { TELEGRAM_AGENTS } = await import('../src/telegram-agents.mjs');
const { CONSENSUS_MODES, DUAL_CONSENSUS_GATE_ENV } = await import('../src/dual-consensus.mjs');
const {
  AGENT_ALIASES,
  GATE_CONSTANTS,
  KNOWN_TELEGRAM_COMMANDS,
  buildTelegramAgentCardReply,
  buildTelegramAgentsAllReply,
  buildTelegramAgentsSummaryReply,
  buildTelegramEnableStatusReply,
  buildTelegramHelpReply,
  buildTelegramStatusReply,
  projectCommandPlaneTargets,
  resolveCommandPlaneTarget,
  resolveTelegramCommandPlane,
} = await import('../src/telegram-command-plane.mjs');
const { handleIngress } = await import('../src/ingress.mjs');

const WEBHOOK_SECRET = 'cmd-plane-fixture-secret';

function createStub(doStatus = null) {
  const dispatched = [];
  const audits = [];
  const state = {
    async recordTelegramUserActivity() {},
    async recordCrossChannelActivity() {},
    async upsertClientProfile() {},
    async getClientProfile() { return { first_use_notified_at: Date.now() }; },
    async recordHopTelemetry(jobId, event, opts) { audits.push({ jobId, event, opts }); },
    ...(doStatus ? { async status() { return doStatus; } } : {}),
    async dispatchEvent(key, channel, payload, decision, options) {
      dispatched.push({ key, channel, payload, decision, options });
      return { status: 'queued', deduplicated: false };
    },
  };
  return { state, dispatched, audits };
}

async function sendTelegram(state, envExtra, message, updateId = 1) {
  const sent = [];
  const nonTelegramFetches = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    if (href.startsWith('https://api.telegram.org/')) {
      if (href.endsWith('/sendMessage')) sent.push(JSON.parse(init.body).text);
      return Response.json({ ok: true, result: { message_id: 42 } });
    }
    nonTelegramFetches.push(href);
    throw new Error(`Unexpected non-Telegram fetch: ${href}`);
  };
  try {
    const env = {
      TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
      TELEGRAM_ALLOWED_CHAT_ID: '12345',
      TELEGRAM_BOT_TOKEN: 'fixture-bot-token',
      CF_WEBHOOK_SHARED_SECRET: 'fixture-shared-secret',
      BRIDGE_STATE: { getByName: () => state },
      ...envExtra,
    };
    const res = await handleIngress(new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: updateId, message }),
    }), env, null);
    assert.equal(res.status, 200);
    return { sent, nonTelegramFetches };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const ownerMsg = text => ({ message_id: 10, chat: { id: 12345 }, from: { id: 99, first_name: 'Owner' }, text });
const publicMsg = text => ({ message_id: 11, chat: { id: 999 }, from: { id: 777, first_name: 'Public' }, text });

test('registry drift: all 39 VALID_TARGET_AGENTS + external lanes appear in /agents all', () => {
  assert.equal(VALID_TARGET_AGENTS.length, 39);
  assert.equal(registry.agents.length, 39);
  const projected = projectCommandPlaneTargets({});
  const allText = buildTelegramAgentsAllReply({ env: {} });

  for (const agent of VALID_TARGET_AGENTS) {
    assert.ok(projected.some(t => t.name === agent && t.source === 'registry'), `projected missing ${agent}`);
    assert.match(allText, new RegExp(`\\b${agent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`), `/agents all missing ${agent}`);
  }

  for (const ext of ['copilot', 'openclaw', 'antigravity-local', 'muse-coordinator']) {
    const lane = laneFor(ext);
    assert.ok(lane && lane.dispatch_target === false, `${ext} must be dispatch_target:false`);
    const row = projected.find(t => t.name === ext);
    assert.ok(row && row.dispatch_target === false, `${ext} projected dispatch_target:false`);
    assert.match(allText, new RegExp(`\\b${ext}\\b[^\\n]*dispatch:no`), `${ext} must show dispatch:no`);
  }

  assert.equal(AGENT_ALIASES.deepseek, 'dsh');
  assert.match(allText, /deepseek -> dsh/);
  assert.match(allText, /\bchatgpt\b[^\n]*consensus-only[^\n]*unproven/i);
});

test('command inventory: every Telegram command maps to a registry target or system command', () => {
  const regNames = new Set(registry.agents.map(a => a.name));
  for (const [cmd, entry] of Object.entries(KNOWN_TELEGRAM_COMMANDS)) {
    if (entry.category === 'registry_agent') {
      assert.ok(regNames.has(entry.target), `${cmd} -> ${entry.target} must exist in registry`);
      assert.equal(TELEGRAM_AGENTS[cmd].agent, entry.target);
    } else if (entry.category === 'consensus') {
      const parts = entry.target.split('+');
      for (const p of parts) assert.ok(regNames.has(p), `consensus ${cmd} member ${p} must exist in registry`);
      if (cmd !== 'both') assert.deepEqual(parts, [...CONSENSUS_MODES[cmd]]);
    } else if (entry.category === 'system' || entry.category === 'task_mode') {
      assert.ok(typeof entry.target === 'string' && entry.target.length > 0, cmd);
    } else {
      assert.fail(`Unknown category for /${cmd}: ${entry.category}`);
    }
  }
});

test('/enable status: exact gate constants match code constants and chat cannot enable', () => {
  const byName = Object.fromEntries(registry.agents.map(a => [a.name, a]));
  assert.ok(GATE_CONSTANTS.includes(TELEGRAM_AGENTS.muse.enableEnv));
  assert.ok(GATE_CONSTANTS.includes(TELEGRAM_AGENTS.instinct.enableEnv));
  assert.ok(GATE_CONSTANTS.includes(TELEGRAM_AGENTS.dot.enableEnv));
  assert.ok(GATE_CONSTANTS.includes(byName.chatgpt.enable_env));
  assert.ok(GATE_CONSTANTS.includes(byName.chatgpt.consensus_gate_env));
  assert.ok(GATE_CONSTANTS.includes(byName.dot.consensus_gate_env));
  assert.ok(GATE_CONSTANTS.includes(DUAL_CONSENSUS_GATE_ENV));

  const reply = buildTelegramEnableStatusReply({ env: { MUSE_ENABLED: '1' } });
  for (const gate of GATE_CONSTANTS) {
    assert.match(reply, new RegExp(`\\b${gate}\\b`), `missing gate ${gate}`);
  }
  assert.match(reply, /MUSE_ENABLED: 1 \(enabled\)/);
  assert.match(reply, /INSTINCT_ENABLED: off/);
  assert.match(reply, /Staged enablement order:/);
  assert.match(reply, /Chat commands in Telegram do NOT enable agents/);

  const attempt = buildTelegramEnableStatusReply({ env: {}, attemptedArg: 'muse' });
  assert.match(attempt, /Chat commands do NOT enable or disable agents/);
});

test('/agents all pagination, /agent <name> truth cards, and deepseek alias', () => {
  const p1 = buildTelegramAgentsAllReply({ env: {}, page: '1' });
  const p2 = buildTelegramAgentsAllReply({ env: {}, page: '2' });
  const badPage = buildTelegramAgentsAllReply({ env: {}, page: '99' });
  assert.match(p1, /Page 1\/2/);
  assert.match(p2, /Page 2\/2/);
  assert.match(badPage, /out of range/);

  const bare = buildTelegramAgentCardReply('');
  assert.match(bare, /Usage: \/agent <name>/);

  const museCard = buildTelegramAgentCardReply('muse', { env: { MUSE_ENABLED: '1' } });
  assert.match(museCard, /Agent: muse \(Muse\)/);
  assert.match(museCard, /Gate: MUSE_ENABLED \(on\)/);
  assert.match(museCard, /Proof status: PROVEN/);
  assert.match(museCard, /Dispatch target: yes/);

  const deepseek = resolveCommandPlaneTarget('DeepSeek');
  assert.equal(deepseek.target.name, 'dsh');
  assert.equal(deepseek.resolvedFromAlias, 'deepseek');
  const dsCard = buildTelegramAgentCardReply('DeepSeek', { env: {} });
  assert.match(dsCard, /Agent: dsh \(DeepSeek Harness\)/);
  assert.match(dsCard, /Alias: deepseek -> dsh/);
  assert.match(dsCard, /Proof status: UNPROVEN/);

  const chatgptCard = buildTelegramAgentCardReply('chatgpt');
  assert.match(chatgptCard, /consensus-only/i);
  assert.match(chatgptCard, /unproven/i);
  assert.match(chatgptCard, /Dispatch target: no \(consensus-only\)/);

  for (const ext of ['copilot', 'openclaw', 'antigravity-local', 'muse-coordinator']) {
    const extCard = buildTelegramAgentCardReply(ext);
    assert.match(extCard, new RegExp(`Agent: ${ext}`));
    assert.match(extCard, /Dispatch target: no/);
  }
});

test('/status exposes worker/build/gates/quota/daemons truth with zero secrets', () => {
  const secretVal = 'super-secret-value-never-leaked';
  const env = {
    MUSE_ENABLED: '1',
    GEMINI_API_KEY: secretVal,
    BRIDGE_MASTER_TOKEN: secretVal,
    CF_VERSION_METADATA: { id: 'ver-123', tag: 'canary', timestamp: '2026-12-17T09:00:00Z' },
  };
  const doStatus = {
    control_mode: 'RUNNING',
    daemons_connected: 2,
    jobs: { queued: 1, succeeded: 5 },
    dead_letter: 0,
    quota_metering: {
      totals_since_boot: { rows_read: 120, rows_written: 14 },
      totals_utc_today: { rows_read: 80, rows_written: 9 },
    },
  };
  const reply = buildTelegramStatusReply({ env, doStatus });
  assert.match(reply, /ver-123/);
  assert.match(reply, /Control mode: RUNNING \| Daemons connected: 2/);
  assert.match(reply, /boot\(read=120, write=14\)/);
  assert.doesNotMatch(reply, new RegExp(secretVal));
  assert.doesNotMatch(reply, /_ENABLED|_TOKEN|_SECRET|api[_ ]?key/i);
});

test('ingress determinism: commands never reach LLM Mesh and make zero non-Telegram fetches', async () => {
  const doStatus = {
    control_mode: 'RUNNING',
    daemons_connected: 1,
    jobs: { queued: 0 },
    dead_letter: 0,
    quota_metering: { totals_since_boot: { rows_read: 10, rows_written: 2 }, totals_utc_today: { rows_read: 10, rows_written: 2 } },
  };
  const envExtra = {
    MUSE_ENABLED: '1',
    GEMINI_API_KEY: 'fixture-gemini-key',
    CF_VERSION_METADATA: { id: 'v-phase1', tag: '', timestamp: '2026-12-17T09:30:00Z' },
  };
  const cases = [
    ['/help', /Bridge commands/],
    ['/agents', /Registry (?:&|&amp;) lanes \(45 total/],
    ['/agents all', /All registry targets (?:&|&amp;) external lanes \(45 total/],
    ['/agents all 2', /Page 2\/2/],
    ['/agent', /Usage: \/agent &lt;name&gt;/],
    ['/agent muse', /Agent: muse \(Muse\)/],
    ['/agent deepseek', /Alias: deepseek -&gt; dsh/],
    ['/enable status', /MUSE_ENABLED: 1 \(enabled\)/],
    ['/enable muse', /Chat commands do NOT enable or disable agents/],
    ['/status', /v-phase1/],
    ['/unknown_xyz', /Unknown command "\/unknown_xyz".*No task was dispatched\./],
    ['/chatgpt hi', /consensus-only.*No task was dispatched\./i],
    ['/deepseek hi', /alias for dsh.*No task was dispatched\./i],
  ];

  let uid = 900;
  for (const [text, pattern] of cases) {
    const { state, dispatched, audits } = createStub(doStatus);
    const { sent, nonTelegramFetches } = await sendTelegram(state, envExtra, ownerMsg(text), uid++);
    assert.equal(dispatched.length, 0, `${text} must not dispatch to LLM Mesh`);
    assert.equal(nonTelegramFetches.length, 0, `${text} must make zero non-Telegram fetches`);
    assert.match(sent.join('\n'), pattern, `${text} reply mismatch`);
    if (text === '/help') assert.ok(audits.some(a => a.event === 'telegram_fast_path'));
  }

  // Non-owner cannot inspect /agent, /enable, /agents all or push /unknown_xyz to LLM Mesh.
  for (const [text, pattern] of [
    ['/agent muse', /owner-only/],
    ['/enable status', /owner-only/],
    ['/agents all', /owner-only/],
    ['/unknown_xyz', /Unknown command "\/unknown_xyz"/],
  ]) {
    const { state, dispatched } = createStub(doStatus);
    const { sent, nonTelegramFetches } = await sendTelegram(state, { ...envExtra, TELEGRAM_ALLOW_PUBLIC_USERS: '1' }, publicMsg(text), uid++);
    assert.equal(dispatched.length, 0, `public ${text} must not dispatch`);
    assert.equal(nonTelegramFetches.length, 0, `public ${text} must not fetch`);
    assert.match(sent.join('\n'), pattern, `public ${text} mismatch`);
  }

  // Valid task mode prefixes with args still dispatch normally (not blocked as unknown).
  const modeStub = createStub(doStatus);
  await sendTelegram(modeStub.state, envExtra, ownerMsg('/research compare catalysts'), uid++);
  assert.equal(modeStub.dispatched.length, 1);
  assert.equal(modeStub.dispatched[0].decision.mode, 'parallel-research');

  // Verify summary helper also reflects registry & external lanes cleanly.
  assert.match(buildTelegramAgentsSummaryReply({ env: envExtra }), /deepseek -> dsh/);
  assert.match(buildTelegramHelpReply(), /\/enable status/);
  assert.equal(resolveTelegramCommandPlane('plain hello text', { isOwner: true }), null);
  assert.ok(ECOSYSTEM_LANES.some(l => l.entity === 'antigravity-local'));
});

test('gated-off and missing-API targets are explicitly marked dispatch:no (gated_off) and unavailable until enabled', () => {
  const disabledAll = projectCommandPlaneTargets({});
  const museOff = disabledAll.find(t => t.name === 'muse');
  assert.equal(museOff.gate_on, false);
  assert.equal(museOff.dispatch_target, false);
  assert.equal(museOff.dispatch_label, 'no (gated_off)');
  assert.equal(museOff.availability, 'unavailable');

  const geminiMissingKey = projectCommandPlaneTargets({ GEMINI_ENABLED: '1' }).find(t => t.name === 'gemini');
  assert.equal(geminiMissingKey.gate_on, false);
  assert.equal(geminiMissingKey.dispatch_target, false);
  assert.equal(geminiMissingKey.dispatch_label, 'no (gated_off)');
  assert.equal(geminiMissingKey.availability, 'unavailable');

  const geminiReady = projectCommandPlaneTargets({ GEMINI_ENABLED: '1', GEMINI_API_KEY: 'fixture-key' }).find(t => t.name === 'gemini');
  assert.equal(geminiReady.gate_on, true);
  assert.equal(geminiReady.dispatch_target, true);
  assert.equal(geminiReady.dispatch_label, 'yes');
  assert.equal(geminiReady.availability, 'available');

  const allOffText = buildTelegramAgentsAllReply({ env: {} });
  assert.match(allOffText, /\binstinct\b[^\n]*dispatch:no \(gated_off\)[^\n]*status:unavailable/);
  assert.match(allOffText, /\bgemini\b[^\n]*dispatch:no \(gated_off\)[^\n]*status:unavailable/);

  const instinctOffCard = buildTelegramAgentCardReply('instinct', { env: {} });
  assert.match(instinctOffCard, /Dispatch target: no \(gated_off\)/);
  assert.match(instinctOffCard, /Availability: unavailable/);

  const instinctOnCard = buildTelegramAgentCardReply('instinct', { env: { INSTINCT_ENABLED: '1' } });
  assert.match(instinctOnCard, /Dispatch target: yes/);
  assert.match(instinctOnCard, /Availability: available/);
});
