// Deterministic Telegram command plane projected from registry/agents.json
// and src/ecosystem-lanes.mjs. Zero LLM calls, zero network fetches, zero
// secret values. Chat commands inspect truth and route deterministically;
// they never enable agents or leak unknown slash commands to LLM Mesh.

import agentsRegistry from '../registry/agents.json' with { type: 'json' };
import { VALID_TARGET_AGENTS } from './cloud-executor.mjs';
import {
  CONSENSUS_MODES,
  DUAL_CONSENSUS_GATE_ENV,
  consensusDisplayName,
  consensusParticipants,
  isConsensusModeEnabled,
  isDualConsensusEnabled,
} from './dual-consensus.mjs';
import { ECOSYSTEM_LANES, PROOF, laneFor } from './ecosystem-lanes.mjs';
import { inboxModeMap } from './ingress-helpers.mjs';
import { workerVersionMetadata } from './reply-delivery.mjs';
import { isScopedTokensStrict, purposeTokenStatus } from './scoped-tokens.mjs';
import { isMediaGenEnabled, mediaGenReply } from './telegram-media-gen.mjs';
import { planSmartTaskRoute } from './smart-task-router.mjs';
import { verifyPhysicsConsistency } from './cloud-executor.mjs';
import { guardMedicalResponse } from './domain-reasoning.mjs';
import { resolveTelegramPrivacyCommandSync } from './telegram-privacy-commands.mjs';
import { buildWorldClock, resolvePublicApiCommandSync } from './public-apis-toolkit.mjs';
import { resolveTelegramReminderCommandSync } from './telegram-reminders.mjs';
import { resolveTelegramStickerCommandSync } from './telegram-stickers.mjs';
import {
  BOTH_AGENTS,
  STAGED_ENABLEMENT_ORDER,
  TELEGRAM_AGENTS,
  commandSuffixAllowed,
  isTelegramAgentEnabled,
  telegramAgentStatus,
} from './telegram-agents.mjs';
export { STAGED_ENABLEMENT_ORDER };

export const AGENT_ALIASES = Object.freeze({
  deepseek: 'dsh',
  claude: 'claude-code',
  doc: 'file',
});

export const LOCAL_HARNESS_COMMANDS = Object.freeze({
  dsh: Object.freeze({ targetAgent: 'dsh', gate: 'DSH_ENABLED', command: 'dsh' }),
  deepseek: Object.freeze({ targetAgent: 'dsh', gate: 'DSH_ENABLED', command: 'deepseek' }),
  claude: Object.freeze({ targetAgent: 'claude-code', gate: 'CLAUDE_CODE_ENABLED', command: 'claude' }),
  'claude-code': Object.freeze({ targetAgent: 'claude-code', gate: 'CLAUDE_CODE_ENABLED', command: 'claude-code' }),
  goose: Object.freeze({ targetAgent: 'goose', gate: 'GOOSE_ENABLED', command: 'goose' }),
  codex: Object.freeze({ targetAgent: 'codex', gate: 'CODEX_ENABLED', modelCeiling: 'gpt-6-luna low', command: 'codex' }),
  opencode: Object.freeze({ targetAgent: 'opencode', gate: 'OPENCODE_ENABLED', defaultModel: 'opencode/deepseek-v4.1-flash-free', costTier: 'free', command: 'opencode' }),
  openbot: Object.freeze({ targetAgent: 'openbot', gate: 'OPENBOT_ENABLED', costTier: 'free', command: 'openbot' }),
  freefall: Object.freeze({ targetAgent: 'freefall', gate: 'FREEFALL_ENABLED', altGate: 'BRIDGE_ALLOW_FREEFALL_OBSERVE', readOnly: true, command: 'freefall' }),
});

export const HARD_PROBLEM_VERIFIERS = Object.freeze({
  verifyPhysicsConsistency,
  guardMedicalResponse,
});

export function isLocalHarnessEnabled(targetAgent, env = {}) {
  if (env?.LOCAL_AGENT_EXEC_ENABLED === '1') return true;
  const entry = Object.values(LOCAL_HARNESS_COMMANDS).find(h => h.targetAgent === targetAgent);
  return Boolean(entry && (env?.[entry.gate] === '1' || (entry.altGate && env?.[entry.altGate] === '1')));
}

