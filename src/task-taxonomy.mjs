// Enforceable System Classification & Rules Engine (zero-network, zero-dep).
//
// Single machine-readable source of truth for all 17 AI-Agent-Bridge task
// classes, tier rules (T0-T3), sensitivity levels, verifier requirements,
// laptop/offline behavior, and hard owner policy blocks (muse paused,
// hex temp-mic-locked, Codex <= gpt-6-luna medium / prefer low, $0 budget).

export const TASK_TIERS = Object.freeze([
  'T0_deterministic',
  'T1_cloud_free',
  'T2_local_harness',
  'T3_human_approval',
]);

export const SENSITIVITY_LEVELS = Object.freeze([
  'public',
  'guest_ephemeral',
  'opt_in_private',
  'privileged_owner',
]);

export const VERIFIER_TYPES = Object.freeze([
  'none',
  'physics_2nd_law',
  'medical_citation_guard',
  'strict_verdict_v1',
  'artifact_receipt',
]);

const GLOBAL_BLOCKED_TARGETS = Object.freeze(['muse', 'hex']);

const FREEZE_POLICY = (def) => Object.freeze({
  ...def,
  allowed_targets: Object.freeze([...def.allowed_targets]),
  blocked_targets: Object.freeze([...new Set([...GLOBAL_BLOCKED_TARGETS, ...(def.blocked_targets ?? [])])]),
});

