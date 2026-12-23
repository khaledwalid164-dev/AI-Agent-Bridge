import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  ARABIC_REJECTION_CORPUS,
  BRIDGE_REVIEW_SCHEMA_ID,
  detectArabicRejection,
  evaluateStrictVerdictGate,
  parseBridgeReviewVerdict,
  structuredVerdictGate,
  validateBridgeReviewVerdict,
} from '../src/verdict.mjs';
import {
  LOCAL_HARNESS_BOOSTS,
  SMART_TASK_DOMAINS,
  SMART_TASK_ROUTING_TABLE,
  classifySmartTaskDomain,
  formatAttributionBadge,
  planSmartTaskRoute,
} from '../src/smart-task-router.mjs';
import {
  handleTelegramPrivacyCommand,
  parseTelegramPrivacyCommand,
  resolveTelegramPrivacyCommandSync,
} from '../src/telegram-privacy-commands.mjs';
import {
  KNOWN_TELEGRAM_COMMANDS,
  resolveTelegramCommandPlane,
  resolveTelegramDispatchRoute,
} from '../src/telegram-command-plane.mjs';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';

const REPO_ROOT = join(import.meta.dirname, '..');

// ---- 1. bridge.review.v1 & strict fail-closed verdict gate ----

test('bridge.review.v1 validates strict schema rules', () => {
  const validApprove = {
    schema: BRIDGE_REVIEW_SCHEMA_ID,
    job_id: 'job-42',
    agent: 'reviewer',
    verdict: 'approve',
    confidence: 0.92,
    evidence: [{ kind: 'test', ref: 'wave3:pass' }],
    summary: 'All checks passed.',
  };
  assert.deepEqual(validateBridgeReviewVerdict(validApprove), { ok: true, issues: [] });
  assert.equal(structuredVerdictGate(JSON.stringify(validApprove), { expectedJobId: 'job-42', expectedAgent: 'reviewer' }), 'structured_ok');
  assert.equal(evaluateStrictVerdictGate(JSON.stringify(validApprove), { strict: true, expectedJobId: 'job-42', expectedAgent: 'reviewer' }).decision, 'pass');

  // approve without evidence fails closed
  const noEv = { schema: BRIDGE_REVIEW_SCHEMA_ID, verdict: 'approve' };
  assert.equal(validateBridgeReviewVerdict(noEv).ok, false);
  assert.equal(structuredVerdictGate(JSON.stringify(noEv)), 'structured_verdict_invalid');

  // reject without findings or summary fails closed
  const bareReject = { schema: BRIDGE_REVIEW_SCHEMA_ID, verdict: 'reject' };
  assert.equal(validateBridgeReviewVerdict(bareReject).ok, false);

  // unknown extra key fails closed
  const extraKey = { ...validApprove, spoofed: true };
  assert.equal(validateBridgeReviewVerdict(extraKey).ok, false);

  // valid reject / request_changes / blocked / needs_human
  const validReject = {
    schema: BRIDGE_REVIEW_SCHEMA_ID,
    verdict: 'reject',
    findings: [{ severity: 'high', message: 'SSRF guard bypassed' }],
  };
  assert.equal(validateBridgeReviewVerdict(validReject).ok, true);
  assert.equal(structuredVerdictGate(JSON.stringify(validReject)), 'review_rejected');
  assert.equal(evaluateStrictVerdictGate(JSON.stringify(validReject), { strict: true }).decision, 'reject');

  const validNeedsHuman = { schema: BRIDGE_REVIEW_SCHEMA_ID, verdict: 'needs_human', summary: 'Ambiguous requirement' };
  assert.equal(validateBridgeReviewVerdict(validNeedsHuman).ok, true);
  assert.equal(structuredVerdictGate(JSON.stringify(validNeedsHuman)), 'needs_human');
  const nhEval = evaluateStrictVerdictGate(JSON.stringify(validNeedsHuman), { strict: true });
  assert.equal(nhEval.decision, 'needs_human');
  assert.equal(nhEval.reason, 'needs_human:explicit');

  // fenced JSON extraction + job/agent mismatch
  const fenced = 'Review complete.\n```json\n' + JSON.stringify(validApprove) + '\n```';
  assert.equal(parseBridgeReviewVerdict(fenced).kind, 'structured');
  assert.equal(structuredVerdictGate(fenced, { expectedJobId: 'other' }), 'structured_verdict_job_mismatch');
  assert.equal(structuredVerdictGate(fenced, { expectedJobId: 'job-42', expectedAgent: 'other' }), 'structured_verdict_agent_mismatch');
});

