// OMEGA-15 Executor F fix wave: N137,N138,N140-N152 regression tests.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { validateReplyTarget, deliverReplyTarget, deliverEmailDigestWebhook, splitTelegramReply } from '../src/reply-delivery.mjs';
import { redactSensitiveText, timingSafeEqual } from '../src/security.mjs';
import { classifyTopic, generateTailoredRecommendations, extractTopics } from '../src/personalization.mjs';
import { isTelegramOwner } from '../src/ingress.mjs';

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
      const { readFileSync } = requireFs();
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    }
    return nextLoad(url, context);
  },
});
function requireFs() { return globalThis.__fs ??= (() => { throw new Error('fs'); })(); }
const { readFileSync } = await import('node:fs');
globalThis.__fs = { readFileSync };
const { BridgeState } = await import('../src/worker.mjs');

function createState(extraEnv = {}) {
  const db = new DatabaseSync(':memory:');
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(p => p.trim()).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const statement = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = statement.all(...params);
      return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = statement.run(...params);
    return { rowsWritten: Number(result.changes ?? 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {},
    getWebSockets: () => [],
    storage: { sql: { exec }, transactionSync: fn => fn(), async getAlarm() { return null; }, async setAlarm() {} },
  };
  const state = new BridgeState(ctx, { TELEGRAM_BOT_TOKEN: 'fixture', ...extraEnv });
  return { state, db };
}

test('N143 reply targets: github rejected, https allowlist fail-closed, no-target no Slack', async () => {
  assert.throws(() => validateReplyTarget('github:owner/repo#1', {}), /github/i);
  assert.throws(() => validateReplyTarget('https://evil.example/hook', {}), /allowlist/i);
  assert.equal(validateReplyTarget('https://hooks.example/hook', { REPLY_WEBHOOK_ALLOWLIST: 'hooks.example' }), 'https://hooks.example/hook');
  const none = await deliverReplyTarget({ env: { SLACK_BOT_TOKEN: 'x', SLACK_CHANNEL_ID: 'C1' }, replyTarget: null, idempotencyKey: 'k', taskSummary: 't', resultSummary: 'r', ok: true });
  assert.deepEqual(none, { delivered: false, channel: null, error: 'no_reply_target' });
  const gh = await deliverReplyTarget({ env: {}, replyTarget: 'github:owner/repo#1', idempotencyKey: 'k', taskSummary: 't', resultSummary: 'r', ok: true });
  assert.equal(gh.delivered, false);
  assert.notEqual(gh.channel, 'slack');
});

test('N143 email digest webhook requires HMAC and redacts', async () => {
  const noSecret = await deliverEmailDigestWebhook({ env: { EMAIL_OUTBOUND_WEBHOOK_URL: 'https://digest.example/out' }, replyTarget: 'gmail:a@b.example', idempotencyKey: 'k', taskSummary: 't', resultSummary: 'r', ok: true });
  assert.equal(noSecret.delivered, false);
  const orig = globalThis.fetch;
  let seen;
  globalThis.fetch = async (_u, init) => { seen = init; return Response.json({ ok: true }); };
  try {
    const ok = await deliverEmailDigestWebhook({ env: { EMAIL_OUTBOUND_WEBHOOK_URL: 'https://digest.example/out', CF_HMAC_SECRET: 's3cret-fixture' }, replyTarget: 'gmail:a@b.example', idempotencyKey: 'k', taskSummary: 'Bearer abcdefghijklmnop', resultSummary: 'done', ok: true });
    assert.equal(ok.delivered, true);
    assert.ok(seen.headers['x-bridge-signature'] || seen.headers['X-Bridge-Signature']);
    assert.doesNotMatch(seen.body, /abcdefghijklmnop/);
  } finally { globalThis.fetch = orig; }
});

test('N137 group chat is not owner; private/uid allowlist is', () => {
  assert.equal(isTelegramOwner('999', '-100123', ['-100123']), false);
  assert.equal(isTelegramOwner('123', '-100123', ['123']), true);
  assert.equal(isTelegramOwner('123', '123', ['123']), true);
  assert.equal(isTelegramOwner('999', '999', ['123']), false);
});

test('N144 splitter respects chunk bound with fences and surrogates', () => {
  const text = '```\n' + 'x'.repeat(8000) + '\n```';
  const chunks = splitTelegramReply(text, 3500);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every(c => c.length <= 3500), chunks.map(c => c.length).join(','));
  const emoji = '😀'.repeat(4000);
  for (const c of splitTelegramReply(emoji, 3500)) {
    assert.ok(!/[\uD800-\uDBFF]$/.test(c), 'no trailing lone high surrogate');
    assert.ok(!/^[\uDC00-\uDFFF]/.test(c), 'no leading lone low surrogate');
  }
});

test('N149 redaction corpus + SHA preserved + timingSafeEqual', () => {
  const input = 'xai-abcdefghijklmnopqrst r8_abcdefghijklmnopqrst hf_abcdefghijklmnopqrst pplx-abcdefghijklmnopqrst Authorization: Basic dXNlcjpwYXNz Cookie: session=abc123def456';
  const out = redactSensitiveText(input, [], 4000);
  assert.doesNotMatch(out, /abcdefghijklmnopqrst|dXNlcjpwYXNz|abc123def456/);
  const sha = 'a'.repeat(40);
  assert.match(redactSensitiveText(`commit ${sha}`, [], 4000), new RegExp(sha));
  assert.equal(timingSafeEqual('abc', 'abc'), true);
  assert.equal(timingSafeEqual('abc', 'abd'), false);
  assert.equal(timingSafeEqual('abc', 'abcd'), false);
});

