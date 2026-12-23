// Wave 7 Track 2 verification:
//   1. All 17 task classes in TASK_TAXONOMY with complete enforceable policy schema.
//   2. SYSTEM_RULES invariants ($0 budget, Codex ceiling, blocked muse/hex, B25 privacy, MIT/Apache-2.0 license policy, ratchets).
//   3. classifyTask() covering all 17 classes across EN/AR text, commands, media, URLs, and smart domains.
//   4. evaluateTaskPolicy() enforcement: muse/hex blocked, unknown fail-closed, owner privilege, B25 guest opt-in,
//      self-service privacy bypass, local_gui_observe laptop + freefall opt-in gate, T3 human approval, Codex ceiling.
//   5. Live wiring inside src/smart-task-router.mjs (planSmartTaskRoute exposes task_taxonomy & enforces policy blocks).
//   6. Formal flowsheet doc (3 Mermaid diagrams + all 17 classes) & Global GitHub OSS Launch Kit presence + zero owner secrets/emails.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  SENSITIVITY_LEVELS,
  SYSTEM_RULES,
  TASK_CLASS_IDS,
  TASK_TAXONOMY,
  TASK_TIERS,
  VERIFIER_TYPES,
  classifyTask,
  evaluateTaskPolicy,
} from '../src/task-taxonomy.mjs';
import { planSmartTaskRoute } from '../src/smart-task-router.mjs';

const REPO_ROOT = join(import.meta.dirname, '..');

const EXPECTED_17_CLASSES = [
  'system_control',
  'privacy_data',
  'fast_chat',
  'life_api_lookup',
  'reminder_schedule',
  'code_engineering',
  'math_physics',
  'chemeng_simulation',
  'medical_literature',
  'deep_research',
  'url_analysis',
  'media_image_sticker',
  'media_video',
  'file_artifact',
  'multilingual_translate',
  'local_gui_observe',
  'external_review_consensus',
];

test('TASK_TAXONOMY defines all 17 required classes with complete frozen policy rules', () => {
  assert.equal(TASK_CLASS_IDS.length, 17);
  assert.deepEqual([...TASK_CLASS_IDS].sort(), [...EXPECTED_17_CLASSES].sort());

  for (const id of EXPECTED_17_CLASSES) {
    const p = TASK_TAXONOMY[id];
    assert.ok(p, `missing policy for ${id}`);
    assert.equal(p.id, id);
    assert.ok(TASK_TIERS.includes(p.tier), `invalid tier for ${id}: ${p.tier}`);
    assert.ok(SENSITIVITY_LEVELS.includes(p.sensitivity), `invalid sensitivity for ${id}: ${p.sensitivity}`);
    assert.equal(typeof p.requires_opt_in, 'boolean', `${id}.requires_opt_in`);
    assert.ok(VERIFIER_TYPES.includes(p.requires_verifier), `invalid verifier for ${id}: ${p.requires_verifier}`);
    assert.equal(typeof p.laptop_required, 'boolean', `${id}.laptop_required`);
    assert.equal(typeof p.fallback_policy, 'string');
    assert.ok(p.fallback_policy.length > 0);
    assert.equal(typeof p.max_latency_ms, 'number');
    assert.ok(p.max_latency_ms > 0);
    assert.ok(Array.isArray(p.allowed_targets) && p.allowed_targets.length > 0, `${id}.allowed_targets`);
    assert.ok(p.blocked_targets.includes('muse'), `${id} must block muse`);
    assert.ok(p.blocked_targets.includes('hex'), `${id} must block hex`);
    assert.equal(Object.isFrozen(p), true, `${id} policy must be frozen`);
  }

  assert.equal(SYSTEM_RULES.budget_usd_cap, 0);
  assert.equal(SYSTEM_RULES.codex_ceiling.model, 'gpt-6-luna');
  assert.equal(SYSTEM_RULES.codex_ceiling.max_reasoning, 'medium');
  assert.equal(SYSTEM_RULES.codex_ceiling.preferred_reasoning, 'low');
  assert.equal(SYSTEM_RULES.blocked_targets.muse.status, 'paused_by_owner');
  assert.equal(SYSTEM_RULES.blocked_targets.hex.status, 'temp_mic_locked');
  assert.equal(SYSTEM_RULES.guest_privacy_b25.auto_save_allowed, false);
  assert.ok(SYSTEM_RULES.license_policy.allowed.includes('MIT'));
  assert.ok(SYSTEM_RULES.license_policy.allowed.includes('Apache-2.0'));
  assert.ok(SYSTEM_RULES.license_policy.forbidden_bundled.includes('GPL'));
  assert.ok(SYSTEM_RULES.license_policy.forbidden_bundled.includes('AGPL'));
});