test('strict/privileged mode fails closed to needs_human on missing or conflicting verdicts', () => {
  // Missing verdict in strict or builder-reviewer mode -> needs_human
  const missingStrict = evaluateStrictVerdictGate('All done, looks great!', { strict: true });
  assert.equal(missingStrict.decision, 'needs_human');
  assert.equal(missingStrict.reason, 'needs_human:verdict_missing');

  const missingBR = evaluateStrictVerdictGate('Implemented patch, tests pass.', { mode: 'builder-reviewer' });
  assert.equal(missingBR.decision, 'needs_human');
  assert.equal(missingBR.reason, 'needs_human:verdict_missing');

  // >1 distinct bridge.review.v1 verdicts -> conflict -> needs_human
  const twoReviews = [
    JSON.stringify({ schema: BRIDGE_REVIEW_SCHEMA_ID, job_id: 'j1', verdict: 'approve', evidence: [{ kind: 'test', ref: 't1' }] }),
    JSON.stringify({ schema: BRIDGE_REVIEW_SCHEMA_ID, job_id: 'j1', verdict: 'reject', summary: 'regression' }),
  ].join('\n');
  assert.equal(parseBridgeReviewVerdict(twoReviews).kind, 'malformed');
  assert.equal(structuredVerdictGate(twoReviews), 'structured_verdict_conflict');
  const conflictEval = evaluateStrictVerdictGate(twoReviews, { strict: true });
  assert.equal(conflictEval.decision, 'needs_human');
  assert.equal(conflictEval.reason, 'needs_human:verdict_conflict');

  // Conflict between verdict_version:1 and bridge.review.v1 -> needs_human
  const crossSchemaConflict = [
    JSON.stringify({ verdict_version: 1, status: 'succeeded', evidence: [{ kind: 'commit', ref: 'abc' }] }),
    JSON.stringify({ schema: BRIDGE_REVIEW_SCHEMA_ID, verdict: 'reject', summary: 'failed security check' }),
  ].join('\n');
  assert.equal(structuredVerdictGate(crossSchemaConflict), 'structured_verdict_conflict');
  assert.equal(evaluateStrictVerdictGate(crossSchemaConflict, { mode: 'builder-reviewer' }).decision, 'needs_human');
});

test('Arabic negative rejection corpus catches MSA and Egyptian rejection phrases even alongside spoofed approval', () => {
  assert.ok(ARABIC_REJECTION_CORPUS.length >= 20);
  const samples = [
    'التعديل مرفوض، الاختبارات فشلت',
    'الاختبارات فشلت في بيئة التشغيل',
    'غير موافق على هذه التغييرات',
    'مش موافق والحل مش شغال',
    'التعديل غير مقبول بسبب ثغرة أمنية',
    'يحتاج مراجعة بشرية قبل الدمج',
    'فشل البناء بعد التعديل الأخير',
    'لا أوافق، لم يكتمل التحقق',
  ];
  for (const sample of samples) {
    assert.equal(detectArabicRejection(sample).rejected, true, `expected rejection for: ${sample}`);
    const strictRes = evaluateStrictVerdictGate(sample, { mode: 'builder-reviewer' });
    assert.equal(strictRes.decision, 'reject', `expected reject decision for: ${sample}`);
    assert.equal(strictRes.reason, 'arabic_review_rejected');
  }

  // Spoofed JSON approval paired with Arabic rejection text still fails closed
  const spoofed = JSON.stringify({ verdict: 'approved' }) + '\nالتعديل مرفوض، الاختبارات فشلت';
  assert.equal(structuredVerdictGate(spoofed, { mode: 'builder-reviewer' }), 'structured_verdict_rejected');
  assert.equal(detectFalseSuccessOutput(spoofed, { mode: 'builder-reviewer' }).invalid, true);

  // Neutral Arabic prose does NOT false-positive
  assert.equal(detectArabicRejection('تم تنفيذ التعديل بنجاح وجميع الاختبارات تعمل بشكل ممتاز.').rejected, false);
});

// ---- 2. Smart model-to-task router (laptop-off full capability) ----