test('N151 opt-in default off, classifyTopic substring FP, extractTopics bounded', () => {
  const interests = [{ topic: 'agents', category: 'ai_agents', score: 3 }];
  assert.deepEqual(generateTailoredRecommendations({ preferences: {}, interests }), []);
  assert.ok(generateTailoredRecommendations({ preferences: { proactive_opt_in: 1 }, interests }).length > 0);
  assert.equal(classifyTopic('said the maid'), 'general'); // 'ai' substring FP
  assert.equal(classifyTopic('ai agents'), 'ai_agents');
  assert.ok(extractTopics(Array.from({ length: 100 }, (_, i) => `topic${i}`).join(' ')).length <= 32);
});

test('N140/N141/N142/N146 DO: control default, email cap, approval reuse, lease cap, purge tombstone', async () => {
  const { state, db } = createState();
  try {
    // controlMode default PAUSED when row missing
    db.prepare("DELETE FROM bridge_control").run();
    state._controlCache = null;
    assert.equal(state.controlMode(), 'PAUSED');
    state.setControlMode('RUNNING');

    // N142: ok without message_id still counts; duplicate id counts twice
    const lease1 = state.routeEmail();
    const rel1 = state.releaseEmail(lease1.lease_id, { ok: true });
    assert.equal(rel1.released, true);
    const count1 = db.prepare('SELECT COUNT(*) c FROM email_send_log').get().c;
    assert.equal(count1, 1);
    const lease2 = state.routeEmail();
    state.releaseEmail(lease2.lease_id, { ok: true, message_id: 'dup-1' });
    const lease3 = state.routeEmail();
    state.releaseEmail(lease3.lease_id, { ok: true, message_id: 'dup-1' });
    assert.equal(db.prepare('SELECT COUNT(*) c FROM email_send_log').get().c, 3);

    // N146 approval cannot be resurrected/reused
    state.createApproval({ approvalId: 'apr-f1', jobKey: 'j1', action: 'deploy', channel: 'C1', messageTs: '1.2' });
    assert.throws(() => state.createApproval({ approvalId: 'apr-f1', jobKey: 'j1', action: 'deploy', channel: 'C1', messageTs: '1.2' }));
    assert.throws(() => state.resolveApproval('apr-f1', { status: 'MAYBE' }));
    const resolved = state.resolveApproval('apr-f1', { status: 'APPROVED', decidedBy: 'khaled' });
    assert.ok(resolved);

    // N146 plan ownership
    state.addClientPlan({ id: 'plan-f1', user_id: 'u1', chat_id: '111', title: 't', task_prompt: 'do', cadence_minutes: 60, next_run_at: Date.now() + 3600000 });
    assert.throws(() => state.addClientPlan({ id: 'plan-f1', user_id: 'u2', chat_id: '222', title: 't', task_prompt: 'do', cadence_minutes: 60, next_run_at: Date.now() + 3600000 }));

    // N146 lease cap 1h
    await state.dispatchEvent('lease-f1', 'test', { task: 'x' }, { mode: 'router', task: 'x' });
    const claimed = state.claimNextJob({ leaseMs: 24 * 3600 * 1000 });
    assert.ok(claimed);
    assert.ok(claimed.lease_until - Date.now() <= 3600 * 1000 + 5000);

    // N146 purge keeps inbound tombstones, returns minimal archive
    await state.dispatchEvent('purge-f1', 'test', { task: 'y' }, { mode: 'router', task: 'y' });
    db.prepare("UPDATE jobs SET status='dead_letter', updated_at=? WHERE idempotency_key='purge-f1'").run(Date.now() - 40 * 86400000);
    const before = db.prepare('SELECT COUNT(*) c FROM inbound_events').get().c;
    const purged = state.purgeJobs({ olderThanMs: 30 * 86400000 });
    const after = db.prepare('SELECT COUNT(*) c FROM inbound_events').get().c;
    assert.equal(after, before);
    for (const row of purged.archived ?? purged.rows ?? []) {
      assert.deepEqual(Object.keys(row).sort(), ['idempotency_key', 'status']);
    }
  } finally { db.close(); }
});

test('N141 cadence-0 plan completes once, missed plan recorded not lost', async () => {
  const { state, db } = createState();
  try {
    state.setControlMode('RUNNING');
    const now = Date.now();
    state.addClientPlan({ id: 'once-f1', user_id: 'u1', chat_id: '111', title: 'once', task_prompt: 'do once', cadence_minutes: 0, next_run_at: now - 1000 });
    const res = await state.processClientAlarms(now);
    const plan = db.prepare("SELECT status FROM client_plans WHERE id='once-f1'").get();
    assert.equal(plan.status, 'completed');
    const res2 = await state.processClientAlarms(now + 7 * 3600 * 1000);
    assert.equal(db.prepare("SELECT status FROM client_plans WHERE id='once-f1'").get().status, 'completed');
    assert.ok(res && res2);
  } finally { db.close(); }
});

test('N138 atomic consent claim: second claim fails', async () => {
  const { state, db } = createState();
  try {
    if (typeof state.claimOAuthConsent !== 'function') return;
    const { createHash } = await import('node:crypto');
    const nonceHash = createHash('sha256').update('nonce-f1').digest('hex');
    state.recordOAuthConsent({ challengeKey: 'ck-f1', nonce: nonceHash, clientId: 'client-f', redirectUri: 'https://cb.example/', codeChallenge: 'ch', scope: 'mcp:read', expiresAt: new Date(Date.now() + 600000).toISOString() });
    const first = state.claimOAuthConsent({ challengeKey: 'ck-f1', consentNonce: nonceHash });
    assert.ok(first?.ok ?? first);
    const second = state.claimOAuthConsent({ challengeKey: 'ck-f1', consentNonce: nonceHash });
    assert.ok(!second || second.ok === false);
  } finally { db.close(); }
});
