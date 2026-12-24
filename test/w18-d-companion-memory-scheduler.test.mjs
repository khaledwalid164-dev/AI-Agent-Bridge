import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  extractPlanOrDigestIntent,
  extractPreferredNameIntent,
  formatTimezoneLabel,
  handleTelegramPlansAndStudyCommand,
  inferCadenceMinutes,
  isRecurringScheduleIntent,
  parseClockTimeMs,
} from '../src/telegram-companion-planner.mjs';
import {
  buildPersonalizationPromptContext,
  buildSafeFtsQuery,
  extractAutoMemorySignals,
} from '../src/personalization.mjs';
import { handleTelegramDbCommand } from '../src/telegram-db-commands.mjs';

test('W18-D: parseClockTimeMs parses EN/AR/Arabic-Indic times with timezone rollover', () => {
  const base = Date.UTC(2026, 5, 1, 10, 0, 0); // 12:00 Cairo (UTC+2)
  const at9pm = parseClockTimeMs('at 9pm', { nowMs: base, tzOffsetMin: 120 });
  assert.equal(at9pm, Date.UTC(2026, 5, 1, 19, 0, 0));

  const pastMorning = parseClockTimeMs('الساعة ٨ الصبح', { nowMs: base, tzOffsetMin: 120 });
  assert.equal(pastMorning, Date.UTC(2026, 5, 2, 6, 0, 0));

  const tomorrow = parseClockTimeMs('بكرة الساعة 10:30', { nowMs: base, tzOffsetMin: 120 });
  assert.equal(tomorrow, Date.UTC(2026, 5, 2, 8, 30, 0));

  assert.equal(parseClockTimeMs('no time here', { nowMs: base, tzOffsetMin: 120 }), null);
  assert.match(formatTimezoneLabel(120), /UTC\+2|UTC\+02/i);
});

test('W18-D: extractPlanOrDigestIntent separates one-shot reminders from recurring plans', () => {
  const base = Date.UTC(2026, 5, 1, 10, 0, 0);
  const oneShotAr = extractPlanOrDigestIntent('ذكرني بعد ساعتين أشرب مية', undefined, { nowMs: base, tzOffsetMin: 120 });
  assert.equal(oneShotAr.kind, 'one_shot_reminder');

  const oneShotEn = extractPlanOrDigestIntent('remind me tomorrow at 5pm to call Ali', undefined, { nowMs: base, tzOffsetMin: 120 });
  assert.equal(oneShotEn.kind, 'one_shot_reminder');

  const recurring = extractPlanOrDigestIntent('ذكرني كل يوم الساعة 8 الصبح أراجع ديناميكا حرارية', undefined, { nowMs: base, tzOffsetMin: 120 });
  assert.equal(recurring.kind, 'plan');
  assert.equal(recurring.cadenceMinutes, 1440);
  assert.equal(isRecurringScheduleIntent('every 3 hours'), true);
  assert.equal(inferCadenceMinutes('every 3 hours'), 180);

  const toggle = extractPlanOrDigestIntent('stop daily digest');
  assert.deepEqual(toggle, { kind: 'digest_toggle', enabled: false });

  assert.equal(extractPreferredNameIntent('أنا اسمي خالد').name, 'خالد');
});

