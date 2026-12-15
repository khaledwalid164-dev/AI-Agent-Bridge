// F1-F5 + Telegram P0 author + quality + consensus deadline regressions.
// Code-only: no gate is flipped, no deploy. Production stays 014b835.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test, { beforeEach } from 'node:test';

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

const {
  parsePublicReachAllowlist, redactPublicReachUrl, resetPublicReachQuotaForTests,
  runPublicReach, validatePublicReachUrl,
} = await import('../src/public-reach.mjs');
const { redactSensitiveText } = await import('../src/security.mjs');
const { detectFalseSuccessOutput } = await import('../src/output-classifier.mjs');
const { FALSE_SUCCESS_TRIGGER_SQL, FALSE_SUCCESS_TRIGGER_MARKER } = await import('../src/false-success-trigger.mjs');
const { deliverReplyTarget } = await import('../src/reply-delivery.mjs');
const { formatTelegramChunks, stripInternalTelegramTags, collapseDegenerateRepetition } = await import('../src/telegram-format.mjs');
const dc = await import('../src/dual-consensus.mjs');
const { BridgeState } = await import('../src/worker.mjs');
const { callGeminiInlineDetailed } = await import('../src/ingress.mjs');
const { isGeminiFilesApiEnabled } = await import('../src/gemini-files.mjs');

beforeEach(() => resetPublicReachQuotaForTests());
const ON = { PUBLIC_REACH_ENABLED: '1', PUBLIC_REACH_ALLOWLIST: 'example.com' };

test('F1 slow-drip body hits the deadline, not just slow headers', async () => {
  const slowBody = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('<title>slow</title>'));
      // never closes: headers arrived, body drips forever
    },
  }), { status: 200, headers: { 'content-type': 'text/html' } });
  const started = Date.now();
  const result = await runPublicReach({
    env: ON, channel: 'web', target: 'https://example.com/slow',
    fetchImpl: slowBody, limits: { fetchTimeoutMs: 60, totalDeadlineMs: 120 },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'timeout');
  assert.ok(Date.now() - started < 2000, 'bounded by deadline');
});

test('F2 quota is consumed per redirect hop', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return new Response(null, { status: 302, headers: { location: '/next' } });
  };
  const result = await runPublicReach({
    env: ON, channel: 'web', target: 'https://example.com/a',
    fetchImpl, limits: { quotaMaxRequests: 2, quotaWindowMs: 60_000 },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'quota_exceeded');
  assert.equal(calls.length, 2, 'third hop never reaches the network');
});

test('F5 IPv6 allowlist branch is reachable; private IPv6 still refused', async () => {
  const hosts = parsePublicReachAllowlist({ PUBLIC_REACH_ALLOWLIST: '2606:4700:4700::1111, [2606:4700:4700::1001], a.com:8443, ::1' });
  assert.ok(hosts.has('2606:4700:4700::1111'));
  assert.ok(hosts.has('2606:4700:4700::1001'));
  assert.equal(hosts.has('a.com:8443'), false);
  const url = validatePublicReachUrl('https://[2606:4700:4700::1111]/x', { allowlist: hosts });
  assert.equal(url.hostname, '[2606:4700:4700::1111]');
  assert.throws(
    () => validatePublicReachUrl('https://[::1]/x', { allowlist: hosts }),
    /private|reserved|invalid IPv6/,
  );
});