export const TASK_TAXONOMY = Object.freeze({
  system_control: FREEZE_POLICY({
    id: 'system_control',
    smartDomain: null,
    tier: 'T3_human_approval',
    sensitivity: 'privileged_owner',
    requires_opt_in: false,
    requires_verifier: 'strict_verdict_v1',
    laptop_required: false,
    fallback_policy: 'never_fallback_fail_closed',
    max_latency_ms: 10_000,
    allowed_targets: ['operator', 'worker-control-plane', 'github-actions'],
    blocked_targets: ['muse', 'hex'],
    description: 'Privileged bridge control, gate flips, token rotation, deploy, or pause/resume operations.',
  }),
  privacy_data: FREEZE_POLICY({
    id: 'privacy_data',
    smartDomain: null,
    tier: 'T0_deterministic',
    sensitivity: 'opt_in_private',
    requires_opt_in: true,
    requires_verifier: 'none',
    laptop_required: false,
    fallback_policy: 'none_deterministic',
    max_latency_ms: 5_000,
    allowed_targets: ['worker-do-privacy'],
    blocked_targets: ['muse', 'hex'],
    description: 'B25 privacy operations (/memory on|off, /mydata export|delete); self-service delete/off always allowed.',
  }),
  fast_chat: FREEZE_POLICY({
    id: 'fast_chat',
    smartDomain: 'fast-chat',
    tier: 'T1_cloud_free',
    sensitivity: 'guest_ephemeral',
    requires_opt_in: false,
    requires_verifier: 'none',
    laptop_required: false,
    fallback_policy: 'cloud_free_chain',
    max_latency_ms: 9_000,
    allowed_targets: ['groq', 'workers-ai', 'gemini', 'zai', 'ovhcloud', 'llm7', 'openbot'],
    blocked_targets: ['muse', 'hex'],
    description: 'Low-latency everyday conversation and quick Q&A on $0 cloud providers.',
  }),
  life_api_lookup: FREEZE_POLICY({
    id: 'life_api_lookup',
    smartDomain: null,
    tier: 'T0_deterministic',
    sensitivity: 'public',
    requires_opt_in: false,
    requires_verifier: 'none',
    laptop_required: false,
    fallback_policy: 'none_deterministic',
    max_latency_ms: 8_000,
    allowed_targets: ['public-apis-toolkit'],
    blocked_targets: ['muse', 'hex'],
    description: 'Keyless HTTPS allowlisted daily-life lookups (/weather, /fx, /define, /paper, /holiday, /nasa, /country, /time).',
  }),
  reminder_schedule: FREEZE_POLICY({
    id: 'reminder_schedule',
    smartDomain: null,
    tier: 'T0_deterministic',
    sensitivity: 'opt_in_private',
    requires_opt_in: true,
    requires_verifier: 'none',
    laptop_required: false,
    fallback_policy: 'none_deterministic',
    max_latency_ms: 5_000,
    allowed_targets: ['worker-do-reminders'],
    blocked_targets: ['muse', 'hex'],
    description: 'Explicit scoped EN/AR reminder persistence (/remind, /reminders, /remind delete) wiped by /mydata delete.',
  }),
  code_engineering: FREEZE_POLICY({
    id: 'code_engineering',
    smartDomain: 'code',
    tier: 'T2_local_harness',
    sensitivity: 'guest_ephemeral',
    requires_opt_in: false,
    requires_verifier: 'strict_verdict_v1',
    laptop_required: false,
    fallback_policy: 'cloud_or_github_runner',
    max_latency_ms: 25_000,
    allowed_targets: ['gemini', 'zai', 'groq', 'cohere', 'ovhcloud', 'kilo', 'workers-ai', 'llm7', 'github-runner', 'dsh', 'claude-code', 'codex', 'goose', 'opencode', 'openbot'],
    blocked_targets: ['muse', 'hex'],
    description: 'Code editing, debugging, refactoring, review, and tests; cloud-first with optional local harness boost.',
  }),
  math_physics: FREEZE_POLICY({
    id: 'math_physics',
    smartDomain: 'math-physics',
    tier: 'T1_cloud_free',
    sensitivity: 'guest_ephemeral',
    requires_opt_in: false,
    requires_verifier: 'physics_2nd_law',
    laptop_required: false,
    fallback_policy: 'cloud_or_github_runner',
    max_latency_ms: 30_000,
    allowed_targets: ['gemini', 'groq', 'cohere', 'ovhcloud', 'zai', 'workers-ai', 'github-runner', 'dsh', 'claude-code', 'opencode'],
    blocked_targets: ['muse', 'hex'],
    description: 'Symbolic derivations, proofs, and physics calculations guarded by SI dimensional and conservation checks.',
  }),
  chemeng_simulation: FREEZE_POLICY({
    id: 'chemeng_simulation',
    smartDomain: 'chemeng',
    tier: 'T2_local_harness',
    sensitivity: 'guest_ephemeral',
    requires_opt_in: false,
    requires_verifier: 'physics_2nd_law',
    laptop_required: false,
    fallback_policy: 'cloud_or_github_runner',
    max_latency_ms: 30_000,
    allowed_targets: ['gemini', 'cohere', 'groq', 'ovhcloud', 'zai', 'github-runner', 'workers-ai', 'dsh', 'chemeng-core-mcp'],
    blocked_targets: ['muse', 'hex'],
    description: 'Process simulation, thermodynamics, and mass/energy balances (< 1e-6 closure, SI units, 2nd-law checks).',
  }),
  medical_literature: FREEZE_POLICY({
    id: 'medical_literature',
    smartDomain: 'medical-literature',
    tier: 'T1_cloud_free',
    sensitivity: 'guest_ephemeral',
    requires_opt_in: false,
    requires_verifier: 'medical_citation_guard',
    laptop_required: false,
    fallback_policy: 'cloud_free_chain',
    max_latency_ms: 25_000,
    allowed_targets: ['gemini', 'cohere', 'zai', 'groq', 'ovhcloud', 'workers-ai', 'llm7'],
    blocked_targets: ['muse', 'hex'],
    description: 'Peer-reviewed biomedical literature synthesis; strictly non-diagnostic with dosing/red-flag citation guard.',
  }),
  deep_research: FREEZE_POLICY({
    id: 'deep_research',
    smartDomain: 'deep-research',
    tier: 'T1_cloud_free',
    sensitivity: 'guest_ephemeral',
    requires_opt_in: false,
    requires_verifier: 'strict_verdict_v1',
    laptop_required: false,
    fallback_policy: 'cloud_free_chain',
    max_latency_ms: 35_000,
    allowed_targets: ['gemini', 'cohere', 'zai', 'groq', 'ovhcloud', 'kilo', 'workers-ai', 'llm7', 'dsh', 'claude-code', 'opencode', 'openbot', 'freefall'],
    blocked_targets: ['muse', 'hex'],
    description: 'Multi-hop web/paper research with SSRF-isolated fetching and contradiction checks.',
  }),
  url_analysis: FREEZE_POLICY({
    id: 'url_analysis',
    smartDomain: 'url-analysis',
    tier: 'T1_cloud_free',
    sensitivity: 'public',
    requires_opt_in: false,
    requires_verifier: 'none',
    laptop_required: false,
    fallback_policy: 'cloud_free_chain',
    max_latency_ms: 20_000,
    allowed_targets: ['gemini', 'zai', 'groq', 'cohere', 'workers-ai', 'openbot', 'freefall'],
    blocked_targets: ['muse', 'hex'],
    description: 'Public HTTPS:443 URL fetching with manual redirects, private-IP blocking, and untrusted-content wrapping.',
  }),
  media_image_sticker: FREEZE_POLICY({
    id: 'media_image_sticker',
    smartDomain: 'image-gen',
    tier: 'T1_cloud_free',
    sensitivity: 'public',
    requires_opt_in: false,
    requires_verifier: 'artifact_receipt',
    laptop_required: false,
    fallback_policy: 'cloud_artifact_or_inline',
    max_latency_ms: 30_000,
    allowed_targets: ['workers-ai', 'gemini', 'telegram-stickers'],
    blocked_targets: ['muse', 'hex'],
    description: 'Zero-cost edge image generation and deterministic XSS-safe 512x512 SVG stickers.',
  }),
  media_video: FREEZE_POLICY({
    id: 'media_video',
    smartDomain: 'video-analysis',
    tier: 'T1_cloud_free',
    sensitivity: 'guest_ephemeral',
    requires_opt_in: false,
    requires_verifier: 'artifact_receipt',
    laptop_required: false,
    fallback_policy: 'cloud_file_api_or_thumbnail',
    max_latency_ms: 30_000,
    allowed_targets: ['gemini', 'zai', 'workers-ai'],
    blocked_targets: ['muse', 'hex'],
    description: 'Video analysis under 19.5 MiB (or thumbnail fallback / $0 Pillow animated clip locally).',
  }),
  file_artifact: FREEZE_POLICY({
    id: 'file_artifact',
    smartDomain: 'file-gen',
    tier: 'T2_local_harness',
    sensitivity: 'guest_ephemeral',
    requires_opt_in: false,
    requires_verifier: 'artifact_receipt',
    laptop_required: false,
    fallback_policy: 'cloud_artifact_or_inline',
    max_latency_ms: 25_000,
    allowed_targets: ['gemini', 'zai', 'cohere', 'groq', 'workers-ai', 'github-runner', 'claude-code', 'codex', 'goose'],
    blocked_targets: ['muse', 'hex'],
    description: 'Document/file generation with sandbox secret exclusion and durable B02 attachment delivery receipts.',
  }),
  multilingual_translate: FREEZE_POLICY({
    id: 'multilingual_translate',
    smartDomain: 'multilingual',
    tier: 'T1_cloud_free',
    sensitivity: 'public',
    requires_opt_in: false,
    requires_verifier: 'none',
    laptop_required: false,
    fallback_policy: 'cloud_free_chain',
    max_latency_ms: 18_000,
    allowed_targets: ['gemini', 'cohere', 'zai', 'groq', 'ovhcloud', 'workers-ai', 'llm7'],
    blocked_targets: ['muse', 'hex'],
    description: 'Translation and localization across all 21 supported languages & scripts (incl. Arabic MSA/EGY/Gulf).',
  }),
  local_gui_observe: FREEZE_POLICY({
    id: 'local_gui_observe',
    smartDomain: null,
    tier: 'T2_local_harness',
    sensitivity: 'opt_in_private',
    requires_opt_in: true,
    requires_verifier: 'none',
    laptop_required: true,
    fallback_policy: 'explicit_offline_notice',
    max_latency_ms: 15_000,
    allowed_targets: ['freefall'],
    blocked_targets: ['muse', 'hex'],
    description: 'Read-only local UI/screen observation via freefall (requires laptop online and BRIDGE_ALLOW_FREEFALL_OBSERVE=1).',
  }),
  external_review_consensus: FREEZE_POLICY({
    id: 'external_review_consensus',
    smartDomain: null,
    tier: 'T3_human_approval',
    sensitivity: 'privileged_owner',
    requires_opt_in: true,
    requires_verifier: 'strict_verdict_v1',
    laptop_required: false,
    fallback_policy: 'never_fallback_fail_closed',
    max_latency_ms: 45_000,
    allowed_targets: ['antigravity', 'codex', 'claude-code', 'dsh', 'goose', 'opencode', 'gemini', 'instinct', 'dot', 'chatgpt'],
    blocked_targets: ['muse', 'hex'],
    description: 'Multi-agent quorum review (/dual, /trio, /quad) requiring independent families and strict verdict consensus.',
  }),
});

