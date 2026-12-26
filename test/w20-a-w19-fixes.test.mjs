import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { buildAnimatedConceptGif } from '../src/telegram-gif-encoder.mjs';
import { handleTelegramDbCommand } from '../src/telegram-db-commands.mjs';
import {
  formatTimezoneLabel,
  handleTelegramPlansAndStudyCommand,
  parseClockTimeMs,
  resolveProfileTimezone,
} from '../src/telegram-companion-planner.mjs';
import {
  deliverDirectCommandReply,
  ensureTelegramReceiptsSchema,
  getTelegramUpdateReceipt,
  markTelegramReceiptReply,
  recordTelegramEffectReceipt,
} from '../src/telegram-receipts.mjs';
import {
  MAX_REDIRECTS,
  MAX_TOTAL_SUBREQUESTS,
  MAX_URLS,
  extractTelegramUrlExcerpts,
  inspectSpecializedUrl,
} from '../src/telegram-url-inspector.mjs';
import { buildOrganizedHtmlDocument } from '../src/telegram-report-builder.mjs';
import { handleEdgeDashboardRequest } from '../src/edge-dashboard.mjs';
import { runDoTx } from '../src/worker-wave11-helpers.mjs';
import { classifyResponseDepth } from '../src/telegram-response-depth.mjs';

function makeSqlAdapter(db) {
  return {
    exec(query, ...params) {
      const stmt = db.prepare(query);
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows, rowsWritten: 0, changes: 0 };
      }
      const res = stmt.run(...params);
      const changes = Number(res?.changes ?? 0);
      return { toArray: () => [], rowsWritten: changes, changes };
    },
  };
}

test('W19-01: default buildAnimatedConceptGif is 160x120, 8 frames, O(1) table clear, < 25ms in Node', () => {
  // 1 warmup call before measuring median of 3 calls to avoid cold-JIT variance
  buildAnimatedConceptGif({ title: 'Warmup GIF', prompt: 'warmup' });
  const timings = [];
  let gif = null;
  for (let i = 0; i < 3; i += 1) {
    const t0 = performance.now();
    gif = buildAnimatedConceptGif({ title: 'Fast GIF', prompt: 'quantum wave' });
    timings.push(performance.now() - t0);
  }
  timings.sort((a, b) => a - b);
  const median = timings[1];

  assert.ok(gif instanceof Uint8Array);
  assert.equal(new TextDecoder('ascii').decode(gif.subarray(0, 6)), 'GIF89a');
  const width = gif[6] | (gif[7] << 8);
  const height = gif[8] | (gif[9] << 8);
  assert.equal(width, 160);
  assert.equal(height, 120);
  assert.equal(gif[gif.length - 1], 0x3b);
  assert.ok(median < 25, `expected default GIF median < 25ms, took ${median.toFixed(2)}ms`);
});

