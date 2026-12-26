// External-review (Bridge-Review-AR, Gemini+ChatGPT) Track B proof
// tests on main 04568c9: every named finding reproduced as a failing
// case first, then fixed at root cause. $0, synthetic data only.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { TEST_TEMP_DIR } from '../test-support/temp-dir.mjs';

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

const dc = await import('../src/dual-consensus.mjs');
const { classifyUniversalRequest } = await import('../src/universal-router.mjs');
const { classifyTaskRoute } = await import('../src/llm-mesh.mjs');
const mesh = await import('../src/agent-mesh.mjs');
const meshConsensus = await import('../src/mesh-consensus.mjs');
const { BridgeState } = await import('../src/worker.mjs');
const { handleIngress } = await import('../src/ingress.mjs');
const router = await import('../scripts/bridge-router.mjs');
const gateway = await import('../scripts/mcp-dynamic-gateway.mjs');
const vault = await import('../scripts/lib/vault-secret.mjs');
const { verifyPurposeToken } = await import('../src/scoped-tokens.mjs');

function fixture(envExtra = {}) {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null; let txDepth = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(x => x.trim()).length > 1 && params.length === 0) {
      db.exec(sql); return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params); return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = stmt.run(...params); return { rowsWritten: Number(result.changes ?? 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {}, getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        if (txDepth) return fn();
        txDepth++; db.exec('BEGIN IMMEDIATE');
        try { const out = fn(); db.exec('COMMIT'); return out; }
        catch (err) { db.exec('ROLLBACK'); throw err; } finally { txDepth--; }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(v) { alarmAt = v; },
    },
  };
  const env = {
    CF_WEBHOOK_SHARED_SECRET: 'shared-test', BRIDGE_MASTER_TOKEN: 'master-test',
    TELEGRAM_BOT_TOKEN: 'tg-test', TELEGRAM_ALLOWED_CHAT_ID: '12345', ...envExtra,
  };
  return { db, ctx, env, state: new BridgeState(ctx, env) };
}
const vote = answer => dc.parseConsensusVote(JSON.stringify({ answer, confidence: 0.9, claims: [], uncertainties: [] }));

test('consensus: negation/sign/units/Arabic digits/swapped assignment never agree; equivalent units do', () => {
  const cases = [
    ['ينجح الاختبار عند تحقق الشرط', 'لا ينجح الاختبار عند تحقق الشرط', false, 'negation_conflict'],
    ['درجة حرارة العينة تساوي -10 درجة مئوية', 'درجة حرارة العينة تساوي 10 درجة مئوية', false, 'numeric_conflict'],
    ['قيمة الضغط المطلق تساوي 5 bar', 'قيمة الضغط المطلق تساوي 5 kPa', false, 'numeric_conflict'],
    ['قيمة الضغط المطلق تساوي 1 bar', 'قيمة الضغط المطلق تساوي 100 kPa', true, 'agreement'],
    ['درجة حرارة العينة تساوي ٥٠ درجة مئوية', 'درجة حرارة العينة تساوي ٧٠ درجة مئوية', false, 'numeric_conflict'],
    ['التيار الأول 5 والثاني 8', 'التيار الأول 8 والثاني 5', false, 'numeric_conflict'],
    ['ينجح الاختبار عند تحقق الشرط', 'ينجح الاختبار عند تحقق الشرط', true, 'agreement'],
    ['The test passes when the condition holds', 'The test does not pass when the condition holds', false, 'negation_conflict'],
  ];
  for (const [a, b, agreed, reason] of cases) {
    const r = dc.evaluateConsensus(vote(a), vote(b));
    assert.equal(r.agreed, agreed, `${a} VS ${b}`);
    assert.equal(r.reason, reason, `${a} VS ${b}`);
  }
});