test('classifyTask classifies all 17 classes accurately (EN/AR, commands, media, URLs)', () => {
  const cases = [
    [{ requestedCommand: '/status' }, 'system_control'],
    [{ requestedCommand: '/mydata delete' }, 'privacy_data'],
    [{ text: 'hello there friend' }, 'fast_chat'],
    [{ requestedCommand: '/fx 100 USD to EGP' }, 'life_api_lookup'],
    [{ requestedCommand: '/remind drink water in 10m' }, 'reminder_schedule'],
    [{ text: 'Refactor this TypeScript unit test patch' }, 'code_engineering'],
    [{ text: 'Prove the Schrodinger eigenvalue equation' }, 'math_physics'],
    [{ text: 'Run CoolProp distillation mass balance' }, 'chemeng_simulation'],
    [{ text: 'Summarize this PubMed clinical trial meta-analysis' }, 'medical_literature'],
    [{ text: 'Deep research survey comparing papers' }, 'deep_research'],
    [{ text: 'Read https://example.com/docs' }, 'url_analysis'],
    [{ requestedCommand: '/sticker Hello!' }, 'media_image_sticker'],
    [{ mediaType: 'video', text: 'Summarize this clip' }, 'media_video'],
    [{ text: 'Export a PDF report file' }, 'file_artifact'],
    [{ text: 'Translate this paragraph from Arabic to English' }, 'multilingual_translate'],
    [{ text: 'Inspect GUI active window with freefall observe' }, 'local_gui_observe'],
    [{ requestedCommand: '/trio review this PR' }, 'external_review_consensus'],
    // Arabic samples
    [{ text: 'احذف بياناتي الآن' }, 'privacy_data'],
    [{ text: 'ذكرني اشرب ميه بعد ساعه' }, 'reminder_schedule'],
    [{ text: 'احسب اتزان حراري لمفاعل تقطير' }, 'chemeng_simulation'],
    [{ text: 'ترجم الجملة دي للعربي' }, 'multilingual_translate'],
  ];

  for (const [input, expected] of cases) {
    const res = classifyTask(input);
    assert.equal(res.taskClass, expected, `expected ${expected} for ${JSON.stringify(input)}, got ${res.taskClass}`);
    assert.equal(res.tier, TASK_TAXONOMY[expected].tier);
    assert.equal(res.requiredVerifier, TASK_TAXONOMY[expected].requires_verifier);
  }
});