export const TASK_CLASS_IDS = Object.freeze(Object.keys(TASK_TAXONOMY));

export const SYSTEM_RULES = Object.freeze({
  version: '2026-12-23.w7',
  budget_usd_cap: 0,
  tier_order: TASK_TIERS,
  codex_ceiling: Object.freeze({
    model: 'gpt-6-luna',
    max_reasoning: 'medium',
    preferred_reasoning: 'low',
    banned_models: Object.freeze(['gpt-6-sol']),
    banned_reasoning: Object.freeze(['high', 'xhigh']),
  }),
  blocked_targets: Object.freeze({
    muse: Object.freeze({
      status: 'paused_by_owner',
      allowed: false,
      reason: 'Officially paused by owner; do not route or silently substitute.',
    }),
    hex: Object.freeze({
      status: 'temp_mic_locked',
      allowed: false,
      reason: 'Restricted to temporary owner-granted mic access only.',
    }),
  }),
  guest_privacy_b25: Object.freeze({
    default_mode: 'ephemeral',
    auto_save_allowed: false,
    explicit_opt_in_commands: Object.freeze(['/memory on', '/remind']),
    self_service_delete_tables: Object.freeze([
      'client_profiles',
      'telegram_users',
      'telegram_user_events',
      'telegram_user_interests',
      'client_memory_notes',
      'client_plans',
      'sent_digests',
      'conversation_turns',
      'telegram_chat_context',
      'telegram_reminders',
      'user_preferences',
      'cross_channel_interests',
      'proactive_recommendations',
      'telegram_album_buffer',
      'telegram_inbox',
    ]),
  }),
  security_invariants: Object.freeze({
    ssrf: 'https_443_only_manual_redirect_block_private_ips',
    webhook_hmac: 'constant_time_hmac_before_json_parse',
    ingress_body_cap_bytes: 32_768,
    callback_body_cap_bytes: 262_144,
    lease_fencing: 'monotonic_lease_generation_required',
    outbox_conflict_b14: 'output_fingerprint_mismatch_rejected_409',
    secrets_policy: 'names_only_never_values',
  }),
  license_policy: Object.freeze({
    allowed: Object.freeze(['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC']),
    forbidden_bundled: Object.freeze(['GPL', 'AGPL', 'LGPL-static', 'SSPL']),
  }),
  ratchets: Object.freeze({
    'src/worker.mjs': Object.freeze({ maxLines: 3841, maxBytes: 261784 }),
    'src/ingress.mjs': Object.freeze({ maxLines: 2989, maxBytes: 194210 }),
    'src/mcp.mjs': Object.freeze({ maxLines: 1020 }),
    'src/output-classifier.mjs': Object.freeze({ maxLines: 902, maxBytes: 138521 }),
    'AGENTS.md': Object.freeze({ maxBytes: 8192 }),
  }),
});