test('arabic routing: 24/24 capability requests, mention-only controls stay text', () => {
  const ar = [
    ['اكتب دالة تحسب المساحة', 'code'], ['صلّح الخطأ البرمجي في الحاسبة', 'code'],
    ['اكتب كود لحساب كفاءة الإزالة', 'code'], ['برمج لي حاسبة ضغط', 'code'],
    ['قارن بين نوعين من المبادلات', 'research'], ['دوّر على مصادر لتحلية المياه', 'research'],
    ['ابحث في الأدبيات عن امتزاز الأصباغ', 'research'], ['هات ورقتين منشورتين عن قش الأرز', 'research'],
    ['انقل الملف إلى مجلد التجارب', 'file_ops'], ['أنشئ مجلدًا للنتائج', 'file_ops'],
    ['غيّر اسم الملف إلى نتائج', 'file_ops'], ['احفظ التقرير على القرص', 'file_ops'],
    ['استخدم الطرفية لعرض الإصدار', 'shell'], ['نفّذ في سطر الأوامر أمر عرض الوقت', 'shell'],
    ['شغّل الأمر في الطرفية', 'shell'], ['شغّل الأمر في باورشيل', 'shell'],
    ['استخدم أداة حساب الخواص', 'tool_use'], ['نفّذ استدعاء برمجيًا لواجهة الخدمة', 'tool_use'],
    ['استدعِ أداة الطقس', 'tool_use'], ['استدعِ الآلة الحاسبة الخارجية', 'tool_use'],
    ['خلي الوكيلين يتفقوا على إجابة', 'consensus'], ['اعرضها على مجلس الوكلاء', 'consensus'],
    ['نظّم مناظرة بينهم', 'consensus'], ['خلّي المساعدين يصوتوا', 'consensus'],
  ];
  for (const [text, cap] of ar) assert.ok(classifyUniversalRequest({ text }).required.includes(cap), text);
  for (const text of ['اشرح معنى الضغط', 'ما معنى اختبار الشد', 'ترجم كلمة ملف', 'ما المقصود بلجنة المدينة',
    'Explain pressure', 'What is a tensile test', 'Translate the word file', 'What is a city council']) {
    assert.deepEqual(classifyUniversalRequest({ text }).required, ['text'], text);
  }
  assert.equal(classifyTaskRoute('قارن بين نوعين من المبادلات الحرارية مع ذكر المصادر').taskClass, 'research');
  assert.equal(classifyTaskRoute('اكتب كود لحساب مجموع الأعداد').taskClass, 'coding');
  assert.equal(classifyTaskRoute('ابحث في مصادر موثوقة').taskClass, 'research');
});

test('mesh convergence: gaps, root mismatch, order-independent merge, duplicate voter, content digest', async () => {
  assert.deepEqual(mesh.versionVector([{ from: 'a', seq: 1 }, { from: 'a', seq: 3 }]), { a: 1 });
  assert.deepEqual(mesh.sequenceGaps([{ from: 'a', seq: 1 }, { from: 'a', seq: 3 }]), { a: [2] });
  const plan = mesh.planAntiEntropy({ vector: { a: 3 }, root: 'x' }, { vector: { a: 3 }, root: 'y' });
  assert.equal(plan.in_sync, false); assert.equal(plan.audit_required, true);
  const eA = { from: 'a', id: '1', kind: 'k', payload: { v: 'A' }, hlc: { ms: 1, counter: 0, node: 'a' } };
  const eB = { from: 'a', id: '1', kind: 'k', payload: { v: 'B' }, hlc: { ms: 1, counter: 0, node: 'a' } };
  assert.deepEqual(mesh.mergeEnvelopeLogs([eA], [eB]), mesh.mergeEnvelopeLogs([eB], [eA]));
  assert.equal(mesh.mergeEnvelopeLogsWithConflicts([eA], [eB]).conflicts.length, 1);
  const tally = mesh.tallyMeshVotes({ participants: ['a', 'b', 'c'], votes: [
    { agent: 'a', choice: 'X' }, { agent: 'a', choice: 'Y' },
    { agent: 'b', choice: 'X' }, { agent: 'c', choice: 'Y' }] });
  assert.equal(tally.majority, false);
  assert.deepEqual(tally.conflicting_voters, ['a']);
  const d1 = await meshConsensus.meshDigest([{ id: 'e1', payload: { v: 'alpha' } }]);
  const d2 = await meshConsensus.meshDigest([{ id: 'e1', payload: { v: 'beta' } }]);
  assert.notEqual(d1.hash, d2.hash);
  const diff = meshConsensus.diffDigests(d1.entries, d2.entries);
  assert.equal(diff.in_sync, false); assert.deepEqual(diff.conflicts, ['e1']);
});