test('W19-02: /remember and /study reject AWS AKIA, Groq gsk_, Stripe sk_live_/rk_live_, HF hf_, JWT, TG bot tokens, and PEM keys', async () => {
  let mutated = false;
  const doState = {
    getClientProfile: async () => null,
    setClientMemoryOptIn: async () => { mutated = true; },
    upsertClientProfile: async () => { mutated = true; },
    addClientPlan: async () => { mutated = true; },
    recordTelegramUserActivity: async () => { mutated = true; },
  };
  const sendReply = async () => true;

  const secrets = [
    ['AKIA', 'IOSFODNN7EXAMPLE'].join(''),
    ['gsk', '_', 'abcdefghijklmnopqrstuvwxyz0123'].join(''),
    ['sk', '_live_', '51AbCdEfGhIjKlMnOpQrStUvWx'].join(''),
    ['rk', '_live_', '51AbCdEfGhIjKlMnOpQrStUvWx'].join(''),
    ['hf', '_', 'AbCdEfGhIjKlMnOpQrStUvWxYz1234'].join(''),
    ['eyJ', 'hbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', '.', 'SflKxwRJSMe'].join(''),
    ['123456789', ':', 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'].join(''),
    ['-----B', 'EGIN EC PRIVATE KEY-----\nMIIE...'].join(''),
  ];

  for (const s of secrets) {
    const remRes = await handleTelegramDbCommand({
      text: `/remember my key is ${s}`,
      doState,
      userId: 'u1',
      chatId: 'c1',
      sendReply,
    });
    assert.equal(remRes.saved, false, `expected /remember to reject secret shape: ${s.slice(0, 12)}`);

    const studyRes = await handleTelegramPlansAndStudyCommand({
      text: `/study topic ${s}`,
      doState,
      userId: 'u1',
      chatId: 'c1',
      sendReply,
    });
    assert.equal(studyRes.saved, false, `expected /study to reject secret shape: ${s.slice(0, 12)}`);
  }
  assert.equal(mutated, false);
});

test('W19-03 & W19-12: UTC 0 timezone preserved, IANA timezone supported, and /profile bounds reminder listing', async () => {
  const base = Date.UTC(2026, 5, 1, 10, 0, 0);
  const utcInfo = resolveProfileTimezone({ timezone_offset_min: 0 }, 120, base);
  assert.equal(utcInfo.tzOffsetMin, 0);
  assert.equal(utcInfo.label, 'UTC');
  assert.equal(formatTimezoneLabel(0), 'UTC');

  // 14:00 UTC when timezone_offset_min === 0 (must NOT treat 0 as falsy 120)
  assert.equal(parseClockTimeMs('at 14:00', { nowMs: base, tzOffsetMin: utcInfo.tzOffsetMin }), Date.UTC(2026, 5, 1, 14, 0, 0));

  // IANA timezone via Intl.DateTimeFormat (America/New_York is UTC-4 in June)
  const nyInfo = resolveProfileTimezone({ timezone: 'America/New_York' }, 120, base);
  assert.equal(nyInfo.tzOffsetMin, -240);
  assert.equal(nyInfo.timeZone, 'America/New_York');
  assert.match(nyInfo.label, /America\/New_York/);

  const nyClock = parseClockTimeMs('at 9am', { nowMs: base, timeZone: 'America/New_York' });
  assert.equal(nyClock, Date.UTC(2026, 5, 1, 13, 0, 0)); // 9am EDT = 13:00 UTC

  // /plans list respects timezone_offset_min: 0 instead of defaulting to UTC+2
  const planReplies = [];
  await handleTelegramPlansAndStudyCommand({
    text: '/plans list',
    userId: 'u_utc',
    chatId: 'c_utc',
    doState: {
      getClientProfile: async () => ({ timezone_offset_min: 0 }),
      listClientPlans: async () => [{ id: 'p1', title: 'UTC task', cadence_minutes: 1440, next_run_at: Date.UTC(2026, 5, 1, 14, 0, 0), status: 'active' }],
    },
    sendReply: async (_e, _c, txt) => { planReplies.push(txt); return true; },
  });
  assert.match(planReplies[0], /2026-06-01 14:00 \(UTC\)/);

  // /profile passes limit: 50 to listReminders and supports IANA timezone
  let capturedReminderOpts = null;
  const profileReplies = [];
  await handleTelegramDbCommand({
    text: '/profile',
    userId: 'u_ny',
    chatId: 'c_ny',
    doState: {
      getClientProfile: async () => ({ preferred_name: 'Maya', timezone: 'America/New_York', memory_opt_in: true }),
      listReminders: async (opts) => {
        capturedReminderOpts = opts;
        return Array.from({ length: 60 }, (_, idx) => ({ id: `r${idx}`, status: 'pending' }));
      },
      listClientPlans: async () => [],
    },
    sendReply: async (_e, _c, txt) => { profileReplies.push(txt); return true; },
  });
  assert.equal(capturedReminderOpts?.limit, 50);
  assert.match(profileReplies[0], /America\/New_York/);
  assert.match(profileReplies[0], /Active reminders: 50/);
});

test('W19-06: /remember and /study respect explicit memory_opt_in === false without flipping to true', async () => {
  let flipped = false;
  const replies = [];
  const doState = {
    getClientProfile: async () => ({ user_id: 'u1', chat_id: 'c1', memory_opt_in: false }),
    getClientMemoryOptIn: async () => ({ opted_in: false, memory_opt_in: 0, exists: true }),
    setClientMemoryOptIn: async () => { flipped = true; },
    upsertClientProfile: async () => { flipped = true; },
    recordTelegramUserActivity: async () => { flipped = true; },
    addClientPlan: async () => { flipped = true; },
  };
  const sendReply = async (_e, _c, t) => { replies.push(t); return true; };

  const remRes = await handleTelegramDbCommand({
    text: '/remember I prefer short replies',
    doState,
    userId: 'u1',
    chatId: 'c1',
    sendReply,
  });
  assert.equal(remRes.saved, false);
  assert.equal(remRes.optedOut, true);
  assert.match(replies.at(-1), /\/memory on/);

  const studyRes = await handleTelegramPlansAndStudyCommand({
    text: '/study Organic Chemistry daily at 9am',
    doState,
    userId: 'u1',
    chatId: 'c1',
    sendReply,
  });
  assert.equal(studyRes.saved, false);
  assert.equal(studyRes.optedOut, true);
  assert.match(replies.at(-1), /\/memory on/);
  assert.equal(flipped, false);
});

test('W19-04 & W19-05: deliverDirectCommandReply guards recorded===false race and recordTelegramEffectReceipt throttles pruning to every 64 inserts', async () => {
  let sendCalls = 0;
  const raceDoState = {
    getTelegramUpdateReceipt: async () => null,
    recordTelegramEffectReceipt: async () => ({ recorded: false, receipt: { update_id: 77, reply_state: 'sending' } }),
    markTelegramReceiptReply: async () => true,
  };
  const raceRes = await deliverDirectCommandReply({
    env: { TELEGRAM_BOT_TOKEN: 'tok' },
    doState: raceDoState,
    update: { update_id: 77 },
    command: 'help',
    chatId: '42',
    text: 'hi',
    sendReply: async () => { sendCalls += 1; return { ok: true }; },
  });
  assert.equal(raceRes.delivered, false);
  assert.equal(raceRes.duplicate, true);
  assert.equal(sendCalls, 0);

  // Throttled O(1) indexed offset pruning: zero COUNT(*) queries, OFFSET runs only on 64th insert
  const db = new DatabaseSync(':memory:');
  const baseSql = makeSqlAdapter(db);
  let countQueries = 0;
  let offsetPruneQueries = 0;
  const countingSql = {
    exec(query, ...params) {
      if (/SELECT\s+COUNT\(\*\)/i.test(query)) countQueries += 1;
      if (/LIMIT\s+1\s+OFFSET/i.test(query)) offsetPruneQueries += 1;
      return baseSql.exec(query, ...params);
    },
  };
  ensureTelegramReceiptsSchema(countingSql);
  const now = Date.now();
  for (let i = 1; i <= 63; i += 1) {
    const r = recordTelegramEffectReceipt(countingSql, { updateId: i, action: 'cmd', outcome: 'ok', now });
    assert.equal(r.recorded, true);
  }
  assert.equal(countQueries, 0, 'prune must never run SELECT COUNT(*)');
  assert.equal(offsetPruneQueries, 0, 'prune must not run before 64th insert');
  recordTelegramEffectReceipt(countingSql, { updateId: 64, action: 'cmd', outcome: 'ok', now });
  assert.equal(countQueries, 0, 'prune must never run SELECT COUNT(*)');
  assert.equal(offsetPruneQueries, 1, 'prune runs on 64th insert');
  for (let i = 65; i <= 70; i += 1) {
    recordTelegramEffectReceipt(countingSql, { updateId: i, action: 'cmd', outcome: 'ok', now });
  }
  assert.equal(countQueries, 0);
  assert.equal(offsetPruneQueries, 1);
  assert.ok(getTelegramUpdateReceipt(countingSql, 64));
  assert.equal(markTelegramReceiptReply(countingSql, { updateId: 64, replyState: 'delivered', now }), true);
  db.close();
});

test('W19-07 & W19-08: URL inspector enforces subrequest budget (8), URL cap (2), redirect cap (2), shared signal, and body cancel on 3xx/non-OK', async () => {
  assert.equal(MAX_TOTAL_SUBREQUESTS, 8);
  assert.equal(MAX_URLS, 2);
  assert.equal(MAX_REDIRECTS, 2);

  let cancelled3xx = 0;
  let cancelledNonOk = 0;
  await assert.rejects(
    () => inspectSpecializedUrl('https://github.com/owner/repo', {
      fetchImpl: async () => ({
        status: 302,
        ok: false,
        headers: new Headers({ location: 'https://github.com/owner/repo2' }),
        body: { cancel: async () => { cancelled3xx += 1; } },
      }),
    }),
    /Redirect limit exceeded/,
  );
  assert.equal(cancelled3xx, MAX_REDIRECTS + 1);

  await assert.rejects(
    () => inspectSpecializedUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
      fetchImpl: async () => ({
        status: 502,
        ok: false,
        headers: new Headers(),
        body: { cancel: async () => { cancelledNonOk += 1; } },
      }),
    }),
    /HTTP 502/,
  );
  assert.equal(cancelledNonOk, 1);

  // Per-message cap across 4 URLs -> max 2 URLs fetched, <= 8 subrequests, shared AbortSignal present
  let fetchCalls = 0;
  let sawAbortSignal = true;
  const excerpts = await extractTelegramUrlExcerpts(
    'https://example.com/1 https://example.com/2 https://example.com/3 https://example.com/4',
    {},
    true,
    [],
    null,
    null,
    {
      fetchSafeUrlContent: async ({ url, signal }) => {
        fetchCalls += 1;
        if (!(signal instanceof AbortSignal)) sawAbortSignal = false;
        return { ok: true, url, title: url, text: `Body of ${url}` };
      },
    },
  );
  assert.equal(excerpts.length, 2);
  assert.equal(fetchCalls, 2);
  assert.equal(sawAbortSignal, true);

  // Unified subrequest cap = 8 even when GitHub/redirects burn subrequests
  let totalSubrequests = 0;
  const manySubreqExcerpts = await extractTelegramUrlExcerpts(
    'https://github.com/a/b https://example.com/fallback',
    {},
    true,
    [],
    null,
    null,
    {
      fetchImpl: async () => {
        totalSubrequests += 1;
        return {
          status: 302,
          ok: false,
          headers: new Headers({ location: 'https://api.github.com/repos/a/b2' }),
          body: { cancel: async () => {} },
        };
      },
      fetchSafeUrlContent: async ({ fetchImpl, url }) => {
        // Simulate a fetcher that consumes remaining subrequests via budgeted fetchImpl
        for (let i = 0; i < 10; i += 1) {
          await fetchImpl(url);
        }
        return { ok: true, url, text: 'ok' };
      },
    },
  );
  assert.ok(totalSubrequests <= 8, `expected <= 8 subrequests, got ${totalSubrequests}`);
  assert.equal(manySubreqExcerpts.length, 2);
});