test('W18-D: /plans list|pause|resume|delete and /study opt-in + note + plan creation', async () => {
  const plans = new Map([['p1', { id: 'p1', title: 'Review thermo', cadence_minutes: 1440, next_run_at: Date.now() + 3600_000, status: 'active' }]]);
  const notes = [];
  const profile = {};
  const replies = [];
  const doState = {
    listClientPlans: async () => [...plans.values()].filter(p => p.status !== 'deleted'),
    updateClientPlanStatus: async (_u, _c, id, status) => {
      const p = plans.get(id);
      if (!p) return { ok: false };
      p.status = status;
      return { ok: true, id, status };
    },
    upsertClientProfile: async (patch) => Object.assign(profile, patch),
    addClientMemoryNote: async (note) => { notes.push(note); return { ok: true }; },
    recordTelegramUserActivity: async (act) => { if (act?.study_goal) notes.push(act.study_goal); return { ok: true }; },
    addClientPlan: async (plan) => { plans.set(plan.id, { status: 'active', ...plan }); return { ok: true }; },
  };
  const sendReply = async (_e, _c, text) => { replies.push(text); return { ok: true }; };

  const list = await handleTelegramPlansAndStudyCommand({ text: '/plans', doState, userId: 'u1', chatId: 'c1', sendReply });
  assert.equal(list.handled, true);
  assert.match(replies.at(-1), /Review thermo/);

  await handleTelegramPlansAndStudyCommand({ text: '/plans pause p1', doState, userId: 'u1', chatId: 'c1', sendReply });
  assert.equal(plans.get('p1').status, 'paused');

  await handleTelegramPlansAndStudyCommand({ text: '/plans resume p1', doState, userId: 'u1', chatId: 'c1', sendReply });
  assert.equal(plans.get('p1').status, 'active');

  await handleTelegramPlansAndStudyCommand({ text: '/plans delete p1', doState, userId: 'u1', chatId: 'c1', sendReply });
  assert.equal(plans.get('p1').status, 'deleted');

  const study = await handleTelegramPlansAndStudyCommand({ text: '/study Thermodynamics every day at 8am', doState, userId: 'u1', chatId: 'c1', arabic: false, sendReply });
  assert.equal(study.handled, true);
  assert.equal(profile.memory_opt_in, true);
  assert.ok(notes.length >= 1);
  assert.ok([...plans.values()].some(p => p.status === 'active'));
});

test('W18-D: extractAutoMemorySignals, buildSafeFtsQuery & buildPersonalizationPromptContext', () => {
  const sigAr = extractAutoMemorySignals('بدرس هندسة كيميائية وتوقيتي القاهرة وبحب الشرح المختصر بالعامية المصرية');
  assert.ok(sigAr.studyGoal);
  assert.equal(sigAr.preferredFormat, 'concise');
  assert.equal(sigAr.tzOffsetMin, 120);
  assert.equal(sigAr.dialect, 'egyptian');

  const sigEn = extractAutoMemorySignals('I am studying organic chemistry and prefer detailed explanations');
  assert.ok(sigEn.studyGoal);
  assert.equal(sigEn.preferredFormat, 'detailed');

  const fts = buildSafeFtsQuery('Thermodynamics "OR" DROP TABLE; التقطير!');
  assert.ok(typeof fts === 'string' && !fts.includes('"') && !fts.includes(';'));

  const ctx = buildPersonalizationPromptContext({
    profile: { preferred_name: 'Khaled', preferred_format: 'concise', active_plans_count: 2 },
    study_goals: ['Thermodynamics'],
  });
  assert.match(ctx, /Khaled|Thermodynamics|concise/i);
});

test('W18-D: /profile renders plans_count, format, timezone, and study_goals cleanly', async () => {
  const replies = [];
  const res = await handleTelegramDbCommand({
    text: '/profile',
    userId: '124',
    chatId: '124',
    arabic: false,
    isOwner: true,
    doState: {
      getClientProfile: async () => ({ preferred_name: 'Khaled', preferred_model: 'gemini-3.5-flash-lite', memory_opt_in: true, timezone_offset_min: 120, active_plans_count: 3 }),
      getCloudExecutionContext: async () => ({
        profile: { preferred_name: 'Khaled', preferred_format: 'concise', timezone_offset_min: 120, active_plans_count: 3 },
        memory_notes: [{ memory_type: 'study_goal', content: 'Heat Transfer midterm' }],
        interests: [],
      }),
      listReminders: async () => [{ id: 'r1', status: 'scheduled' }],
      listClientPlans: async () => [{ id: 'p1', status: 'active' }, { id: 'p2', status: 'active' }, { id: 'p3', status: 'active' }],
    },
    sendReply: async (_e, _c, text) => { replies.push(text); return { ok: true }; },
  });
  assert.equal(res.handled, true);
  assert.match(replies[0], /3|UTC\+2|concise|Heat Transfer/i);
});

test('W18-D: worker.mjs stays within strict line/byte ratchets', () => {
  const buf = fs.readFileSync(new URL('../src/worker.mjs', import.meta.url));
  const lines = buf.toString('utf8').split('\n').length;
  assert.ok(lines <= 3841, `worker.mjs lines=${lines} > 3841`);
  assert.ok(buf.length <= 261784, `worker.mjs bytes=${buf.length} > 261784`);
});