test('evaluateTaskPolicy enforces muse/hex blocks, T0-T3, opt-in, verifiers, laptop gate, and Codex ceiling', () => {
  // Blocked targets globally
  for (const taskClass of EXPECTED_17_CLASSES) {
    const m = evaluateTaskPolicy(taskClass, { target: 'muse', isOwner: true, optedIn: true, humanApproved: true, laptopOnline: true, freefallObserveEnabled: true });
    assert.equal(m.allowed, false, `${taskClass} must block muse`);
    assert.equal(m.reason, 'target_paused_by_owner:muse');
    assert.equal(m.fallbackAllowed, false);

    const h = evaluateTaskPolicy(taskClass, { target: 'hex', isOwner: true, optedIn: true, humanApproved: true, laptopOnline: true, freefallObserveEnabled: true });
    assert.equal(h.allowed, false, `${taskClass} must block hex`);
    assert.equal(h.reason, 'target_temp_mic_locked:hex');
    assert.equal(h.fallbackAllowed, false);
  }

  // Unknown class fails closed
  const unk = evaluateTaskPolicy('nonexistent_class');
  assert.equal(unk.allowed, false);
  assert.equal(unk.tier, 'T3_human_approval');
  assert.equal(unk.reason, 'unknown_task_class');
  assert.equal(unk.fallbackAllowed, false);

  // T3 owner + human approval
  assert.equal(evaluateTaskPolicy('system_control', { isOwner: false, humanApproved: true }).reason, 'owner_privilege_required');
  assert.equal(evaluateTaskPolicy('system_control', { isOwner: true, humanApproved: false }).reason, 'human_approval_required');
  assert.equal(evaluateTaskPolicy('system_control', { isOwner: true, humanApproved: true }).allowed, true);

  // B25 guest opt-in & self-service privacy bypass
  assert.equal(evaluateTaskPolicy('reminder_schedule', { isGuest: true }).allowed, false);
  assert.equal(evaluateTaskPolicy('reminder_schedule', { isGuest: true, explicitCommand: true }).allowed, true);
  assert.equal(evaluateTaskPolicy('privacy_data', { isGuest: true }).allowed, false);
  assert.equal(evaluateTaskPolicy('privacy_data', { isGuest: true, selfServicePrivacy: true }).allowed, true);

  // local_gui_observe opt-in + laptop online required
  assert.equal(evaluateTaskPolicy('local_gui_observe', { laptopOnline: true }).reason, 'opt_in_gate_off:BRIDGE_ALLOW_FREEFALL_OBSERVE');
  assert.equal(evaluateTaskPolicy('local_gui_observe', { laptopOnline: false, freefallObserveEnabled: true }).reason, 'laptop_required_offline');
  assert.equal(evaluateTaskPolicy('local_gui_observe', { laptopOnline: true, freefallObserveEnabled: true }).allowed, true);

  // Verifiers mapping
  assert.equal(evaluateTaskPolicy('math_physics').requiredVerifier, 'physics_2nd_law');
  assert.equal(evaluateTaskPolicy('chemeng_simulation').requiredVerifier, 'physics_2nd_law');
  assert.equal(evaluateTaskPolicy('medical_literature').requiredVerifier, 'medical_citation_guard');
  assert.equal(evaluateTaskPolicy('code_engineering').requiredVerifier, 'strict_verdict_v1');
  assert.equal(evaluateTaskPolicy('file_artifact').requiredVerifier, 'artifact_receipt');
  assert.equal(evaluateTaskPolicy('fast_chat').requiredVerifier, 'none');

  // Codex ceiling
  assert.equal(evaluateTaskPolicy('code_engineering', { target: 'codex', model: 'gpt-6-sol' }).reason, 'codex_ceiling_exceeded');
  assert.equal(evaluateTaskPolicy('code_engineering', { target: 'codex', reasoning: 'high' }).reason, 'codex_ceiling_exceeded');
  assert.equal(evaluateTaskPolicy('code_engineering', { target: 'codex', reasoning: 'xhigh' }).reason, 'codex_ceiling_exceeded');
  assert.equal(evaluateTaskPolicy('code_engineering', { target: 'codex', model: 'gpt-6-luna', reasoning: 'low' }).allowed, true);
});