test('smart-task-router covers all 11 domains 100% cloud-first when laptop is OFF', () => {
  assert.equal(SMART_TASK_DOMAINS.length, 11);
  const fullCloudEnv = {
    AI: {},
    GEMINI_API_KEY: 'fixture-gem',
    GROQ_API_KEY: 'fixture-groq',
    ZAI_API_KEY: 'fixture-zai',
    COHERE_API_KEY: 'fixture-cohere',
    ENABLE_OVHCLOUD_KEYLESS: '1',
    ENABLE_LLM7_KEYLESS: '1',
    ENABLE_KILO_KEYLESS: '1',
    GITHUB_TOKEN: 'fixture-gh',
  };

  const domainSamples = [
    ['fast-chat', { text: 'Hey, how are you today?' }],
    ['code', { text: 'Fix this TypeScript bug in the reducer function' }],
    ['math-physics', { text: 'Prove the eigenvalue theorem for symmetric matrices' }],
    ['chemeng', { text: 'Compute the energy balance and enthalpy for this CSTR reactor using CoolProp' }],
    ['medical-literature', { text: 'Summarize recent PubMed clinical trial meta-analysis papers' }],
    ['deep-research', { text: 'Conduct a deep research literature review comparing sources' }],
    ['url-analysis', { text: 'Summarize https://example.com/article', hasUrls: true }],
    ['image-gen', { text: 'Draw an image of a solar desert observatory', requestedCommand: '/image' }],
    ['video-analysis', { text: 'Summarize this video', mediaType: 'video' }],
    ['file-gen', { text: 'Create a report file in PDF format', requestedCommand: '/file' }],
    ['multilingual', { text: 'Translate this paragraph from Arabic to English' }],
  ];

  for (const [expectedDomain, req] of domainSamples) {
    const cls = classifySmartTaskDomain(req);
    assert.equal(cls.domain, expectedDomain, `classification mismatch for ${expectedDomain}`);

    const plan = planSmartTaskRoute({
      ...req,
      env: fullCloudEnv,
      laptopOnline: false,
      daemonsConnected: 0,
    });
    assert.equal(plan.ok, true, `${expectedDomain} must succeed with laptop OFF`);
    assert.equal(plan.laptop_online, false);
    assert.ok(plan.selected && plan.selected.cost_tier === 'free');
    assert.equal(plan.local_boost_available.length, 0);
    assert.equal(plan.attribution.provider, plan.selected.provider);
    assert.equal(plan.attribution.model, plan.selected.model);
    assert.equal(plan.attribution.local_boost_applied, false);
    assert.doesNotMatch(plan.cloud_chain.map(r => r.provider).join(','), /\bopenrouter\b/);

    // Verify table entry completeness
    assert.ok(SMART_TASK_ROUTING_TABLE[expectedDomain].cloudChain.length >= 2);
  }

  // Honest offline notice when laptop-only tools exist
  const chemPlanEn = planSmartTaskRoute({
    text: 'Run CoolProp property lookup for steam',
    env: fullCloudEnv,
    laptopOnline: false,
    userContext: { preferred_lang: 'en' },
  });
  assert.match(chemPlanEn.fallback_notice, /laptop is offline/i);
  assert.match(chemPlanEn.fallback_notice, /local-coolprop-cantera/);

  const chemPlanAr = planSmartTaskRoute({
    text: 'احسب اتزان حراري لمفاعل كيميائي',
    env: fullCloudEnv,
    laptopOnline: false,
    userContext: { preferred_lang: 'ar' },
  });
  assert.equal(chemPlanAr.language, 'ar');
  assert.match(chemPlanAr.fallback_notice, /الحاسوب المحلي غير متصل/);

  // Local harness boost ONLY when laptop is online & gated on
  const codeBoost = planSmartTaskRoute({
    text: 'Refactor this function',
    env: { ...fullCloudEnv, DSH_ENABLED: '1', CLAUDE_CODE_ENABLED: '1' },
    laptopOnline: true,
    daemonsConnected: 1,
  });
  assert.equal(codeBoost.laptop_online, true);
  assert.deepEqual(codeBoost.local_boost_available, ['dsh', 'claude-code']);
  assert.equal(codeBoost.attribution.local_boost_applied, true);
  assert.equal(codeBoost.fallback_notice, null);
  assert.ok(LOCAL_HARNESS_BOOSTS.opencode);

  // Cooldown skipping + user preferred model honored only inside $0 chain
  const cooled = planSmartTaskRoute({
    text: 'Fix this JavaScript bug',
    env: fullCloudEnv,
    health: { gemini: { cooldown_until: Date.now() + 60_000 } },
    userContext: { preferred_model: 'qwen/qwen3.8-27b' },
  });
  assert.equal(cooled.selected.provider, 'groq');
  assert.equal(cooled.selected.model, 'qwen/qwen3.8-27b');
  assert.match(formatAttributionBadge(cooled.attribution), /groq \/ qwen\/qwen3\.8-27b/);

  // Zero configured providers fails honestly with null attribution
  const emptyPlan = planSmartTaskRoute({ text: 'hello', env: {} });
  assert.equal(emptyPlan.ok, false);
  assert.equal(emptyPlan.selected, null);
  assert.equal(emptyPlan.attribution, null);
  assert.equal(emptyPlan.reason, 'no_healthy_zero_cost_cloud_provider');

  // Wired live into telegram-command-plane (/route + resolveTelegramDispatchRoute)
  assert.ok(KNOWN_TELEGRAM_COMMANDS.route);
  const routeUsage = resolveTelegramCommandPlane('/route', { isOwner: true, env: fullCloudEnv });
  assert.equal(routeUsage.handled, true);
  assert.equal(routeUsage.command, 'route');
  assert.match(routeUsage.text, /Usage: \/route/);

  const routePreview = resolveTelegramCommandPlane('/route compute CSTR enthalpy balance with CoolProp', { isOwner: true, env: fullCloudEnv, doStatus: { daemons_connected: 0 } });
  assert.equal(routePreview.handled, true);
  assert.equal(routePreview.command, 'route');
  assert.equal(routePreview.plan.domain, 'chemeng');
  assert.match(routePreview.text, /Route plan \(chemeng\)/);
  assert.match(routePreview.text, /offline/i);

  const routeAr = resolveTelegramCommandPlane('/route احسب اتزان حراري لمفاعل', { isOwner: true, arabic: true, env: fullCloudEnv });
  assert.equal(routeAr.handled, true);
  assert.match(routeAr.text, /خطة التوجيه \(chemeng\)/);

  const routeGuestBlocked = resolveTelegramCommandPlane('/route احسب اتزان حراري لمفاعل', { isOwner: false, arabic: true, env: fullCloudEnv });
  assert.equal(routeGuestBlocked.handled, true);
  assert.match(routeGuestBlocked.text, /لمالك البوت فقط/);

  const dispatchPlan = resolveTelegramDispatchRoute({
    effectiveText: 'Fix this TypeScript bug',
    env: fullCloudEnv,
    mediaType: 'text',
    daemonsConnected: 0,
  });
  assert.equal(dispatchPlan.smartRoute.domain, 'code');
  assert.equal(dispatchPlan.smartRoute.laptop_online, false);
});