test('F4 redaction: pwd/passphrase/jwt/bearer/csrf/otp/cookie/private', () => {
  for (const [input, leaked] of [
    ['pwd=hunter2value', 'hunter2value'],
    ['passphrase=hunter2value', 'hunter2value'],
    ['pass_phrase=hunter2value', 'hunter2value'],
    ['jwt=abc123456value', 'abc123456value'],
    ['auth_jwt=abc123456value', 'abc123456value'],
    ['bearer=abc123456value', 'abc123456value'],
    ['csrf=abc123456value', 'abc123456value'],
    ['xsrf=abc123456value', 'abc123456value'],
    ['otp_code=123456', '123456'],
    ['session_cookie=abc123456value', 'abc123456value'],
    ['private=abc123456value', 'abc123456value'],
    ['authJwt=abc123456value', 'abc123456value'],
    ['sessionCookie=abc123456value', 'abc123456value'],
  ]) {
    const out = redactSensitiveText(input, [], 999);
    assert.ok(!out.includes(leaked), `${input} -> ${out}`);
    assert.match(out, /\[REDACTED\]/);
  }
  // Controls stay visible.
  assert.equal(redactSensitiveText('tokenCount=5', [], 999), 'tokenCount=5');
  assert.equal(redactSensitiveText('passwordHint=blue', [], 999), 'passwordHint=blue');
  // Reach URL query redaction covers the same names.
  const redacted = redactPublicReachUrl('https://example.com/p?pwd=a1&jwt=b2&csrf=c3&otp=d4&cookie=e5&private=f6&bearer=g7&passphrase=h8&ok=visible');
  for (const leaked of ['a1', 'b2', 'c3', 'd4', 'e5', 'f6', 'g7', 'h8']) {
    assert.ok(!redacted.includes(`=${leaked}`), redacted);
  }
  assert.match(redacted, /ok=visible/);
});

test('F3 spaced XML mixed: JS and SQL trigger agree', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, result_json TEXT, last_error TEXT, provider TEXT, exit_code INTEGER)');
  db.exec(FALSE_SUCCESS_TRIGGER_SQL);
  assert.ok(FALSE_SUCCESS_TRIGGER_SQL.includes(FALSE_SUCCESS_TRIGGER_MARKER));
  db.prepare("INSERT INTO jobs VALUES ('j1','running',NULL,NULL,NULL,NULL)").run();
  const sqlInvalid = (s) => {
    try {
      db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='gemini', exit_code=0 WHERE id='j1'")
        .run(JSON.stringify(s));
      db.prepare("UPDATE jobs SET status='running' WHERE id='j1'").run();
      return false;
    } catch { return true; }
  };
  for (const s of ['<status>mixed</status>', '< status > mixed </ status >',
    '<status>\n mixed \n</status>', '<status>mixed_results</status>',
    '< status > mixed results </ status >', '<verdict> mixed </verdict>']) {
    assert.equal(detectFalseSuccessOutput(s).invalid, true, `JS ${s}`);
    assert.equal(sqlInvalid(s), true, `SQL ${s}`);
  }
  for (const s of ['<status>partial</status>', 'status: partial', '< status > degraded </ status >']) {
    assert.equal(detectFalseSuccessOutput(s).invalid, false, `JS ${s}`);
    assert.equal(sqlInvalid(s), false, `SQL ${s}`);
  }
  db.close();
});

async function captureTelegram(deliverArgs) {
  const sent = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }), headers: { get: () => null } };
  };
  try {
    const result = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 't' }, replyTarget: 'telegram:123:9',
      idempotencyKey: 'k', taskSummary: 'x', ok: true, provider: 'gemini',
      ...deliverArgs,
    });
    assert.equal(result.delivered, true);
    return sent.map((s) => s.text).join('\n');
  } finally { globalThis.fetch = orig; }
}

test('P0 body.author cannot impersonate; trusted job author binds', async () => {
  const spoofed = await captureTelegram({
    resultSummary: 'hello', body: { author: 'Muse' },
  });
  assert.ok(!spoofed.includes('[Muse]'), spoofed);
  const bound = await captureTelegram({
    resultSummary: 'hello', body: { author: 'Instinct' }, trustedAuthorAgent: 'muse',
  });
  assert.match(bound, /^\[Muse\]/);
  assert.ok(!bound.includes('[Instinct]'), bound);
  const unknown = await captureTelegram({
    resultSummary: 'hello', trustedAuthorAgent: 'not-an-agent',
  });
  assert.ok(!unknown.includes('[not-an-agent]'), unknown);
});