const SMART_DOMAIN_TO_CLASS = Object.freeze({
  'fast-chat': 'fast_chat',
  code: 'code_engineering',
  'math-physics': 'math_physics',
  chemeng: 'chemeng_simulation',
  'medical-literature': 'medical_literature',
  'deep-research': 'deep_research',
  'url-analysis': 'url_analysis',
  'image-gen': 'media_image_sticker',
  'video-analysis': 'media_video',
  'file-gen': 'file_artifact',
  multilingual: 'multilingual_translate',
});

const COMMAND_TO_CLASS = Object.freeze({
  status: 'system_control',
  enable: 'system_control',
  pause: 'system_control',
  resume: 'system_control',
  deploy: 'system_control',
  rotate: 'system_control',
  admin: 'system_control',
  memory: 'privacy_data',
  mydata: 'privacy_data',
  privacy: 'privacy_data',
  forget: 'privacy_data',
  weather: 'life_api_lookup',
  fx: 'life_api_lookup',
  define: 'life_api_lookup',
  paper: 'life_api_lookup',
  holiday: 'life_api_lookup',
  nasa: 'life_api_lookup',
  apod: 'life_api_lookup',
  country: 'life_api_lookup',
  time: 'life_api_lookup',
  remind: 'reminder_schedule',
  reminders: 'reminder_schedule',
  code: 'code_engineering',
  review: 'code_engineering',
  ops: 'code_engineering',
  dsh: 'code_engineering',
  claude: 'code_engineering',
  codex: 'code_engineering',
  goose: 'code_engineering',
  opencode: 'code_engineering',
  research: 'deep_research',
  deep: 'deep_research',
  image: 'media_image_sticker',
  sticker: 'media_image_sticker',
  video: 'media_video',
  file: 'file_artifact',
  doc: 'file_artifact',
  freefall: 'local_gui_observe',
  observe: 'local_gui_observe',
  dual: 'external_review_consensus',
  both: 'external_review_consensus',
  trio: 'external_review_consensus',
  quad: 'external_review_consensus',
  council: 'external_review_consensus',
});