export function parseLocalHarnessCommand(text, expectedBotUsername) {
  const normalized = normalizeCmdText(text);
  const match = normalized.match(/^\/([a-z0-9_-]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (!match || !commandSuffixAllowed(match[2], expectedBotUsername)) return null;
  const cmd = match[1].toLowerCase();
  const entry = LOCAL_HARNESS_COMMANDS[cmd];
  if (!entry) return null;
  return { ...entry, command: cmd, task: String(match[3] ?? '').trim() };
}

export const GATE_CONSTANTS = Object.freeze([
  'MUSE_ENABLED',
  'INSTINCT_ENABLED',
  'DOT_ENABLED',
  'CHATGPT_ENABLED',
  DUAL_CONSENSUS_GATE_ENV,
  'DOT_CONSENSUS_ENABLED',
  'CHATGPT_CONSENSUS_ENABLED',
]);


const EXTERNAL_DISPLAY_NAMES = Object.freeze({
  copilot: 'Copilot',
  openclaw: 'OpenClaw',
  'antigravity-local': 'Antigravity Local',
  'muse-coordinator': 'Muse Coordinator',
  'google-search': 'Google Search',
  'meta-social': 'Meta Social',
});

const SYSTEM_COMMANDS = Object.freeze({
  start: 'system:onboarding',
  help: 'system:help',
  demo: 'system:demo',
  'مساعدة': 'system:help',
  agents: 'system:agents',
  agent: 'system:agent_card',
  enable: 'system:enable_status',
  status: 'system:status',
  time: 'system:time',
  fx: 'system:public_api_fx',
  weather: 'system:public_api_weather',
  define: 'system:public_api_define',
  paper: 'system:public_api_paper',
  holiday: 'system:public_api_holiday',
  nasa: 'system:public_api_nasa',
  apod: 'system:public_api_nasa',
  country: 'system:public_api_country',
  chem: 'system:public_api_chem',
  pubchem: 'system:public_api_chem',
  arxiv: 'system:public_api_arxiv',
  hn: 'system:public_api_hn',
  hackernews: 'system:public_api_hn',
  wiki: 'system:public_api_wiki',
  wikipedia: 'system:public_api_wiki',
  remind: 'system:remind',
  reminders: 'system:reminders',
  sticker: 'system:sticker',
  interests: 'system:interests',
  preferences: 'system:preferences',
  recommend: 'system:recommend',
  mute: 'system:mute',
  plan: 'system:plan',
  schedule: 'system:schedule',
  image: 'system:image',
  draw: 'system:image',
  img: 'system:image',
  video: 'system:video',
  voice: 'system:voice',
  tts: 'system:voice',
  say: 'system:voice',
  council: 'system:council',
  gemini: 'system:gemini',
  antigravity: 'system:antigravity',
  chatgpt: 'system:chatgpt',
  gpt: 'system:chatgpt',
  groq: 'system:groq',
  cohere: 'system:cohere',
  zai: 'system:zai',
  gif: 'system:gif',
  animate: 'system:gif',
  pdf: 'system:pdf',
  html: 'system:html',
  plans: 'system:plans',
  study: 'system:study',
  profile: 'system:profile',
  remember: 'system:remember',
  memory: 'system:privacy_memory',
  mydata: 'system:privacy_data',
  route: 'system:route_plan',
});

export const KNOWN_TELEGRAM_COMMANDS = Object.freeze(Object.fromEntries([
  ...Object.entries(SYSTEM_COMMANDS).map(([cmd, target]) => [cmd, Object.freeze({ category: 'system', target })]),
  ...Object.keys(TELEGRAM_AGENTS).map(cmd => [cmd, Object.freeze({ category: 'registry_agent', target: cmd })]),
  ['both', Object.freeze({ category: 'consensus', target: BOTH_AGENTS.join('+') })],
  ...Object.entries(CONSENSUS_MODES).map(([cmd, agents]) => [cmd, Object.freeze({ category: 'consensus', target: agents.join('+') })]),
  ...Object.keys(inboxModeMap).map(cmd => [cmd, Object.freeze({ category: 'task_mode', target: inboxModeMap[cmd] })]),
]));

const AGENTS_ALL_PAGE_SIZE = 25;

function normalizeCmdText(text) {
  return String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trimStart()
    .replace(/^\uFF0F/, '/');
}

function commandLabelForRegistryAgent(entry) {
  if (TELEGRAM_AGENTS[entry.name]) return `/${TELEGRAM_AGENTS[entry.name].command}`;
  if (entry.name === 'chatgpt') return 'consensus-only (/quad)';
  if (entry.name === 'dsh') return 'daemon (alias: deepseek)';
  if (entry.name === 'auto') return 'default task route';
  if (entry.name === 'llm-mesh') return 'default cloud mesh';
  if (entry.name === 'multimodal') return 'default media route';
  if (entry.plane === 'local') return 'daemon target';
  if (entry.channels?.includes('github-actions')) return 'runner target';
  return 'mesh/cloud target';
}

function computeGateInfo(name, entry, lane, env = {}) {
  // Cloud targets: gemini, antigravity-cloud, multimodal are gate_on when
  // GEMINI_API_KEY or AI is set
  const cloudTargets = ['gemini', 'gemini-api', 'antigravity-cloud', 'multimodal'];
  if (cloudTargets.includes(name)) {
    const gate_on = Boolean(env.GEMINI_API_KEY?.trim() || env.AI);
    const gate = gate_on ? 'GEMINI_API_KEY+AI' : 'no-gate';
    return { gate, gate_on };
  }

  // workers-ai is gate_on when AI binding is present
  if (name === 'workers-ai') {
    return { gate: 'AI_BINDING', gate_on: Boolean(env.AI) };
  }

  // auto and llm-mesh: gate_on when any cloud key or keyless flags are set
  if (name === 'auto' || name === 'llm-mesh') {
    const hasKey = Boolean(env.GEMINI_API_KEY || env.GROQ_API_KEY || env.COHERE_API_KEY || env.ZAI_API_KEY);
    const hasAI = Boolean(env.AI);
    const ovhEnabled = env.ENABLE_OVHCLOUD_KEYLESS === '1';
    const llm7Enabled = env.ENABLE_LLM7_KEYLESS === '1';
    const gate_on = hasKey || hasAI || ovhEnabled || llm7Enabled;
    const gate = gate_on ? 'GEMINI_KEY+GROQ_KEY+COHERE_KEY+ZAI_KEY+AI+OVH_KEYLESS+LLM7_KEYLESS' : 'no-gate';
    return { gate, gate_on };
  }

  // chatgpt: honest availability
  // gate_on when GROQ_API_KEY or ENABLE_OVHCLOUD_KEYLESS === '1' (for live $0 openai/gpt-oss-120b fallback),
  // or external consensus when CHATGPT_ENABLED === '1' && CHATGPT_CONSENSUS_ENABLED === '1'
  if (name === 'chatgpt') {
    const hasFallbackKey = Boolean(env.GROQ_API_KEY || env.ENABLE_OVHCLOUD_KEYLESS === '1');
    const consensusOn = env.CHATGPT_ENABLED === '1' && env.CHATGPT_CONSENSUS_ENABLED === '1';
    const gate_on = hasFallbackKey || consensusOn;
    const gate = gate_on ? (hasFallbackKey ? 'GROQ_API_KEY+OVHCLOUD_KEYLESS' : 'CHATGPT_ENABLED+CHATGPT_CONSENSUS_ENABLED') : 'no-gate';
    return { gate, gate_on };
  }

  // Default gate computation from entry/lane/env
  const gateEnv = entry?.enable_env ?? lane?.gate_env ?? null;
  const altGateEnv = entry?.alt_enable_env ?? null;
  const secrets = entry?.secret_env_names ?? [];
  const hasSecret = secrets.length === 0 || secrets.some(k => typeof env[k] === 'string' && env[k].trim().length > 0);
  if (gateEnv) {
    const gateOn = env[gateEnv] === '1' || (altGateEnv ? env[altGateEnv] === '1' : false);
    const gateName = altGateEnv ? `${gateEnv}|${altGateEnv}` : gateEnv;
    if (secrets.length > 0) {
      return { gate: `${gateName}+${secrets.join('+')}`, gate_on: gateOn && hasSecret };
    }
    return { gate: gateName, gate_on: gateOn };
  }
  if (secrets.length > 0) {
    return { gate: secrets.join('+'), gate_on: hasSecret };
  }
  return { gate: 'none', gate_on: false };
}

export function projectCommandPlaneTargets(env = {}) {
  const byName = new Map(agentsRegistry.agents.map(a => [a.name, a]));
  const rows = [];
  for (const name of VALID_TARGET_AGENTS) {
    const entry = byName.get(name);
    const lane = laneFor(name);
    const { gate, gate_on } = computeGateInfo(name, entry, lane, env);
    const isChatGpt = name === 'chatgpt';
    const proof = isChatGpt ? 'unproven (consensus-only)' : (lane?.proof ?? PROOF.UNPROVEN);
    const dispatchTarget = !isChatGpt && gate_on;
    const dispatchLabel = isChatGpt
      ? 'no (consensus-only)'
      : gate_on
        ? 'yes'
        : 'no (gated_off)';
    const availability = isChatGpt
      ? (gate_on ? 'consensus-only' : 'unavailable (gated_off)')
      : (gate_on ? 'available' : 'unavailable');
    rows.push(Object.freeze({
      name,
      display_name: entry?.display_name ?? name,
      plane: entry?.plane ?? lane?.plane ?? 'cloud',
      source: 'registry',
      command: commandLabelForRegistryAgent(entry ?? { name, plane: 'cloud', channels: ['worker'] }),
      gate,
      gate_on,
      proof,
      dispatch_target: dispatchTarget,
      dispatch_label: dispatchLabel,
      availability,
      channel: entry?.channels?.join('+') || lane?.channel || 'worker',
      fallback: entry?.fallback ?? false,
      independence_group: entry?.independence_group ?? name,
      aliases: Object.freeze(Object.entries(AGENT_ALIASES).filter(([, target]) => target === name).map(([alias]) => alias)),
    }));
  }
  for (const lane of ECOSYSTEM_LANES.filter(l => l.dispatch_target === false)) {
    const { gate, gate_on } = computeGateInfo(lane.entity, null, lane, env);
    rows.push(Object.freeze({
      name: lane.entity,
      display_name: EXTERNAL_DISPLAY_NAMES[lane.entity] ?? lane.entity,
      plane: lane.plane,
      source: 'external_lane',
      command: 'external-only (no /cmd)',
      gate,
      gate_on,
      proof: lane.proof,
      dispatch_target: false,
      dispatch_label: 'no',
      availability: 'external-only',
      channel: lane.channel,
      fallback: false,
      independence_group: lane.entity,
      aliases: Object.freeze([]),
    }));
  }
  return Object.freeze(rows);
}

export function resolveCommandPlaneTarget(rawName, env = {}) {
  const cleaned = String(rawName ?? '').trim().replace(/^[/ @]+/, '').toLowerCase().replace(/[\s_]+/g, '-');
  if (!cleaned) return null;
  const canonical = AGENT_ALIASES[cleaned] ?? cleaned;
  const target = projectCommandPlaneTargets(env).find(t => t.name === canonical);
  if (!target) return null;
  return { target, resolvedFromAlias: canonical !== cleaned ? cleaned : null };
}

export function buildTelegramHelpReply({ arabic = false, isOwner = true, env = {} } = {}) {
  const localEnabled = env?.LOCAL_AGENT_EXEC_ENABLED === '1';
  if (!isOwner) {
    if (arabic) {
      return [
        'ما يمكنك فعله هنا (24/7 على السحابة):',
        '• اسأل أي سؤال أو أرسل صوراً/فيديو/صوت/PDF/روابط لتحليلها.',
        '• النماذج المباشرة: /gemini · /chatgpt · /council · /deep',
        '• الإنشاء والوسائط: /draw · /sticker · /gif · /voice · /html · /pdf',
        '• الذاكرة والدراسة والجدولة: /profile · /remember · /plans · /study · /remind · /reminders',
        '• أدوات مجانية ($0): /weather · /fx · /define · /paper · /holiday · /nasa · /country · /demo',
        '• الخصوصية: /memory on|off · /mydata export|delete',
      ].join('\n');
    }
    return [
      'What you can do here (24/7 Cloud):',
      '• Ask anything or send photos, videos, voice, PDFs, or public links to analyze.',
      '• Direct models: /gemini · /chatgpt · /council · /deep',
      '• Create & media: /draw · /sticker · /gif · /voice · /html · /pdf',
      '• Memory, study & scheduling: /profile · /remember · /plans · /study · /remind · /reminders',
      '• Free $0 tools: /weather · /fx · /define · /paper · /holiday · /nasa · /country · /demo',
      '• Privacy: /memory on|off · /mydata export|delete',
    ].join('\n');
  }
  const fileLineAr = localEnabled
    ? '/file · /doc <اسم أو وصف> — إنشاء وإرفاق ملف فعلي 24/7 (Cloud Edge + المنفذ المحلي)'
    : '/file · /doc <اسم أو وصف> — إنشاء وإرفاق ملف 24/7 عبر Cloud Edge (+ المنفذ المحلي عند التفعيل)';
  const fileLineEn = localEnabled
    ? '/file · /doc <name_or_spec> — 24/7 Cloud Edge + Local real file creation and attachment'
    : '/file · /doc <name_or_spec> — 24/7 Cloud Edge + Local (when local executor is enabled) file creation';
  if (arabic) {
    return [
      'أوامر الـ bridge (Tier-0، للمالك بس):',
      '/help — المساعدة دي',
      '/agents — ملخص كل الوكلاء (42 هدف مسجل + المسارات الخارجية)',
      '/agents all [page] — الجدول الكامل لكل الأهداف والـ gates',
      '/agent <name> — بطاقة الحقيقة لأي وكيل (يدعم alias: deepseek -> dsh)',
      '/enable status — أسماء الـ gates والحالة والترتيب المرحلي (أوامر الشات لا تفعّل الوكلاء)',
      '/status — حالة البوابات والنسخة والـ daemons والـ quota (بدون أسرار)',
      '/time — الوقت الحالي (القاهرة + UTC + الرياض + لندن + نيويورك + طوكيو)',
      '/weather · /fx · /define · /paper · /holiday — أدوات APIs عامة مجانية بدون مفاتيح',
      '/remind · /reminders · /sticker — التذكيرات (EN/AR) وتوليد استيكر SVG 512x512',
      '/image · /draw · /img <وصف> — توليد صور مجانية ($0) · /voice · /tts · /say <نص> — رسالة صوتية',
      '/council <سؤال> — استشارة Cloud Council ($0) · /profile · /remember <معلومة>',
      fileLineAr,
      '/muse <مهمة> · /instinct <مهمة> · /dot <مهمة> — توجيه مباشر لوكيل مسمّى (لازم يكون مفعّل، وبدون بديل)',
      '/both <سؤال> · /dual <سؤال> · /trio <سؤال> · /quad <سؤال> — أوضاع الإجماع (لازم تكون مفعّلة)',
      '/start · /interests · /preferences · /recommend · /mute <topic> · /plan <task>',
      '/code · /research · /deep · /review · /ops <task> — توجيه مهام محدد النوع',
      'أي حاجة تانية بتروح للمسار العادي زي ما هي. الميديا: لحد 19.5MiB قراءة مباشرة، 19.5-100MiB بتتخزن كمرجع queued_unread، وأكبر من 100MiB بتترفض صراحة.',
    ].join('\n');
  }
  return [
    'Bridge commands (Tier-0, owner-only):',
    '/help — this help',
    '/agents — grouped summary of all 42 registry targets + external lanes',
    '/agents all [page] — full list of all targets, gates, proof status, and channels',
    '/agent <name> — truth card for any target (supports alias deepseek -> dsh)',
    '/enable status — exact gate names, states, staged order (chat never enables agents)',
    '/status — worker build, gate status, daemons, quota summary (no secrets)',
    '/time — current time (Cairo + UTC + Riyadh + London + New York + Tokyo)',
    '/weather · /fx · /define · /paper · /holiday — zero-key public API toolkit',
    '/remind · /reminders · /sticker — EN/AR reminders and 512x512 SVG stickers',
    '/image · /draw · /img <prompt> — $0 image generation · /voice · /tts · /say <text> — voice note synthesis',
    '/council <question> — multi-provider $0 Cloud Council · /profile · /remember <note>',
    fileLineEn,
    '/muse <task> · /instinct <task> · /dot <task> — direct routing to a named agent (must be enabled, no substitute)',
    '/both <question> · /dual <question> · /trio <question> · /quad <question> — consensus modes (must be enabled)',
    '/start · /interests · /preferences · /recommend · /mute <topic> · /plan <task>',
    '/code · /research · /deep · /review · /ops <task> — typed task prefixes',
    'Anything else goes through normal dispatch unchanged. Media: up to 19.5MiB read directly, 19.5-100MiB queued as a queued_unread reference, over 100MiB refused explicitly.',
  ].join('\n');
}

export function buildTelegramAgentsSummaryReply({ env = {}, doStatus = null, daemonsConnected = null } = {}) {
  const lines = telegramAgentStatus(env).map(a => `${a.command} ${a.display_name}: ${a.enabled ? 'enabled' : 'disabled'}`);
  lines.push(`/both Muse+Instinct consensus: ${isDualConsensusEnabled(env) ? 'enabled' : 'disabled'}`);
  lines.push(`/trio Muse+Instinct+dot consensus: ${isConsensusModeEnabled('trio', env) ? 'enabled' : 'disabled'}`);
  lines.push(`/quad Muse+Instinct+dot+ChatGPT consensus: ${isConsensusModeEnabled('quad', env) ? 'enabled' : 'disabled'}`);
  const all = projectCommandPlaneTargets(env);
  const byPlane = {};
  for (const t of all) (byPlane[t.plane] ??= []).push(t.name);
  const connected = typeof daemonsConnected === 'number'
    ? daemonsConnected
    : (typeof doStatus?.daemons_connected === 'number' ? doStatus.daemons_connected : null);
  const museState = env?.MUSE_ENABLED === '1' ? 'enabled' : 'paused_by_owner';
  lines.push('');
  const registryCount = all.filter(t => t.source === 'registry').length;
  lines.push(`Registry & lanes (${all.length} total: ${registryCount} registry + ${all.length - registryCount} external):`);
  lines.push(`- Trio (${byPlane.trio.length}): muse, instinct, dot, chatgpt (consensus-only/unproven)`);
  lines.push(`- Local (${byPlane.local.length}): ${byPlane.local.join(', ')} (alias: deepseek -> dsh)`);
  lines.push(`- Cloud (${byPlane.cloud.length}): ${byPlane.cloud.join(', ')}`);
  lines.push(`- Providers (${byPlane.provider.length}): workers-ai, gemini, gemini-api, multimodal + ${byPlane.provider.length - 4} mesh providers`);
  lines.push(`- External (${byPlane.external.length}, dispatch=no): ${byPlane.external.join(', ')}`);
  lines.push('');
  lines.push('Runtime truth:');
  lines.push(`- paused_by_owner (muse): ${museState}`);
  lines.push('- temp_mic_locked (hex): voice capture locked on local host');
  lines.push(`- cloud-ready $0: workers-ai, gemini, open-meteo, open.er-api.com, openalex, dictionaryapi, date.nager.at`);
  const liveFleet = [];
  if (env?.GEMINI_API_KEY) liveFleet.push('Gemini 3.x / Antigravity Cloud (/gemini)');
  if (env?.GROQ_API_KEY || env?.ENABLE_OVHCLOUD_KEYLESS === '1') liveFleet.push('GPT-OSS-120B (/chatgpt)');
  if (env?.GROQ_API_KEY) liveFleet.push('Groq (/groq)');
  if (env?.COHERE_API_KEY) liveFleet.push('Cohere (/cohere)');
  if (env?.ZAI_API_KEY) liveFleet.push('Z.AI (/zai)');
  if (env?.AI) liveFleet.push('Workers AI');
  lines.push(`- Live 24/7 Cloud Fleet: ${liveFleet.length ? liveFleet.join(', ') : 'configure cloud keys'}`);
  lines.push('- local boosts ($0): dsh, claude-code, goose, opencode (opencode/deepseek-v4.1-flash-free), openbot, freefall (read-only)');
  const laptopOnlineLabel = connected === null ? 'unknown (no DO status)' : connected > 0 ? `yes (${connected} daemon${connected === 1 ? '' : 's'})` : 'no (cloud-only)';
  const mediaGenLabel = isMediaGenEnabled(env) ? 'on' : 'gated_off';
  const fileModeLabel = env?.LOCAL_AGENT_EXEC_ENABLED === '1' && connected > 0 ? 'local-daemon' : 'cloud-edge';
  lines.push(`- laptop-online: ${laptopOnlineLabel}`);
  lines.push(`Capabilities: /deep, /research, /council | /gemini, /chatgpt, /groq, /cohere, /zai | /image (/draw, /img) [${mediaGenLabel}] | /gif (/animate), /video | /html, /pdf, /file (/doc) [${fileModeLabel}] | /voice (/tts, /say) | /plans, /study, /profile, /remember | 19.5 MiB media analysis | laptop-online: ${laptopOnlineLabel}`);
  lines.push('Commands: /agents all [page] | /agent <name> | /enable status');
  return `Bridge agents:\n${lines.join('\n')}`;
}

function formatAgentRow(target, index) {
  const aliasNote = target.aliases.length ? ` (alias:${target.aliases.join(',')})` : '';
  return `${index}. ${target.name}${aliasNote} | cmd:${target.command} | gate:${target.gate}=${target.gate_on ? 'on' : 'off'} | proof:${target.proof} | dispatch:${target.dispatch_label} | status:${target.availability} | ch:${target.channel}`;
}

export function buildTelegramAgentsAllReply({ env = {}, page = null } = {}) {
  const all = projectCommandPlaneTargets(env);
  const totalPages = Math.max(1, Math.ceil(all.length / AGENTS_ALL_PAGE_SIZE));
  if (page !== null && page !== undefined && String(page).trim() !== '') {
    const pageNum = Number(page);
    if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > totalPages) {
      return `Page ${page} out of range (valid: 1-${totalPages}, or /agents all for all ${all.length} targets).`;
    }
    const start = (pageNum - 1) * AGENTS_ALL_PAGE_SIZE;
    const slice = all.slice(start, start + AGENTS_ALL_PAGE_SIZE);
    const rows = slice.map((t, i) => formatAgentRow(t, start + i + 1));
    return [
      `Registry & external lanes — Page ${pageNum}/${totalPages} (${start + 1}-${start + slice.length} of ${all.length}):`,
      'Alias: deepseek -> dsh | ChatGPT: consensus-only/unproven',
      ...rows,
      pageNum < totalPages ? `Next: /agents all ${pageNum + 1}` : 'End of list. Inspect any target with /agent <name>.',
    ].join('\n');
  }
  const rows = all.map((t, i) => formatAgentRow(t, i + 1));
  const registryCount = all.filter(t => t.source === 'registry').length;
  return [
    `All registry targets & external lanes (${all.length} total: ${registryCount} registry + ${all.length - registryCount} external):`,
    'Alias: deepseek -> dsh | ChatGPT: consensus-only/unproven',
    ...rows,
    `Paginate: /agents all 1..${totalPages} | Inspect: /agent <name> | Gates: /enable status`,
  ].join('\n');
}

export function buildTelegramAgentCardReply(rawName, { env = {} } = {}) {
  const query = String(rawName ?? '').trim();
  const registryCount = agentsRegistry.agents.length;
  const externalCount = ECOSYSTEM_LANES.filter(l => l.dispatch_target === false).length;
  if (!query) {
    return [
      'Usage: /agent <name>',
      `Inspect any of the ${registryCount} registry targets or ${externalCount} external lanes (for example: /agent muse, /agent dsh, /agent deepseek, /agent chatgpt, /agent copilot).`,
      'Use /agents all to list all targets.',
    ].join('\n');
  }
  const resolved = resolveCommandPlaneTarget(query, env);
  if (!resolved) {
    return `Unknown agent "${query}". Use /agents all to list all ${registryCount} registry targets + ${externalCount} external lanes (alias: deepseek -> dsh).`;
  }
  const { target, resolvedFromAlias } = resolved;
  const lines = [
    `Agent: ${target.name} (${target.display_name})`,
    ...(resolvedFromAlias ? [`Alias: ${resolvedFromAlias} -> ${target.name} (canonical target)`] : []),
    `Plane: ${target.plane} (${target.source})`,
    `Command: ${target.command}`,
    `Gate: ${target.gate} (${target.gate_on ? 'on' : 'off'})`,
    `Proof status: ${target.proof}`,
    `Dispatch target: ${target.dispatch_label}`,
    `Availability: ${target.availability}`,
    `Fallback: ${target.fallback}`,
    `Channel: ${target.channel}`,
    `Independence group: ${target.independence_group}`,
    'Note: Chat commands do NOT enable agents; operator deploy + env configuration required (/enable status).',
  ];
  return lines.join('\n');
}

export function buildTelegramEnableStatusReply({ env = {}, attemptedArg = null } = {}) {
  const lines = [];
  if (attemptedArg && String(attemptedArg).trim().toLowerCase() !== 'status') {
    lines.push(`Chat commands do NOT enable or disable agents (nothing changed for "${String(attemptedArg).trim()}").`);
  }
  lines.push('Agent & consensus gate status (exact "1" required, default off):');
  for (const gate of GATE_CONSTANTS) {
    const val = env?.[gate] === '1' ? '1 (enabled)' : 'off';
    const note = gate === 'CHATGPT_ENABLED' ? ' [consensus-only; no /chatgpt command]' : '';
    lines.push(`- ${gate}: ${val}${note}`);
  }
  lines.push('');
  lines.push('Staged enablement order:');
  for (const step of STAGED_ENABLEMENT_ORDER) {
    lines.push(`${step.stage}. ${step.gate}=1 -> ${step.command} (${step.requirement})`);
  }
  lines.push('');
  lines.push('Important: Chat commands in Telegram do NOT enable agents. Only an operator deploy with exact "1" Worker env/secrets after live round-trip proof changes gate state.');
  return lines.join('\n');
}

export function buildTelegramStatusReply({ env = {}, doStatus = null, arabic = false } = {}) {
  const gateLines = telegramAgentStatus(env).map(a => `${a.command} ${a.display_name}: ${a.enabled ? 'enabled' : 'disabled'}`);
  const ver = workerVersionMetadata(env);
  const versionStr = ver?.id
    ? `${ver.id}${ver.tag ? ` (${ver.tag})` : ''}${ver.timestamp ? ` @ ${ver.timestamp}` : ''}`
    : 'unreported (local/test)';
  const consensusStr = `/both=${isDualConsensusEnabled(env) ? 'on' : 'off'}, /trio=${isConsensusModeEnabled('trio', env) ? 'on' : 'off'}, /quad=${isConsensusModeEnabled('quad', env) ? 'on' : 'off'}`;
  const daemonsStr = typeof doStatus?.daemons_connected === 'number' ? String(doStatus.daemons_connected) : 'unavailable';
  const controlStr = doStatus?.control_mode ?? 'unavailable';
  const jobsStr = doStatus?.jobs ? `${JSON.stringify(doStatus.jobs)} (dead_letter=${doStatus.dead_letter ?? 0})` : 'unavailable';
  const qm = doStatus?.quota_metering;
  const quotaStr = qm?.totals_since_boot
    ? `boot(read=${qm.totals_since_boot.rows_read ?? 0}, write=${qm.totals_since_boot.rows_written ?? 0}), utc_today(read=${qm.totals_utc_today?.rows_read ?? 0}, write=${qm.totals_utc_today?.rows_written ?? 0})`
    : 'unavailable without DO state';
  const tokens = purposeTokenStatus(env);
  const dedicatedCount = tokens.filter(t => t.configured).length;
  const clashCount = tokens.filter(t => t.configured && !t.distinct).length;
  const authStr = `${dedicatedCount}/${tokens.length} dedicated, strict=${isScopedTokensStrict(env) ? 'on' : 'off'}${clashCount ? `, clashes=${clashCount}` : ''}`;

  if (arabic) {
    return [
      'حالة بوابات الوكلاء (Tier-0):',
      ...gateLines,
      `الإجماع: ${consensusStr}`,
      `Worker build: ${versionStr}`,
      `Control mode: ${controlStr} | Daemons connected: ${daemonsStr}`,
      `Jobs: ${jobsStr}`,
      `Quota: ${quotaStr}`,
      `Scoped auth: ${authStr}`,
      'أي مهمة حقيقية بتروح للمسار العادي؛ الرد ده من الـ bridge نفسه ومش بيستخدم أي أدوات.',
    ].join('\n');
  }
  return [
    'Agent gate status (Tier-0):',
    ...gateLines,
    `Consensus modes: ${consensusStr}`,
    `Worker build: ${versionStr}`,
    `Control mode: ${controlStr} | Daemons connected: ${daemonsStr}`,
    `Jobs: ${jobsStr}`,
    `Quota: ${quotaStr}`,
    `Scoped auth: ${authStr}`,
    'Real tasks go through normal dispatch; this reply is the bridge itself and uses no tools.',
  ].join('\n');
}

export function buildTelegramTimeReply({ now = Date.now(), arabic = false } = {}) {
  const clock = buildWorldClock({ now });
  const cairo = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo', dateStyle: 'full', timeStyle: 'medium', hour12: false,
  }).format(new Date(now));
  const extra = clock.entries
    .filter(e => e.id !== 'cairo' && e.id !== 'utc')
    .map(e => `${arabic ? e.labelAr : e.labelEn}: ${e.formatted}`)
    .join(' · ');
  return arabic
    ? `الوقت دلوقتي — القاهرة: ${cairo} (Africa/Cairo) · UTC: ${clock.iso}\n${extra}`
    : `Current time — Cairo: ${cairo} (Africa/Cairo) · UTC: ${clock.iso}\n${extra}`;
}