test('W19-10: Markdown rendering in telegram-report-builder is linear-time O(n) on adversarial inputs', () => {
  const adversarial = [
    '['.repeat(30_000),
    '['.repeat(15_000) + '](' + 'a'.repeat(15_000),
    ' _a'.repeat(15_000) + '_y',
    '**a '.repeat(5000),
    'https://a:b@'.repeat(2500),
  ].join('\n\n');

  const t0 = performance.now();
  const html = buildOrganizedHtmlDocument({ title: 'Perf Check', markdownBody: adversarial });
  const elapsed = performance.now() - t0;

  assert.ok(html.includes('<!doctype html>'));
  assert.ok(elapsed < 250, `expected linear-time markdown parse < 250ms, took ${elapsed.toFixed(2)}ms`);
});

test('W19-09: edge-dashboard uses per-request CSP nonce, zero unsafe-inline, v3.20.0 footer, and $0 Health & Quota Shield card', async () => {
  const r1 = handleEdgeDashboardRequest(new Request('https://example.com/dashboard'));
  const r2 = handleEdgeDashboardRequest(new Request('https://example.com/dashboard'));
  const csp1 = r1.headers.get('content-security-policy') || '';
  const csp2 = r2.headers.get('content-security-policy') || '';

  assert.equal(csp1.includes('unsafe-inline'), false);
  assert.equal(csp2.includes('unsafe-inline'), false);
  assert.notEqual(csp1, csp2, 'CSP nonce must vary per request');

  const m = csp1.match(/script-src 'nonce-([A-Za-z0-9_-]+)'/);
  assert.ok(m);
  const nonce = m[1];
  assert.match(csp1, new RegExp(`style-src 'nonce-${nonce}'`));

  const html = await r1.text();
  assert.ok(html.includes(`<style nonce="${nonce}">`));
  assert.ok(html.includes(`<script nonce="${nonce}">`));
  assert.equal(/style\s*=/.test(html), false, 'no inline style= attributes allowed');
  assert.ok(html.includes('AI-Agent-Bridge v3.20.0'));
  assert.equal(html.includes('v3.15.0'), false);
  assert.match(html, /\$0 Health &amp; Quota Shield/);
  assert.match(html, /100k DO writes\/day/);
  assert.match(html, /10ms CPU target/);
  assert.match(html, /0 runtime deps/);
});