function normalizeInputText(text) {
  return String(text ?? '')
    .replace(/\u0640/g, '')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .toLowerCase();
}

function buildClassification(taskClass, confidence, matchedSignals) {
  const policy = TASK_TAXONOMY[taskClass] ?? TASK_TAXONOMY.fast_chat;
  return {
    taskClass: policy.id,
    confidence,
    tier: policy.tier,
    sensitivity: policy.sensitivity,
    requiredVerifier: policy.requires_verifier,
    matchedSignals: [...matchedSignals],
    policy,
  };
}

export function classifyTask(input = {}) {
  const opts = typeof input === 'string' ? { text: input } : (input ?? {});
  const raw = String(opts.text ?? '');
  const norm = normalizeInputText(raw);
  const cmd = String(opts.requestedCommand ?? '').toLowerCase().replace(/^\//, '').split(/\s+/)[0];
  const media = String(opts.mediaType ?? 'text').toLowerCase();
  const hasUrls = Boolean(opts.hasUrls) || /https:\/\/[^\s]+/i.test(raw);
  const smartDomain = typeof opts.smartDomain === 'string' ? opts.smartDomain.toLowerCase() : '';

  if (opts.isControl === true || (cmd && COMMAND_TO_CLASS[cmd] === 'system_control')) {
    return buildClassification('system_control', 0.98, [cmd ? `cmd:${cmd}` : 'flag:isControl']);
  }
  if (opts.isPrivacy === true || (cmd && COMMAND_TO_CLASS[cmd] === 'privacy_data')) {
    return buildClassification('privacy_data', 0.98, [cmd ? `cmd:${cmd}` : 'flag:isPrivacy']);
  }
  if (opts.isReminder === true || (cmd && COMMAND_TO_CLASS[cmd] === 'reminder_schedule')) {
    return buildClassification('reminder_schedule', 0.97, [cmd ? `cmd:${cmd}` : 'flag:isReminder']);
  }
  if (opts.isLifeApi === true || (cmd && COMMAND_TO_CLASS[cmd] === 'life_api_lookup')) {
    return buildClassification('life_api_lookup', 0.96, [cmd ? `cmd:${cmd}` : 'flag:isLifeApi']);
  }
  if (opts.isGuiObserve === true || (cmd && COMMAND_TO_CLASS[cmd] === 'local_gui_observe')) {
    return buildClassification('local_gui_observe', 0.97, [cmd ? `cmd:${cmd}` : 'flag:isGuiObserve']);
  }
  if (opts.isConsensus === true || (cmd && COMMAND_TO_CLASS[cmd] === 'external_review_consensus')) {
    return buildClassification('external_review_consensus', 0.97, [cmd ? `cmd:${cmd}` : 'flag:isConsensus']);
  }
  if (cmd && COMMAND_TO_CLASS[cmd]) {
    return buildClassification(COMMAND_TO_CLASS[cmd], 0.95, [`cmd:${cmd}`]);
  }

  // Natural-language checks for non-LLM / privileged classes before generic domain fallback.
  if (/\b(rotate\s+token|flip\s+gate|deploy\s+worker|bridge\s+control|pause\s+bridge|resume\s+bridge|kill\s+switch)\b/i.test(raw)
    || /(تدوير\s+التوكن|نشر\s+الووركر|تحكم\s+في\s+الجسر|ايقاف\s+الجسر)/.test(norm)) {
    return buildClassification('system_control', 0.92, ['text:system_control']);
  }
  if (/\b(delete\s+my\s+data|export\s+my\s+data|turn\s+off\s+memory|turn\s+on\s+memory|forget\s+me)\b/i.test(raw)
    || /(احذف\s+بياناتي|صدر\s+بياناتي|عطل\s+الذاكره|فعل\s+الذاكره)/.test(norm)) {
    return buildClassification('privacy_data', 0.92, ['text:privacy_data']);
  }
  if (/\b(remind\s+me|set\s+a?\s*reminder|list\s+reminders|cancel\s+reminder)\b/i.test(raw)
    || /(ذكرني|اعمل\s+تذكير|قائمه\s+التذكيرات|الغاء\s+تذكير)/.test(norm)) {
    return buildClassification('reminder_schedule', 0.9, ['text:reminder_schedule']);
  }
  if (/\b(observe\s+(?:the\s+)?screen|read\s+active\s+window|inspect\s+gui|freefall\s+observe)\b/i.test(raw)
    || /(راقب\s+الشاشه|اقرا\s+النافذه|افحص\s+الواجهه)/.test(norm)) {
    return buildClassification('local_gui_observe', 0.9, ['text:local_gui_observe']);
  }
  if (/\b(consensus|quorum|multi-agent\s+review|peer\s+review\s+panel|trio\s+review|quad\s+review)\b/i.test(raw)
    || /(اجماع|تصويت\s+الوكلاء|مراجعه\s+جماعيه)/.test(norm)) {
    return buildClassification('external_review_consensus', 0.9, ['text:consensus']);
  }
  if (/\b(weather\s+in|exchange\s+rate|convert\s+\d+\s*[a-z]{3}\s+to\s+[a-z]{3}|public\s+holidays\s+in|define\s+word)\b/i.test(raw)
    || /(الطقس\s+في|سعر\s+الصرف|الاجازات\s+الرسميه)/.test(norm)) {
    return buildClassification('life_api_lookup', 0.88, ['text:life_api_lookup']);
  }

  // Defer to explicit smart-task-router domain when provided.
  if (smartDomain && SMART_DOMAIN_TO_CLASS[smartDomain]) {
    return buildClassification(SMART_DOMAIN_TO_CLASS[smartDomain], 0.9, [`domain:${smartDomain}`]);
  }

  // Standalone natural-language fallback matching all remaining LLM/media classes.
  if (/\b(sticker|generate\s+(?:an?\s+)?image|create\s+(?:an?\s+)?image|draw\s+(?:an?\s+)?(?:image|logo|poster))\b/i.test(raw)
    || /(ملصق|ستيكر|ارسم|صمم\s+صوره|ولد\s+صوره)/.test(norm)) {
    return buildClassification('media_image_sticker', 0.93, ['text:media_image_sticker']);
  }
  if (media === 'video' || media === 'video_note'
    || /\b(analyze|summarize|transcribe)\s+(?:this\s+)?video\b/i.test(raw)
    || /(حلل\s+الفيديو|لخص\s+الفيديو|فرغ\s+الفيديو)/.test(norm)) {
    return buildClassification('media_video', 0.92, ['text:media_video']);
  }
  if (/\b(generate|create|export|build)\s+(?:a\s+)?(pdf|docx|xlsx|csv|report\s+file|slide\s+deck|file)\b/i.test(raw)
    || /(انشئ\s+ملف|اعمل\s+ملف|تقرير\s+pdf|ملف\s+وورد|ملف\s+اكسل)/.test(norm)) {
    return buildClassification('file_artifact', 0.88, ['text:file_artifact']);
  }
  if (hasUrls) {
    return buildClassification('url_analysis', 0.9, ['signal:https_url']);
  }
  if (/\b(coolprop|cantera|aspen|dwsim|distillation|reactor|enthalpy|gibbs|fugacity|reynolds|nusselt|mass\s+balance|energy\s+balance|chemical\s+engineering|kinetics|pfr|cstr|thermodynamics|heat\s+exchanger)\b/i.test(raw)
    || /(هندسه\s+كيميائيه|مفاعل|تقطير|اتزان\s+حراري|اتزان\s+كتله|انثالبي|ديناميكا\s+حراريه|مبادل\s+حراري)/.test(norm)) {
    return buildClassification('chemeng_simulation', 0.93, ['text:chemeng_simulation']);
  }
  if (/\b(pubmed|clinical\s+trial|meta-analysis|dosage|pharmacology|medical\s+literature|diagnosis\s+paper|pathology|biomedical|cochrane|nejm|lancet)\b/i.test(raw)
    || /(ادبيات\s+طبيه|تجربه\s+سريريه|ابحاث\s+طبيه|دواء|علم\s+الادويه|تحليل\s+طبي|دراسه\s+طبيه)/.test(norm)) {
    return buildClassification('medical_literature', 0.9, ['text:medical_literature']);
  }
  if (/\b(theorem|proof|eigenvalue|integral|differential\s+equation|lagrangian|hamiltonian|schrodinger|maxwell|navier-stokes|calculus|probability\s+distribution|quantum|relativity)\b/i.test(raw)
    || /(برهن|نظريه|تفاضل|تكامل|معادله\s+تفاضليه|فيزياء|رياضيات|ميكانيكا\s+الكم|احتمالات)/.test(norm)) {
    return buildClassification('math_physics', 0.9, ['text:math_physics']);
  }
  if (/\b(code|bug|refactor|patch|pull\s+request|function|class|typescript|javascript|python|rust|sql|regex|stack\s+trace|unit\s+test|git\s+worktree)\b/i.test(raw)
    || /(كود|برمج|داله|خطا\s*برمجي|صلح|سكربت|سكريبت|بايثون|جافاسكربت)/.test(norm)) {
    return buildClassification('code_engineering', 0.9, ['text:code_engineering']);
  }
  if (/\b(deep\s+research|literature\s+review|compare\s+sources|cite\s+papers|systematic\s+review|survey\s+papers|investigate)\b/i.test(raw)
    || /(بحث\s+معمق|مقارنه\s+مصادر|مراجع|دراسات|ادبيات|استقصاء)/.test(norm)) {
    return buildClassification('deep_research', 0.87, ['text:deep_research']);
  }
  if (/\b(translate|arabic\s+to\s+english|english\s+to\s+arabic|bilingual|localization|french|spanish|german)\b/i.test(raw)
    || /(ترجم|ترجمه|بالعربي|بالانجليزي|بلهجه\s+مصريه)/.test(norm)) {
    return buildClassification('multilingual_translate', 0.85, ['text:multilingual_translate']);
  }

  return buildClassification('fast_chat', 0.65, ['default']);
}

export function evaluateTaskPolicy(taskClass, ctx = {}) {
  const policy = TASK_TAXONOMY[taskClass];
  if (!policy) {
    return {
      allowed: false,
      tier: 'T3_human_approval',
      reason: 'unknown_task_class',
      requiredVerifier: 'strict_verdict_v1',
      fallbackAllowed: false,
      escalation: 'owner_review',
    };
  }

  const target = String(ctx.target ?? ctx.targetAgent ?? '').trim().toLowerCase();
  if (target) {
    const globalBlock = SYSTEM_RULES.blocked_targets[target];
    if (globalBlock && !globalBlock.allowed) {
      return {
        allowed: false,
        tier: policy.tier,
        reason: `target_${globalBlock.status}:${target}`,
        requiredVerifier: policy.requires_verifier,
        fallbackAllowed: false,
        escalation: 'owner_unlock_required',
      };
    }
    if (policy.blocked_targets.includes(target)) {
      return {
        allowed: false,
        tier: policy.tier,
        reason: `target_blocked_by_policy:${target}`,
        requiredVerifier: policy.requires_verifier,
        fallbackAllowed: false,
        escalation: 'owner_unlock_required',
      };
    }
    if (target === 'codex') {
      const model = String(ctx.model ?? '').trim().toLowerCase();
      const reasoning = String(ctx.reasoning ?? '').trim().toLowerCase();
      if (SYSTEM_RULES.codex_ceiling.banned_models.includes(model)
        || SYSTEM_RULES.codex_ceiling.banned_reasoning.includes(reasoning)) {
        return {
          allowed: false,
          tier: policy.tier,
          reason: 'codex_ceiling_exceeded',
          requiredVerifier: policy.requires_verifier,
          fallbackAllowed: false,
          escalation: 'downgrade_to_gpt6_luna_low',
        };
      }
    }
  }

  if (policy.sensitivity === 'privileged_owner' && ctx.isOwner !== true) {
    return {
      allowed: false,
      tier: policy.tier,
      reason: 'owner_privilege_required',
      requiredVerifier: policy.requires_verifier,
      fallbackAllowed: false,
      escalation: 'deny_non_owner',
    };
  }

  if (policy.requires_opt_in) {
    const selfServiceAllowed = taskClass === 'privacy_data' && ctx.selfServicePrivacy === true;
    if (!selfServiceAllowed) {
      if (taskClass === 'local_gui_observe' && !ctx.freefallObserveEnabled) {
        return {
          allowed: false,
          tier: policy.tier,
          reason: 'opt_in_gate_off:BRIDGE_ALLOW_FREEFALL_OBSERVE',
          requiredVerifier: policy.requires_verifier,
          fallbackAllowed: false,
          escalation: 'explicit_opt_in_required',
        };
      }
      if (taskClass === 'reminder_schedule' && ctx.explicitCommand !== true && ctx.optedIn !== true) {
        return {
          allowed: false,
          tier: policy.tier,
          reason: 'b25_explicit_opt_in_required',
          requiredVerifier: policy.requires_verifier,
          fallbackAllowed: false,
          escalation: 'prompt_explicit_command',
        };
      }
      if (ctx.isGuest === true && ctx.optedIn !== true && ctx.explicitCommand !== true) {
        return {
          allowed: false,
          tier: policy.tier,
          reason: 'guest_opt_in_required',
          requiredVerifier: policy.requires_verifier,
          fallbackAllowed: false,
          escalation: 'prompt_opt_in',
        };
      }
      if (ctx.optedIn === false) {
        return {
          allowed: false,
          tier: policy.tier,
          reason: 'opt_in_required',
          requiredVerifier: policy.requires_verifier,
          fallbackAllowed: false,
          escalation: 'prompt_opt_in',
        };
      }
    }
  }

  const isLaptopOnline = Boolean(ctx.laptopOnline) || Number(ctx.daemonsConnected ?? 0) > 0;
  if (policy.laptop_required && !isLaptopOnline) {
    return {
      allowed: false,
      tier: policy.tier,
      reason: 'laptop_required_offline',
      requiredVerifier: policy.requires_verifier,
      fallbackAllowed: false,
      escalation: 'wait_for_laptop_or_retry_later',
    };
  }

  if (policy.tier === 'T3_human_approval' && ctx.humanApproved !== true) {
    return {
      allowed: false,
      tier: 'T3_human_approval',
      reason: 'human_approval_required',
      requiredVerifier: policy.requires_verifier,
      fallbackAllowed: false,
      escalation: 'hitl_approval',
    };
  }

  const fallbackAllowed = !policy.fallback_policy.startsWith('never_')
    && policy.fallback_policy !== 'none_deterministic';

  return {
    allowed: true,
    tier: policy.tier,
    reason: 'policy_allowed',
    requiredVerifier: policy.requires_verifier,
    fallbackAllowed,
    escalation: policy.tier === 'T3_human_approval'
      ? 'human_approved'
      : (policy.laptop_required ? 'local_harness' : 'none'),
  };
}