test('quality: internal markers/reasoning stripped, repetition collapsed, direct answer kept', async () => {
  assert.equal(stripInternalTelegramTags('[Bridge succeeded]\nDirect answer.'), 'Direct answer.');
  assert.equal(stripInternalTelegramTags('<think>secret plan</think>Direct answer.'), 'Direct answer.');
  assert.equal(stripInternalTelegramTags('Reasoning: step one\nmore reasoning\n\nDirect answer.'), 'Direct answer.');
  assert.equal(stripInternalTelegramTags('Internal reasoning: blah\nAnswer: Cairo.'), 'Cairo.');
  assert.equal(stripInternalTelegramTags('<thinking>unclosed leak'), '');
  assert.equal(
    stripInternalTelegramTags('Cairo is the capital. Cairo is the capital. Cairo is the capital. Cairo is the capital.'),
    'Cairo is the capital.',
  );
  assert.equal(collapseDegenerateRepetition('loop phrase here loop phrase here loop phrase here loop phrase here end'),
    'loop phrase here end');
  assert.equal(stripInternalTelegramTags('same\nsame\nsame\nsame\ndifferent'), 'same\nsame\ndifferent');
  // Screenshot shape end-to-end through delivery: no tag, no reasoning, no loop.
  const sent = await captureTelegram({
    resultSummary: '[Bridge succeeded]\n<think>plan</think>الاستهلاك ١٢ دولار. الاستهلاك ١٢ دولار. الاستهلاك ١٢ دولار. الاستهلاك ١٢ دولار.',
    body: { author: 'Muse' },
  });
  assert.ok(!sent.includes('[Bridge'), sent);
  assert.ok(!sent.includes('plan'), sent);
  assert.equal(sent.split('الاستهلاك').length - 1, 1, sent);
  const [html] = formatTelegramChunks('[Bridge failed]\n**Direct** answer.');
  assert.ok(!html.includes('[Bridge'));
  assert.match(html, /<b>Direct<\/b> answer\./);
});

function consensusFixture() {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null; let txDepth = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter((x) => x.trim()).length > 1 && params.length === 0) {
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
  const env = { TELEGRAM_BOT_TOKEN: 't', TELEGRAM_ALLOWED_CHAT_ID: '12345' };
  return { db, state: new BridgeState(ctx, env) };
}
const vote = (answer, confidence = 0.9) => JSON.stringify({ answer, confidence, claims: [], uncertainties: [] });

test('consensus deadline: late vote decides with pending named, no escalation', () => {
  assert.equal(dc.consensusDeadlineExpired({ updated_at: 1000 }, 1000 + dc.CONSENSUS_DEADLINE_MS), true);
  assert.equal(dc.consensusDeadlineExpired({ updated_at: 1000 }, 1000 + dc.CONSENSUS_DEADLINE_MS - 1), false);
  assert.equal(dc.consensusDeadlineExpired({}, Date.now()), false);
  const f = consensusFixture();
  f.state.createConsensusSession({ sessionId: 'tg-d1', question: 'q', replyTarget: 'telegram:12345:1' });
  // Age the session past the deadline, then one vote arrives.
  f.db.prepare('UPDATE consensus_sessions SET updated_at=? WHERE session_id=?')
    .run(Date.now() - dc.CONSENSUS_DEADLINE_MS - 1000, 'tg-d1');
  const fin = f.state.recordConsensusVote({
    sessionId: 'tg-d1', agent: 'muse', round: 1, ok: true,
    output: vote('The capital of Egypt is Cairo, its largest city.'),
  });
  assert.equal(fin.action, 'final');
  assert.equal(fin.outcome, 'single_agent');
  assert.match(fin.text, /Instinct/);
});

test('14-19.5MiB gate decision: Files leg exact-1 only, gate-off honest provider_too_large', async () => {
  assert.equal(isGeminiFilesApiEnabled({}), false);
  assert.equal(isGeminiFilesApiEnabled({ GEMINI_FILES_API_ENABLED: 'true' }), false);
  assert.equal(isGeminiFilesApiEnabled({ GEMINI_FILES_API_ENABLED: '1' }), true);
  const bytes = new Uint8Array(15 * 1024 * 1024);
  const off = await callGeminiInlineDetailed(
    { GEMINI_API_KEY: 'fixture' }, bytes, 'image/jpeg', 'describe',
  );
  assert.equal(off.text, null);
  assert.equal(off.status, 'unsupported');
  assert.equal(off.reason, 'provider_too_large');
});