// ---- 3. Telegram privacy commands (/memory, /mydata) ----

test('telegram privacy commands parse, resolve via command plane, and persist via DO helpers', async () => {
  assert.ok(KNOWN_TELEGRAM_COMMANDS.memory);
  assert.ok(KNOWN_TELEGRAM_COMMANDS.mydata);

  assert.deepEqual(parseTelegramPrivacyCommand('/memory on'), { command: 'memory', action: 'on', rawArg: 'on' });
  assert.deepEqual(parseTelegramPrivacyCommand('/memory off'), { command: 'memory', action: 'off', rawArg: 'off' });
  assert.deepEqual(parseTelegramPrivacyCommand('/mydata export'), { command: 'mydata', action: 'export', rawArg: 'export' });
  assert.deepEqual(parseTelegramPrivacyCommand('/mydata delete'), { command: 'mydata', action: 'delete', rawArg: 'delete' });
  assert.deepEqual(parseTelegramPrivacyCommand('/memory@mybot on', 'mybot'), { command: 'memory', action: 'on', rawArg: 'on' });
  assert.equal(parseTelegramPrivacyCommand('/memory@otherbot on', 'mybot'), null);

  // Command plane handles /memory and /mydata (never Unknown command)
  for (const cmd of ['/memory on', '/memory off', '/memory status', '/mydata export', '/mydata delete']) {
    const res = resolveTelegramCommandPlane(cmd, { isOwner: false, arabic: false });
    assert.equal(res?.handled, true, cmd);
    assert.notEqual(res.command, 'unknown', cmd);
  }
  assert.match(resolveTelegramPrivacyCommandSync('/memory on', { arabic: true }).text, /تم تفعيل الذاكرة/);
  assert.match(resolveTelegramPrivacyCommandSync('/memory bogus', { arabic: false }).text, /Usage: \/memory on/);

  // Async DO-backed persistence lifecycle
  const store = new Map();
  const doState = {
    async getClientProfile(u, c) { return store.get(`${u}:${c}`) ?? null; },
    async upsertClientProfile(p) {
      const k = `${p.user_id}:${p.chat_id}`;
      const next = { ...(store.get(k) ?? {}), ...p };
      store.set(k, next);
      return next;
    },
    async exportClientData(u, c) { return { profile: store.get(`${u}:${c}`) ?? null }; },
    async deleteClientData(u, c) {
      const existed = store.delete(`${u}:${c}`);
      return { deleted: existed };
    },
  };

  const onRes = await handleTelegramPrivacyCommand('/memory on', { userId: 'u1', chatId: 'c1', doState });
  assert.equal(onRes.persisted, true);
  assert.equal(onRes.privacyState.memoryEnabled, true);

  const exportRes = await handleTelegramPrivacyCommand('/mydata export', { userId: 'u1', chatId: 'c1', doState });
  assert.equal(exportRes.action, 'export');
  assert.equal(exportRes.exportedData.profile.memory_opt_in, true);

  const delRes = await handleTelegramPrivacyCommand('/mydata delete', { userId: 'u1', chatId: 'c1', doState });
  assert.equal(delRes.persisted, true);
  assert.equal(delRes.deleted, true);
  assert.equal(store.size, 0);

  const offRes = await handleTelegramPrivacyCommand('/memory off', { userId: 'u1', chatId: 'c1', doState });
  assert.equal(offRes.persisted, true);
  assert.equal(offRes.privacyState.memoryEnabled, false);
});