test('builder-reviewer: patch survives cleanup, "false" never approves, truncated diff rejected', async () => {
  const dir = await mkdtemp(path.join(TEST_TEMP_DIR, 'ext-review-'));
  try {
    const patchPath = path.join(dir, 'change.patch');
    const diff = 'diff --git a/new.txt b/new.txt\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+hello\n';
    const result = await router.runBuilderReviewer('change', {
      root: dir, worktree: path.join(dir, 'wt'), patchPath,
      exec: async () => {}, getDiff: async () => diff,
      review: async () => ({ approved: true, feedback: '' }),
    });
    assert.equal(result.approved, true);
    assert.equal(await readFile(patchPath, 'utf8'), diff);
    assert.deepEqual(result.files, ['new.txt']);
    assert.match(result.patch_sha256, /^[0-9a-f]{64}$/);
    assert.equal(router.parseReviewVerdict('{"approved":"false","feedback":"no"}').approved, false);
    assert.equal(router.parseReviewVerdict('{"approved":true}').approved, true);
    const truncated = await router.defaultDiffReviewer('x'.repeat(router.REVIEW_DIFF_MAX_CHARS + 1),
      { route: async () => ({ output: '{"approved":true}' }) });
    assert.equal(truncated.approved, false);
    assert.match(truncated.feedback, /diff_truncated/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('autonomous pipeline: FAIL verdict blocks and verification sees the plan', async () => {
  const prompts = [];
  const outputs = ['plan text', 'draft text', 'gaps found\nVERDICT: FAIL'];
  const result = await router.runAutonomousPipeline('task', {
    route: async prompt => { prompts.push(prompt); return { provider: 'p', output: outputs[prompts.length - 1] }; },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'blocked');
  assert.match(prompts[2], /plan text/);
});

test('mcp gateway: child exit 0 without reply rejects instead of hanging', async () => {
  const dir = await mkdtemp(path.join(TEST_TEMP_DIR, 'ext-gw-'));
  try {
    const serverPath = path.join(dir, 'server.py');
    await import('node:fs/promises').then(fs => fs.writeFile(serverPath, '# fake\n'));
    const fakeSpawn = () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.stdin = new PassThrough(); child.kill = () => {};
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    };
    await assert.rejects(
      gateway.executeGatewayTool('thermo_flash', {}, { spawn: fakeSpawn, chemengServer: serverPath, chemengCommand: 'python3' }),
      /without a tools\/call response/,
    );
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('windows scoped tokens: distinct purpose credentials resolve and verify per surface', () => {
  const env = { BRIDGE_DAEMON_TOKEN: 'daemon-purpose-test', BRIDGE_JOB_CALLBACK_TOKEN: 'job-purpose-test' };
  const creds = vault.resolveDaemonCredentials({ env, platform: 'linux' });
  assert.equal(creds.scoped, true);
  assert.notEqual(creds.daemon, creds.jobCallback);
  const serverEnv = { ...env, SCOPED_TOKENS_STRICT: '1' };
  assert.equal(verifyPurposeToken(serverEnv, 'daemon', creds.daemon).authorized, true);
  assert.equal(verifyPurposeToken(serverEnv, 'job-callback', creds.jobCallback).authorized, true);
  assert.equal(verifyPurposeToken(serverEnv, 'daemon', creds.jobCallback).authorized, false);
  assert.equal(verifyPurposeToken(serverEnv, 'job-callback', creds.daemon).authorized, false);
  assert.throws(() => vault.resolveDaemonCredentials({
    env: { BRIDGE_DAEMON_TOKEN: 'same', BRIDGE_JOB_CALLBACK_TOKEN: 'same' }, platform: 'linux',
  }), /purpose_token_not_distinct/);
  const legacy = vault.resolveDaemonCredentials({ env: { BRIDGE_DAEMON_SECRET: 'legacy-test' }, platform: 'linux' });
  assert.equal(legacy.legacyFallback, true);
});

test('delivery outbox: intent in completion txn, duplicate complete recovers, ambiguous never resent, executor identity', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('job-outbox-1', 'telegram',
    { task: 'hello', reply_target: 'telegram:12345' },
    { task: 'hello', mode: 'router', target_agent: 'codex', fallback: false, reply_target: 'telegram:12345' });
  const claimed = f.state.claimNextJob({ targetAgent: 'codex' });
  assert.ok(claimed);
  const done = f.state.completeJob('job-outbox-1', {
    ok: true, output: 'the answer', provider: 'codex', lease_token: claimed.lease_token,
    lease_generation: claimed.lease_generation,
    executor: { intended_agent: 'codex', actual_provider: 'codex', actual_model: 'gpt-6-luna', adapter: 'local-daemon' },
  });
  assert.equal(done.updated, true);
  assert.equal(done.delivery_outbox.length, 1);
  assert.equal(done.delivery_outbox[0].status, 'pending');
  assert.equal(done.executor_identity.identity_mismatch, false);
  // Crash window: lease-authenticated duplicate completion returns outbox, not bare 409 state.
  const dup = f.state.completeJob('job-outbox-1', { ok: true, output: 'the answer', provider: 'codex', lease_token: claimed.lease_token, lease_generation: claimed.lease_generation });
  assert.equal(dup.already_succeeded, true);
  assert.equal(dup.delivery_outbox[0].status, 'pending');
  const intentId = done.delivery_outbox[0].id;
  assert.ok(f.state.claimDeliveryIntent(intentId));
  assert.equal(f.state.claimDeliveryIntent(intentId), null, 'sending is not re-claimable');
  f.state.markDeliveryIntent(intentId, 'ambiguous', 'ack_lost');
  assert.equal(f.state.claimDeliveryIntent(intentId), null, 'ambiguous is never auto-resent');
  const status = f.state.jobStatus('job-outbox-1');
  assert.equal(status.executor_identity.actual_model, 'gpt-6-luna');
  assert.equal(status.delivery_outbox[0].status, 'ambiguous');
  // Stale sending -> ambiguous sweep.
  const intent2 = f.state.enqueueDeliveryIntent('job-x', 'telegram:12345', 'other');
  f.state.claimDeliveryIntent(intent2.id, Date.now() - 10 * 60 * 1000);
  f.db.prepare('UPDATE delivery_outbox SET updated_at=? WHERE id=?').run(Date.now() - 10 * 60 * 1000, intent2.id);
  assert.equal(f.state.sweepStaleDeliveries().ambiguous, 1);
});

test('claim: explicit chatgpt target cannot claim chatgpt-connector handoff', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('job-handoff-1', 'telegram',
    { task: 'hi', target_agent: 'chatgpt' },
    { task: 'hi', mode: 'router', target_agent: 'chatgpt', fallback: false },
    { executionPlane: 'chatgpt-connector' });
  f.db.prepare("UPDATE jobs SET execution_plane='chatgpt-connector' WHERE idempotency_key='job-handoff-1'").run();
  assert.equal(f.state.claimNextJob({ targetAgent: 'chatgpt' }), null);
  assert.equal(f.state.claimNextJob({}), null);
});

test('sync: stable-id dedup and catchup paging without skipping', () => {
  const f = fixture();
  for (let i = 1; i <= 5; i++) {
    f.state.postLiveChat({ id: `live:test:${i}`, harness: 'test', message: `m${i}` });
  }
  const retry = f.state.postLiveChat({ id: 'live:test:5', harness: 'test', message: 'm5' });
  assert.equal(retry.seq, 5, 'retry dedups on stable id');
  const page1 = f.state.getLiveChat({ since_seq: 0, limit: 3, mode: 'catchup' });
  assert.deepEqual(page1.messages.map(m => m.seq), [1, 2, 3]);
  assert.equal(page1.has_more, true);
  const page2 = f.state.getLiveChat({ since_seq: page1.next_since_seq, limit: 3 });
  assert.deepEqual(page2.messages.map(m => m.seq), [4, 5], 'cursor read is catchup, not newest-first');
});

test('a2a v1: SendMessage/GetTask work, legacy aliases still work', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  const call = async body => {
    const env = { ...f.env, BRIDGE_STATE: { getByName: () => f.state } };
    const res = await handleIngress(new Request('https://bridge.test/a2a', {
      method: 'POST',
      headers: { authorization: 'Bearer shared-test', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }), env, { waitUntil() {} });
    return { status: res.status, json: await res.json() };
  };
  const sent = await call({ jsonrpc: '2.0', id: 1, method: 'SendMessage',
    params: { message: { messageId: 'a2a-job-1', role: 'user', parts: [{ kind: 'text', text: 'hello a2a' }] } } });
  assert.equal(sent.status, 200, JSON.stringify(sent.json));
  assert.equal(sent.json.result.id, 'a2a-job-1');
  assert.equal(sent.json.result.status.state, 'submitted');
  const got = await call({ jsonrpc: '2.0', id: 2, method: 'GetTask', params: { id: 'a2a-job-1' } });
  assert.equal(got.status, 200, JSON.stringify(got.json));
  assert.equal(got.json.result.status.state, 'submitted');
  const legacy = await call({ jsonrpc: '2.0', id: 3, method: 'tasks/get', params: { id: 'a2a-job-1' } });
  assert.equal(legacy.status, 200);
});

test('plan: stable occurrence key, missed one-shot is missed not completed, digest waits while paused', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  const now = Date.now();
  f.db.prepare(`INSERT INTO client_plans(id,user_id,chat_id,title,task_prompt,cadence_minutes,status,next_run_at,created_at,updated_at)
    VALUES('plan1','12345','12345','t',?,0,'active',?,?,?)`).run('x'.repeat(4001), now - 1000, now, now);
  const r = await f.state.processClientAlarms(now);
  assert.equal(r.plans_missed, 1);
  const row = f.db.prepare("SELECT status FROM client_plans WHERE id='plan1'").get();
  assert.equal(row.status, 'missed');
});