test('W19-13: runDoTx saves and restores state._txAudit across nested transactions and rollbacks', () => {
  const state = {
    _txDepth: 0,
    _txAudit: null,
    _auditChainHead: 'init',
    _auditRowCount: 0,
    _auditTotalEver: 0,
    _oauthAuditChainHead: 'oinit',
    _oauthAuditRowCount: 0,
    ctx: {
      storage: {
        transactionSync(fn) {
          return fn();
        },
      },
    },
  };

  // Case 1: Inner transaction fails and outer catches -> outer _txAudit is preserved, inner mutation rolled back
  runDoTx(state, () => {
    state._txAudit = { auditChainHead: 'outer-h1', auditRowCount: 10 };
    assert.throws(() => {
      runDoTx(state, () => {
        state._txAudit = { auditChainHead: 'inner-dirty', auditRowCount: 999 };
        throw new Error('inner_abort');
      });
    }, /inner_abort/);
    assert.deepEqual(state._txAudit, { auditChainHead: 'outer-h1', auditRowCount: 10 });
  });
  assert.equal(state._txDepth, 0);
  assert.equal(state._txAudit, null);
  assert.equal(state._auditChainHead, 'outer-h1');
  assert.equal(state._auditRowCount, 10);

  // Case 2: Pre-existing _txAudit before outer tx is restored in finally
  state._txAudit = { sentinel: 'preserve-me' };
  runDoTx(state, () => {
    state._txAudit = { auditChainHead: 'outer-h2', auditRowCount: 20 };
  });
  assert.deepEqual(state._txAudit, { sentinel: 'preserve-me' });
  assert.equal(state._auditChainHead, 'outer-h2');
  assert.equal(state._auditRowCount, 20);
});

test('Prompt tightening: exact/concise are zero-fluff and deep includes verified clickable links', () => {
  const exact = classifyResponseDepth('2+2 only');
  assert.equal(exact.mode, 'exact');
  assert.match(exact.directive, /Zero greeting|Zero preamble/i);

  const concise = classifyResponseDepth('what is distillation?', { preferredFormat: 'concise' });
  assert.equal(concise.mode, 'concise');
  assert.match(concise.directive, /Zero boilerplate/i);

  const deep = classifyResponseDepth('explain distillation in full detail');
  assert.equal(deep.mode, 'deep');
  assert.match(deep.directive, /verified clickable source URLs/i);
});