// ---- 4. Public reusable MIT skills & GitIngest package ----

test('public MIT skills package meets OpenClaw / agentskills.io standards', () => {
  const expectedSkills = [
    'durable-bridge-orchestrator',
    'zero-cost-llm-mesh',
    'cloudflare-do-quota-guard',
    'chemeng-physics-verifier',
    'safe-agent-sandbox',
  ];

  const readmePath = join(REPO_ROOT, 'skills', 'README.md');
  const docsPath = join(REPO_ROOT, 'docs', 'PUBLIC-SKILLS-AND-SERVICES.md');
  const ingestPath = join(REPO_ROOT, '.gitingestignore');
  assert.ok(existsSync(readmePath));
  assert.ok(existsSync(docsPath));
  assert.ok(existsSync(ingestPath));

  const readme = readFileSync(readmePath, 'utf8');
  const docs = readFileSync(docsPath, 'utf8');
  const ingest = readFileSync(ingestPath, 'utf8');
  for (const pat of ['.agents/', 'test/', 'package-lock.json']) {
    assert.ok(ingest.includes(pat), `.gitingestignore missing ${pat}`);
  }

  for (const name of expectedSkills) {
    const skillPath = join(REPO_ROOT, 'skills', name, 'SKILL.md');
    assert.ok(existsSync(skillPath), `missing ${skillPath}`);
    const content = readFileSync(skillPath, 'utf8');
    const lines = content.split(/\r?\n/);
    assert.ok(lines.length < 150, `${name} SKILL.md exceeds 150 lines (${lines.length})`);
    assert.match(content, /^---\r?\n[\s\S]*?\r?\n---/, `${name} missing YAML frontmatter`);
    assert.match(content, new RegExp(`name:\\s*${name}`), `${name} name mismatch`);
    assert.match(content, /license:\s*MIT/, `${name} missing MIT license`);
    assert.match(content, /requires:\r?\n\s+bins:/, `${name} missing requires.bins`);
    assert.match(content, /## When to Use/, `${name} missing When to Use`);
    assert.match(content, /## Do NOT/, `${name} missing Do NOT`);
    assert.match(content, /## Explore -> Act -> Verify/, `${name} missing Explore -> Act -> Verify`);
    assert.match(content, /## Thinking \/ Cache/, `${name} missing Thinking / Cache`);
    assert.ok(readme.includes(name), `skills/README.md missing ${name}`);
    assert.ok(docs.includes(name), `docs/PUBLIC-SKILLS-AND-SERVICES.md missing ${name}`);
  }
});