test('smart-task-router consults task-taxonomy live and blocks muse/hex requests', () => {
  const env = { GEMINI_API_KEY: 'test-key-placeholder', AI: {} };

  const okRoute = planSmartTaskRoute({
    text: 'Run a CoolProp distillation enthalpy balance',
    env,
    laptopOnline: false,
  });
  assert.equal(okRoute.ok, true);
  assert.equal(okRoute.task_taxonomy.task_class, 'chemeng_simulation');
  assert.equal(okRoute.task_taxonomy.tier, 'T2_local_harness');
  assert.equal(okRoute.task_taxonomy.required_verifier, 'physics_2nd_law');
  assert.equal(okRoute.task_taxonomy.policy_allowed, true);

  const blockedMuse = planSmartTaskRoute({
    text: 'Refactor this Python function',
    env,
    userContext: { requested_target: 'muse' },
  });
  assert.equal(blockedMuse.ok, false);
  assert.equal(blockedMuse.selected, null);
  assert.equal(blockedMuse.task_taxonomy.policy_allowed, false);
  assert.equal(blockedMuse.reason, 'target_paused_by_owner:muse');

  const blockedHex = planSmartTaskRoute({
    text: 'hello',
    env,
    userContext: { requested_target: 'hex' },
  });
  assert.equal(blockedHex.ok, false);
  assert.equal(blockedHex.reason, 'target_temp_mic_locked:hex');
});

test('Flowsheet doc and Global GitHub OSS Launch Kit exist with zero owner secrets or emails', () => {
  const requiredFiles = [
    'docs/SYSTEM-FLOWSHEET-AND-RULES.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'CODE_OF_CONDUCT.md',
    '.github/ISSUE_TEMPLATE/bug_report.yml',
    '.github/ISSUE_TEMPLATE/feature_request.yml',
    '.github/ISSUE_TEMPLATE/config.yml',
    '.github/PULL_REQUEST_TEMPLATE.md',
    'README.md',
  ];

  const emailRe = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  const secretRe = /\b(?:AIza[0-9A-Za-z\-_]{35}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{30,}|xoxb-[0-9A-Za-z\-]{20,})\b/;

  for (const rel of requiredFiles) {
    const abs = join(REPO_ROOT, rel);
    assert.equal(existsSync(abs), true, `missing OSS file: ${rel}`);
    const content = readFileSync(abs, 'utf8');
    assert.ok(content.trim().length > 40, `empty or trivial OSS file: ${rel}`);
    assert.equal(emailRe.test(content), false, `unexpected email address found in ${rel}`);
    emailRe.lastIndex = 0;
    assert.equal(secretRe.test(content), false, `secret pattern found in ${rel}`);
  }

  const flowsheet = readFileSync(join(REPO_ROOT, 'docs/SYSTEM-FLOWSHEET-AND-RULES.md'), 'utf8');
  assert.equal((flowsheet.match(/```mermaid/g) ?? []).length, 3, 'flowsheet must contain 3 Mermaid diagrams');
  assert.match(flowsheet, /flowchart TD/);
  assert.match(flowsheet, /stateDiagram-v2/);
  assert.match(flowsheet, /flowchart LR/);
  assert.match(flowsheet, /lease_generation/);
  assert.match(flowsheet, /output_fingerprint/);
  for (const id of EXPECTED_17_CLASSES) {
    assert.ok(flowsheet.includes(id), `flowsheet missing task class ${id}`);
  }

  const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
  for (const target of [
    'docs/SYSTEM-FLOWSHEET-AND-RULES.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'CODE_OF_CONDUCT.md',
    'docs/PUBLIC-SKILLS-AND-SERVICES.md',
    'docs/FREE-PUBLIC-APIS-CATALOG.md',
    'docs/SELF-HOSTING.md',
    'examples/demo.mjs',
  ]) {
    assert.ok(readme.includes(target), `README.md missing link to ${target}`);
  }
  assert.match(readme, /c5a17926/);
  assert.match(readme, /dcd44fef/);

  const contrib = readFileSync(join(REPO_ROOT, 'CONTRIBUTING.md'), 'utf8');
  assert.match(contrib, /MIT/);
  assert.match(contrib, /Apache-2\.0/);
  assert.match(contrib, /GPL/);
  assert.match(contrib, /AGPL/);

  const coc = readFileSync(join(REPO_ROOT, 'CODE_OF_CONDUCT.md'), 'utf8');
  assert.match(coc, /Contributor Covenant/);
  assert.match(coc, /version 2\.1/);
});