import { parseFileCreationRequest } from './telegram-artifacts.mjs';

export const DIRECT_CLOUD_COMMANDS = Object.freeze({
  gemini: Object.freeze({ targetAgent: 'antigravity-cloud', command: 'gemini' }),
  antigravity: Object.freeze({ targetAgent: 'antigravity-cloud', command: 'antigravity' }),
  chatgpt: Object.freeze({ targetAgent: 'chatgpt-cloud', command: 'chatgpt' }),
  gpt: Object.freeze({ targetAgent: 'chatgpt-cloud', command: 'gpt' }),
  groq: Object.freeze({ targetAgent: 'groq', command: 'groq' }),
  cohere: Object.freeze({ targetAgent: 'cohere', command: 'cohere' }),
  zai: Object.freeze({ targetAgent: 'zai', command: 'zai' }),
});

export function parseDirectCloudCommand(text, expectedBotUsername) {
  const normalized = normalizeCmdText(text);
  const match = normalized.match(/^\/([a-z0-9_-]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (!match || !commandSuffixAllowed(match[2], expectedBotUsername)) return null;
  const cmd = match[1].toLowerCase();
  const entry = DIRECT_CLOUD_COMMANDS[cmd];
  if (!entry) return null;
  return { ...entry, command: cmd, task: String(match[3] ?? '').trim() };
}

export function resolveTelegramDispatchRoute({ effectiveText, env = {}, mediaType = 'text', isOwner = false, genResult = null, understood = {}, modeResolution = {}, isExplicitLocal = false, daemonsConnected = 0, allowOfflineCloudFallback = false } = {}) {
  const isMultimodal = mediaType !== 'text';
  const directCloud = !isMultimodal ? parseDirectCloudCommand(effectiveText, env.TELEGRAM_BOT_USERNAME) : null;
  const localHarness = isOwner && !isMultimodal && !directCloud ? parseLocalHarnessCommand(effectiveText, env.TELEGRAM_BOT_USERNAME) : null;
  const fileReq = isOwner && !isMultimodal && !localHarness && !directCloud ? parseFileCreationRequest(effectiveText, env.TELEGRAM_BOT_USERNAME) : null;
  const isLocalVideo = Boolean(genResult?.routeToLocalVideo);
  const offlineLocalHarnessFallback = localHarness && daemonsConnected === 0 && allowOfflineCloudFallback === true
    ? localHarness.targetAgent
    : null;
  const isExplicitLocalTask = Boolean(!directCloud && ((localHarness && !offlineLocalHarnessFallback) || isLocalVideo || (fileReq && env.LOCAL_AGENT_EXEC_ENABLED === '1' && daemonsConnected > 0) || (isExplicitLocal && !offlineLocalHarnessFallback)));
  const referenceQueuedForDaemon = Boolean(isOwner && understood.media_reference_queued && understood.media_oversized);
  const executionPlane = (isExplicitLocalTask || referenceQueuedForDaemon) ? 'local-daemon' : 'cloudflare-edge';
  const targetAgent = directCloud
    ? directCloud.targetAgent
    : offlineLocalHarnessFallback
      ? 'llm-mesh'
      : localHarness
        ? localHarness.targetAgent
        : (referenceQueuedForDaemon || isExplicitLocalTask)
          ? 'auto'
          : (isMultimodal ? 'multimodal' : 'llm-mesh');
  const smartRoute = planSmartTaskRoute({
    text: effectiveText,
    mediaType,
    env,
    daemonsConnected,
    userContext: {
      is_owner: isOwner,
      is_guest: !isOwner,
      requested_target: targetAgent,
    },
  });
  const policyAllowed = Boolean(
    smartRoute
    && smartRoute.task_taxonomy?.policy_allowed !== false
    && (smartRoute.ok || smartRoute.reason === 'no_healthy_zero_cost_cloud_provider' || isExplicitLocalTask || referenceQueuedForDaemon),
  );
  const policyReason = policyAllowed
    ? null
    : (smartRoute?.task_taxonomy?.policy_reason || smartRoute?.reason || 'policy_denied');
  return {
    localHarness,
    fileReq,
    isLocalVideo,
    isExplicitLocalTask,
    referenceQueuedForDaemon,
    offlineLocalHarnessFallback,
    executionPlane,
    targetAgent,
    mode: localHarness ? 'code' : fileReq ? 'file' : isLocalVideo ? 'video' : modeResolution.mode,
    fallback: !(referenceQueuedForDaemon || (localHarness && !offlineLocalHarnessFallback)),
    smartRoute,
    policyAllowed,
    policyReason,
  };
}

export function resolveTelegramCommandPlane(text, { env = {}, isOwner = false, expectedBotUsername, arabic = false, doStatus = null, now = Date.now() } = {}) {
  const normalized = normalizeCmdText(text);
  const match = normalized.match(/^\/([^\s@]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  if (!commandSuffixAllowed(match[2], expectedBotUsername ?? env?.TELEGRAM_BOT_USERNAME)) return null;

  const cmd = match[1].toLowerCase();
  const arg = String(match[3] ?? '').trim();

  if (cmd === 'demo') {
    const demoText = arabic
      ? [
        'جولة سريعة مجانية بدون حساب (AI-Agent-Bridge /demo):',
        '1) تشغيل محلي خلال 60 ثانية بدون مفاتيح API: node examples/demo.mjs',
        '2) تذكيرات موثوقة مع مراجعة الحالات غير المحسومة: /remind in 30m <نص> · /reminders · /remind retry <id> · /remind cancel <id>',
        '3) أدوات حياة عامة ($0): /fx · /weather · /define · /paper · /holiday · /nasa · /country · /sticker',
        '4) خصوصية افتراضية للضيف (B25): لا حفظ تلقائي؛ تحكم كامل عبر /memory و/mydata export و/mydata delete',
        '5) تسليم المهام بين الوكلاء: ابدأ على أداة، انقطع عن الإنترنت، واستكمل بالترتيب بدون فقد أو تكرار.',
        '6) عمل 24/7 بدون لابتوب + تخصيص اختياري: يستمر عبر Cloudflare Edge حتى عند إغلاق جهازك، مع تخصيص اختياري عبر /interests و/preferences و/recommend و/mydata.',
      ].join('\n')
      : [
        'Zero-account interactive walkthrough (AI-Agent-Bridge /demo):',
        '1) 60-second local demo (no API keys): node examples/demo.mjs',
        '2) Reliable reminders with ambiguous-state review: /remind in 30m <text> · /reminders · /remind retry <id> · /remind cancel <id>',
        '3) Free public-API life tools ($0): /fx · /weather · /define · /paper · /holiday · /nasa · /country · /sticker',
        '4) Guest-first B25 privacy: zero auto-save by default; full control via /memory, /mydata export, and /mydata delete',
        '5) Multi-agent handoff: Hand off a task between AI tools. Go offline. Catch up in order.',
        '6) 24/7 laptop-off cloud + opt-in personalization: keeps running on Cloudflare Edge even when your laptop is closed; customize anytime via /interests, /preferences, /recommend, and /mydata.',
      ].join('\n');
    return { handled: true, command: 'demo', ok: true, text: demoText };
  }

  if (cmd === 'agents') {
    if (!isOwner) {
      return {
        handled: true,
        command: 'agents',
        text: arabic
          ? 'هذا الأمر مخصص لمالك البوت فقط. يمكنك إرسال سؤالك مباشرة أو طلب تلخيص رابط عام.'
          : 'Named agents are owner-only. You can ask a general question or summarize a public link directly. No task was dispatched.',
      };
    }
    const allMatch = arg.match(/^all(?:\s+(\S+))?$/i);
    if (allMatch) {
      return { handled: true, command: 'agents_all', text: buildTelegramAgentsAllReply({ env, page: allMatch[1] ?? null }) };
    }
    return { handled: true, command: 'agents', text: buildTelegramAgentsSummaryReply({ env, arabic, doStatus }) };
  }

  if (Object.hasOwn(DIRECT_CLOUD_COMMANDS, cmd)) {
    if (arg) return null; // Pass through to direct cloud dispatch.
    const labels = {
      gemini: ['الاستخدام: /gemini <سؤالك> — توجيه مباشر إلى Gemini 3.x / Antigravity Cloud.', 'Usage: /gemini <question> — direct route to Gemini 3.x / Antigravity Cloud.'],
      antigravity: ['الاستخدام: /antigravity <سؤالك> — توجيه مباشر إلى Antigravity Cloud.', 'Usage: /antigravity <question> — direct route to Antigravity Cloud.'],
      chatgpt: ['الاستخدام: /chatgpt <سؤالك> — توجيه مباشر إلى GPT-OSS-120B السحابي ($0).', 'Usage: /chatgpt <question> — direct route to cloud GPT-OSS-120B ($0).'],
      gpt: ['الاستخدام: /gpt <سؤالك> — توجيه مباشر إلى GPT-OSS-120B السحابي ($0).', 'Usage: /gpt <question> — direct route to cloud GPT-OSS-120B ($0).'],
      groq: ['الاستخدام: /groq <سؤالك> — توجيه مباشر إلى Groq السحابي.', 'Usage: /groq <question> — direct route to Groq cloud.'],
      cohere: ['الاستخدام: /cohere <سؤالك> — توجيه مباشر إلى Cohere السحابي.', 'Usage: /cohere <question> — direct route to Cohere cloud.'],
      zai: ['الاستخدام: /zai <سؤالك> — توجيه مباشر إلى Z.AI السحابي.', 'Usage: /zai <question> — direct route to Z.AI cloud.'],
    };
    const [ar, en] = labels[cmd];
    return { handled: true, command: cmd, text: arabic ? ar : en };
  }

  if (cmd === 'gif' || cmd === 'animate' || cmd === 'pdf' || cmd === 'html' || cmd === 'plans' || cmd === 'study') {
    return null; // Handled directly by media/file/planner handlers.
  }

  if (cmd === 'agent') {
    if (!isOwner) {
      return {
        handled: true,
        command: 'agent',
        text: arabic
          ? 'هذا الأمر مخصص لمالك البوت فقط. يمكنك طرح سؤالك مباشرة.'
          : 'Registry commands are owner-only. You can ask your question directly. No task was dispatched.',
      };
    }
    return { handled: true, command: 'agent', text: buildTelegramAgentCardReply(arg, { env }) };
  }

  if (cmd === 'enable') {
    if (!isOwner) {
      return {
        handled: true,
        command: 'enable',
        text: arabic
          ? 'هذا الأمر مخصص لمالك البوت فقط. يمكنك طرح سؤالك مباشرة.'
          : 'Registry commands are owner-only. You can ask your question directly. No task was dispatched.',
      };
    }
    return { handled: true, command: 'enable', text: buildTelegramEnableStatusReply({ env, attemptedArg: arg || null }) };
  }

  if (cmd === 'help' || cmd === 'مساعدة') {
    if (!isOwner && !arg) return null;
    if (!isOwner) {
      return {
        handled: true,
        command: 'help',
        text: buildTelegramHelpReply({ arabic, isOwner: false, env }),
      };
    }
    return { handled: true, command: 'help', text: buildTelegramHelpReply({ arabic, isOwner: true, env }) };
  }

  if (cmd === 'status') {
    if (!isOwner && !arg) return null;
    if (!isOwner) {
      return {
        handled: true,
        command: 'status',
        text: arabic
          ? 'حالة البوت الداخلية مخصصة للمالك فقط. يمكنك إرسال سؤالك مباشرة.'
          : 'Bridge status is owner-only. No task was dispatched.',
      };
    }
    return { handled: true, command: 'status', text: buildTelegramStatusReply({ env, doStatus, arabic }) };
  }

  if (cmd === 'time') {
    if (!isOwner && !arg) return null;
    if (!isOwner) {
      return {
        handled: true,
        command: 'time',
        text: arabic
          ? 'أرسل /start للبدء أو اطرح سؤالك مباشرة.'
          : 'Send /start to begin or ask your question directly. No task was dispatched.',
      };
    }
    return { handled: true, command: 'time', text: buildTelegramTimeReply({ now, arabic }) };
  }

  if (cmd === 'start' || cmd === 'interests' || cmd === 'preferences' || cmd === 'recommend' || cmd === 'mute') {
    return null;
  }

  if (cmd === 'memory' || cmd === 'mydata') {
    return resolveTelegramPrivacyCommandSync(text, {
      arabic,
      expectedBotUsername: expectedBotUsername ?? env?.TELEGRAM_BOT_USERNAME,
    });
  }

  if (
    cmd === 'fx' || cmd === 'weather' || cmd === 'define' || cmd === 'paper'
    || cmd === 'holiday' || cmd === 'nasa' || cmd === 'apod' || cmd === 'country'
    || cmd === 'chem' || cmd === 'pubchem' || cmd === 'arxiv'
    || cmd === 'hn' || cmd === 'hackernews' || cmd === 'wiki' || cmd === 'wikipedia'
  ) {
    return resolvePublicApiCommandSync(text, {
      arabic,
      expectedBotUsername: expectedBotUsername ?? env?.TELEGRAM_BOT_USERNAME,
      now,
    });
  }

  if (cmd === 'remind' || cmd === 'reminders') {
    return resolveTelegramReminderCommandSync(text, {
      arabic,
      expectedBotUsername: expectedBotUsername ?? env?.TELEGRAM_BOT_USERNAME,
      now,
    });
  }

  if (cmd === 'sticker') {
    return resolveTelegramStickerCommandSync(text, {
      arabic,
      expectedBotUsername: expectedBotUsername ?? env?.TELEGRAM_BOT_USERNAME,
    });
  }

  if (cmd === 'route') {
    if (!isOwner) {
      return {
        handled: true,
        command: 'route',
        text: arabic
          ? 'خطة التوجيه الداخلية مخصصة لمالك البوت فقط. يمكنك إرسال سؤالك مباشرة.'
          : 'Internal route planning (/route) is owner-only. No task was dispatched.',
      };
    }
    if (!arg) {
      return {
        handled: true,
        command: 'route',
        text: arabic ? 'الاستخدام: /route <مهمة> — يعرض خطة التوجيه السحابي ($0) دون تنفيذ.' : 'Usage: /route <task> — previews the $0 cloud-first route plan without dispatching.',
      };
    }
    const plan = planSmartTaskRoute({
      text: arg,
      env,
      daemonsConnected: Number(doStatus?.daemons_connected ?? 0),
      userContext: { preferred_lang: arabic ? 'ar' : 'en' },
      now,
    });
    const chain = plan.cloud_chain.slice(0, 4).map(r => `${r.provider}/${r.model}`).join(' -> ') || 'none configured';
    const boost = plan.local_boost_available.length ? plan.local_boost_available.join(', ') : (plan.laptop_online ? 'none enabled' : 'offline (cloud-only)');
    const hard = plan.hard_problem_reasoning;
    const hardLines = hard
      ? [
          arabic
            ? `استدلال عميق: مفعّل | المُحقِّق الحتمي: ${hard.verifier}`
            : `Deep reasoning: enabled | Verifier: ${hard.verifier}`,
          hard.hint,
        ]
      : [];
    const lines = arabic
      ? [
          `خطة التوجيه (${plan.domain}): ${plan.attribution_badge}`,
          `السلسلة السحابية ($0): ${chain}`,
          `التعزيز المحلي: ${boost}`,
          ...hardLines,
          ...(plan.fallback_notice ? [plan.fallback_notice] : []),
        ]
      : [
          `Route plan (${plan.domain}): ${plan.attribution_badge}`,
          `Cloud chain ($0): ${chain}`,
          `Local boost: ${boost}`,
          ...hardLines,
          ...(plan.fallback_notice ? [plan.fallback_notice] : []),
        ];
    return { handled: true, command: 'route', text: lines.join('\n'), plan };
  }

  if (cmd === 'image' || cmd === 'draw' || cmd === 'img' || cmd === 'video') {
    if (isMediaGenEnabled(env) || (cmd === 'video' && env?.LOCAL_AGENT_EXEC_ENABLED === '1')) return null;
    return { handled: true, command: cmd, text: mediaGenReply(cmd, { arabic, reason: 'gate_off' }) };
  }

  if (cmd === 'voice' || cmd === 'tts' || cmd === 'say') {
    if (arg) return null;
    return {
      handled: true,
      command: cmd,
      text: arabic
        ? `الاستخدام: /${cmd} <النص> — لتحويل النص إلى رسالة صوتية.`
        : `Usage: /${cmd} <text> — synthesize a voice note from text.`,
    };
  }

  if (cmd === 'council') {
    if (arg) return null;
    return {
      handled: true,
      command: 'council',
      text: arabic
        ? 'الاستخدام: /council <سؤال أو مهمة> — استشارة متعددة النماذج عبر Cloud Council ($0).'
        : 'Usage: /council <question_or_task> — multi-provider $0 Cloud Council synthesis.',
    };
  }

  if (cmd === 'profile' || cmd === 'remember') {
    return null;
  }

  if (Object.hasOwn(LOCAL_HARNESS_COMMANDS, cmd)) {
    const h = LOCAL_HARNESS_COMMANDS[cmd];
    if (!isOwner) {
      return {
        handled: true,
        command: cmd,
        text: arabic
          ? 'هذا الأمر مخصص لمالك البوت فقط. يمكنك طرح سؤالك مباشرة أو طلب تلخيص نص.'
          : `Local harness /${cmd} is owner-only. No task was dispatched.`,
      };
    }
    if (!isLocalHarnessEnabled(h.targetAgent, env)) {
      const aliasHint = cmd !== h.targetAgent ? ` (alias for ${h.targetAgent})` : '';
      const gateHint = h.altGate ? `${h.gate}=1, ${h.altGate}=1, or LOCAL_AGENT_EXEC_ENABLED=1` : `${h.gate}=1 or LOCAL_AGENT_EXEC_ENABLED=1`;
      return { handled: true, command: cmd, text: `/${cmd}${aliasHint} is currently disabled (${gateHint} required). No task was dispatched.` };
    }
    if (!arg) return { handled: true, command: cmd, text: `Usage: /${cmd} <task>` };
    return null;
  }

  if (cmd === 'file' || cmd === 'doc') {
    if (!isOwner) {
      return {
        handled: true,
        command: cmd,
        text: arabic
          ? 'إنشاء الملفات مخصص لمالك البوت فقط. يمكنك طلب الإجابة نصياً مباشرة في المحادثة.'
          : `File creation (/${cmd}) is owner-only. You can ask for the content as a text reply directly in chat. No task was dispatched.`,
      };
    }
    if (!arg) return { handled: true, command: cmd, text: arabic ? `الاستخدام: /${cmd} <اسم الملف أو الوصف>` : `Usage: /${cmd} <filename_or_spec>` };
    return null;
  }

  if (Object.hasOwn(TELEGRAM_AGENTS, cmd) || cmd === 'both' || Object.hasOwn(CONSENSUS_MODES, cmd)) {
    return null;
  }

  if (cmd === 'plan' || cmd === 'schedule') {
    if (arg) return null;
    return { handled: true, command: cmd, text: `Usage: /${cmd} <task>` };
  }

  if (Object.hasOwn(inboxModeMap, cmd)) {
    if (arg) return null;
    return { handled: true, command: cmd, text: `Usage: /${cmd} <task>` };
  }

  if (isOwner) {
    const resolved = resolveCommandPlaneTarget(cmd, env);
    if (resolved) {
      const t = resolved.target;
      const aliasHint = resolved.resolvedFromAlias ? ` (alias for ${t.name})` : '';
      return {
        handled: true,
        command: 'unknown',
        text: `/${cmd}${aliasHint} is not a direct Telegram slash command (${t.command}; dispatch=${t.dispatch_label}). Use /agent ${t.name} for details or /help for available commands. No task was dispatched.`,
      };
    }
  }

  return {
    handled: true,
    command: 'unknown',
    text: `Unknown command "/${cmd}". Send /help for available commands, /agents for summary, /agents all for all targets, /agent <name> for a target card, or /enable status for gate status. No task was dispatched.`,
  };
}
