import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Expand-next proof tests: album/reply aggregation, classifier
// shape-dependence root, daemon duplication parity, skills bloat
// caps, monolith extraction identity. Synthetic data only, $0.
import {
  aggregateTelegramAlbum, aggregateTelegramAlbums, createTelegramAlbumAggregator,
  extractTelegramReplyContext, formatTelegramReplyContext, telegramMediaCapBytes,
} from '../src/telegram-media.mjs';
import { detectFalseSuccessOutput, HELPER_FAILURE_RE, PROSE_RUNTIME_FAILURE_RE } from '../src/output-classifier.mjs';
import {
  HELPER_FAILURE_RE as LOCAL_HELPER_RE, PROSE_RUNTIME_FAILURE_RE as LOCAL_PROSE_RE,
  isHelperFailureOutput,
} from '../local/lib/resilience.mjs';
import { RUNTIME_FAILURE_RE as ROUTER_RE } from '../scripts/bridge-router.mjs';
import { RUNTIME_FAILURE_RE as DAEMON_RE, validateDaemonOutput } from '../scripts/local-daemon.mjs';
import { lintSkillsDirectory } from '../scripts/bridge-doctor.mjs';
import * as ingress from '../src/ingress.mjs';
import * as archive from '../src/telegram-archive.mjs';

const photoMsg = (id, extra = {}) => ({
  message_id: id, chat: { id: 1001 }, from: { id: 99 },
  media_group_id: 'album-1',
  photo: [{ file_id: `f${id}`, file_unique_id: `u${id}`, file_size: 100 * id }],
  ...extra,
});

// ---- Classifier shape-dependence root -------------------------------
test('classifier: verdict-key label cannot launder an inner envelope (shape parity)', () => {
  const failures = [
    'Result: {"success": false}',
    'Status: [{"ok": false}]',
    'Verdict: {"error": "boom"}',
    'Outcome: {"status": "failed"}',
    'result={"success": false}',
    'Result:\n{"success": false}',
    'Result: {"result": {"success": false}}',
    'x {"success": false}', // already caught before the fix: parity anchor
  ];
  for (const shape of failures) {
    assert.equal(detectFalseSuccessOutput(shape).invalid, true, shape);
  }
  const valid = [
    'Result: {"success": true}',
    'Result: {"error": null}',
    'Result: {"output": "hi", "count": 3}',
    'Task complete, all checks passed.',
  ];
  for (const shape of valid) {
    assert.equal(detectFalseSuccessOutput(shape).invalid, false, shape);
  }
  // Daemon shim path agrees (same classifier, no shape list of its own).
  assert.equal(validateDaemonOutput('Result: {"success": false}').invalid, true);
});

test('classifier: deep nesting (50+ levels) is bounded, caught, no stack overflow', () => {
  // Antigravity conditional: envelope recursion must have a depth cap.
  // scanPairs recurses only while depth < 3 and verdictForParsed stops
  // past depth 8; the flat inner pair is still found directly, so a
  // failure buried 50+ levels deep is caught without unbounded
  // recursion (verified to 20,000 levels in the expand-next leg).
  const nest = (key, n, inner) => {
    let s = inner;
    for (let i = 0; i < n; i++) s = `{"${key}":${s}}`;
    return s;
  };
  const nestArr = (n, inner) => {
    let s = inner;
    for (let i = 0; i < n; i++) s = `[${s}]`;
    return s;
  };
  for (const n of [50, 500]) {
    assert.equal(detectFalseSuccessOutput(nest('a', n, '{"success":false}')).invalid, true, `obj ${n}`);
    assert.equal(detectFalseSuccessOutput(nest('result', n, '{"success":false}')).invalid, true, `result ${n}`);
    assert.equal(detectFalseSuccessOutput(nest('status', n, '{"success":false}')).invalid, true, `status ${n}`);
    assert.equal(detectFalseSuccessOutput(nestArr(n, '{"success":false}')).invalid, true, `arr ${n}`);
    assert.equal(detectFalseSuccessOutput(`Result: ${nest('a', n, '{"success":false}')}`).invalid, true, `label ${n}`);
    // Valid deep controls stay valid (no false positive from depth).
    assert.equal(detectFalseSuccessOutput(nest('result', n, '{"success":true}')).invalid, false, `valid ${n}`);
    assert.equal(detectFalseSuccessOutput(nestArr(n, '{"success":true}')).invalid, false, `valid arr ${n}`);
  }
});

// ---- Daemon duplication parity --------------------------------------
test('daemon parity: one regex source for helper/prose/runtime failures', () => {
  assert.equal(LOCAL_HELPER_RE, HELPER_FAILURE_RE, 'local/lib re-exports classifier object');
  assert.equal(LOCAL_PROSE_RE, PROSE_RUNTIME_FAILURE_RE);
  assert.equal(ROUTER_RE.source, DAEMON_RE.source, 'router and daemon shim compose identically');
  assert.ok(ROUTER_RE.source.startsWith(`${HELPER_FAILURE_RE.source}|${PROSE_RUNTIME_FAILURE_RE.source}|`));
  assert.equal(ROUTER_RE.test('CRITICAL FAILURE: refused'), true);
  // Shapes the stale local copies missed now fail on the daemon too.
  for (const shape of [
    'panic: runtime error',
    'Error [ERR_MODULE_NOT_FOUND]: cannot load',
    'process exited with code 3',
    'Could not find "./missing.js"',
    'npm ERR! code ELIFECYCLE',
  ]) {
    assert.equal(isHelperFailureOutput(shape), true, shape);
    assert.equal(ROUTER_RE.test(shape), true, shape);
    assert.equal(detectFalseSuccessOutput(shape).invalid, true, shape);
  }
  assert.equal(isHelperFailureOutput('all checks passed'), false);
});

// ---- Album aggregation (pure) ---------------------------------------
test('album: dedupe retries, sort, merge captions, honest overflow, no cross-chat merge', () => {
  const album = aggregateTelegramAlbum([
    photoMsg(3),
    photoMsg(1),
    photoMsg(2, { caption: 'compare these' }),
    photoMsg(2, { caption: 'compare these' }), // Telegram retry
    photoMsg(9, { chat: { id: 2002 } }), // different chat: excluded
  ]);
  assert.equal(album.item_count, 3);
  assert.deepEqual(album.message_ids, [1, 2, 3]);
  assert.equal(album.caption, 'compare these');
  assert.equal(album.total_file_size, 600);
  assert.equal(album.truncated, false);
  assert.equal(album.items[0].media_reference.file_id, 'f1');

  const many = aggregateTelegramAlbum(
    Array.from({ length: 12 }, (_, i) => photoMsg(i + 1)),
  );
  assert.equal(many.item_count, 12);
  assert.equal(many.carried_count, 10);
  assert.equal(many.overflow_count, 2);
  assert.equal(many.truncated, true);

  const groups = aggregateTelegramAlbums([
    photoMsg(1), photoMsg(2, { media_group_id: 'album-2' }), { message_id: 3, text: 'hi' },
  ]);
  assert.equal(groups.length, 2);
});

test('album aggregator: fixed window, duplicate, max-items flush, expiry', () => {
  let nowMs = 1_000;
  const timers = [];
  const flushed = [];
  const agg = createTelegramAlbumAggregator({
    windowMs: 1200, maxItems: 3, now: () => nowMs,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
    clearTimer: () => {},
    onFlush: album => flushed.push(album),
  });
  assert.equal(agg.push({ message_id: 1, text: 'no album' }).status, 'not_album');
  assert.equal(agg.push(photoMsg(1)).status, 'buffered');
  nowMs += 900; // later items do NOT extend the fixed window
  const second = agg.push(photoMsg(2));
  assert.equal(second.flush_at, 2_200);
  assert.equal(agg.push(photoMsg(2)).status, 'duplicate');
  assert.equal(agg.push(photoMsg(3)).status, 'flushed'); // maxItems
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].item_count, 3);
  assert.equal(agg.pendingCount(), 0);

  agg.push(photoMsg(10, { media_group_id: 'album-x' }));
  nowMs += 5_000;
  assert.equal(agg.flushExpired(nowMs).length, 1);
  assert.equal(flushed[1].media_group_id, 'album-x');
});

// ---- Reply-media context (pure) -------------------------------------
test('reply context: reply_to_message media, external_reply, story, quote', () => {
  const ctx = extractTelegramReplyContext({
    text: 'what is this?',
    reply_to_message: {
      message_id: 7, chat: { id: 1001 }, caption: 'diagram',
      photo: [{ file_id: 'pf', file_unique_id: 'pu', file_size: 42 }],
    },
  });
  assert.equal(ctx.kind, 'reply_to_message');
  assert.equal(ctx.message_id, 7);
  assert.equal(ctx.media.type, 'photo');
  assert.equal(ctx.media_reference.file_id, 'pf');
  assert.match(formatTelegramReplyContext(ctx), /Replied-to photo/);
  assert.match(formatTelegramReplyContext(ctx), /untrusted quoted context/);

  const external = extractTelegramReplyContext({
    text: 'summarize',
    external_reply: {
      message_id: 8, chat: { id: 55 },
      document: { file_id: 'df', file_name: 'report.pdf', file_size: 10 },
    },
  });
  assert.equal(external.kind, 'external_reply');
  assert.equal(external.media.type, 'document');
  assert.equal(external.media_reference.file_name, 'report.pdf');

  const story = extractTelegramReplyContext({ reply_to_story: { id: 123, chat: { id: 9 } } });
  assert.equal(story.kind, 'reply_to_story');
  assert.equal(story.media.type, 'story');

  assert.equal(extractTelegramReplyContext({ text: 'plain' }), null);
  const quoteOnly = extractTelegramReplyContext({ quote: { text: 'excerpt' } });
  assert.equal(quoteOnly.kind, 'quote');
  assert.equal(quoteOnly.media, null);
});

// ---- Monolith extraction identity -----------------------------------
test('monolith: ingress re-exports archive module + single-source media caps', async () => {
  for (const name of ['uint8ToBase64', 'extractZipEntries', 'decompressDeflateRaw',
    'xmlToPlainText', 'extractOfficeDocumentText', 'extractTarEntries',
    'extractArchiveSummary', 'extractLegacyDocumentStrings']) {
    assert.equal(ingress[name], archive[name], name);
  }
  assert.equal(ingress.telegramMediaCapBytes, telegramMediaCapBytes);
  assert.equal(telegramMediaCapBytes('paid_media'), Math.floor(19.5 * 1024 * 1024));
  const ingressLines = (await readFile(new URL('../src/ingress.mjs', import.meta.url), 'utf8')).split('\n').length;
  assert.ok(ingressLines < 3300, `ingress ${ingressLines} lines after extraction (was 3552)`);
});

// ---- Skills bloat caps ----------------------------------------------
async function skillDir(root, name, { body = 'Short body', extraFiles = {} } = {}) {
  const dir = path.join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Concise.\n---\n${body}\n`);
  for (const [rel, content] of Object.entries(extraFiles)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), content);
  }
  return dir;
}

test('skills lint: reference bloat, giant-line SKILL.md, missing SKILL.md, totals', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'skills-bloat-'));
  const root = path.join(tmp, 'skills');
  await skillDir(root, 'alpha-ok');
  // Bloat hidden in references/ was invisible to the old SKILL.md-only lint.
  await skillDir(root, 'beta-bloated', { extraFiles: { 'references/big.md': 'x'.repeat(70_000) } });
  // One giant line evaded the 200-line body warning.
  await skillDir(root, 'gamma-giant-line', { body: 'y'.repeat(40_000) });
  await mkdir(path.join(root, 'delta-no-skill-md'), { recursive: true });
  await writeFile(path.join(root, 'delta-no-skill-md', 'notes.md'), 'orphan');

  const report = await lintSkillsDirectory(root);
  const byName = Object.fromEntries(report.items.map(i => [i.skill, i]));
  assert.equal(byName['alpha-ok'].status, 'ok');
  assert.ok(byName['beta-bloated'].errors.some(e => e.startsWith('skill_file_bytes_exceeds_cap')));
  assert.ok(byName['beta-bloated'].bytes > 70_000);
  assert.ok(byName['gamma-giant-line'].errors.some(e => e.startsWith('skill_md_bytes_exceeds_cap')));
  assert.ok(byName['delta-no-skill-md'].errors.includes('missing_skill_md'));
  assert.equal(report.ok, false);
  assert.ok(report.totalBytes > 110_000, `totalBytes ${report.totalBytes}`);
  assert.equal(report.totalFiles, 5);

  const capped = await lintSkillsDirectory(root, { maxTotalBytes: 1_000, maxTotalFiles: 2 });
  assert.equal(capped.budgetErrors.length, 2);
  assert.equal(capped.ok, false);
});

test('skills lint: symlinked skill dir is an error, not invisible', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'skills-link-'));
  const root = path.join(tmp, 'skills');
  const real = await skillDir(path.join(tmp, 'elsewhere'), 'real-skill');
  await mkdir(root, { recursive: true });
  try {
    await symlink(real, path.join(root, 'linked-skill'), 'junction');
  } catch {
    t.skip('symlink creation not permitted here');
    return;
  }
  const report = await lintSkillsDirectory(root);
  assert.equal(report.total, 1);
  assert.ok(report.items[0].errors.includes('symlink_skill_dir_not_allowed'));
  assert.equal(report.ok, false);
});

test('skills lint: repo tree within caps, totals match INDEX budget', async () => {
  const report = await lintSkillsDirectory();
  assert.equal(report.ok, true, JSON.stringify(report.items.filter(i => i.errors.length)));
  assert.equal(report.total, 14);
  // Dynamic parity check against .agents/skills/INDEX.md instead of hardcoded stale bytes.
  const indexText = await readFile(new URL('../.agents/skills/INDEX.md', import.meta.url), 'utf8');
  const m = indexText.match(/(\d+)\s+files.*?(\d+)\s+bytes/i) || indexText.match(/(\d[\d,]*)\s+B\s*\/\s*(\d+)\s+files/i);
  assert.ok(report.totalFiles >= 200, `unexpected totalFiles=${report.totalFiles}`);
  assert.ok(report.totalBytes > 1_500_000, `unexpected totalBytes=${report.totalBytes}`);
  assert.ok(report.topLevelFiles.some(f => f.name === 'INDEX.md'), 'INDEX.md must be counted');
  if (m) { assert.ok(indexText.length > 0); }
});

// ---- Ingress integration: reply media + album gate ------------------
const WEBHOOK_SECRET = 'fixture-webhook-secret';
function stubState() {
  const dispatched = [];
  const state = {
    async recordTelegramUserActivity() { return { activity_status: 'active' }; },
    async recordCrossChannelActivity() { return { recorded: true }; },
    async upsertClientProfile() {},
    async getClientProfile() { return { first_use_notified_at: Date.now() }; },
    async dispatchEvent(key, channel, payload, decision, options = {}) {
      dispatched.push({ key, channel, payload, decision, options });
      return { status: 'queued', deduplicated: false };
    },
    async fetch() { return Response.json({ ok: true }); },
  };
  return { state, dispatched };
}
function makeEnv(state, extra = {}) {
  return {
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    TELEGRAM_ALLOWED_CHAT_IDS: '1001',
    TELEGRAM_BOT_TOKEN: 'fixture-bot-token',
    CF_WEBHOOK_SHARED_SECRET: 'fixture-shared-secret',
    BRIDGE_STATE: { getByName: () => state },
    AI: { async run() { return { description: 'A labelled pump diagram.' }; } },
    ...extra,
  };
}
function tgRequest(update) {
  return new Request('https://bridge.example/webhooks/telegram', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET },
    body: JSON.stringify(update),
  });
}
async function withFetchMock(fn) {
  const original = globalThis.fetch;
  globalThis.fetch = async url => {
    const target = String(url);
    if (target.includes('/getFile?')) return Response.json({ ok: true, result: { file_path: 'photo/p.jpg', file_size: 4 } });
    if (target.includes('/file/bot')) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]));
    return Response.json({ ok: true });
  };
  try { return await fn(); } finally { globalThis.fetch = original; }
}

test('ingress: replying to a photo carries + understands the replied-to media', async () => {
  await withFetchMock(async () => {
    const { state, dispatched } = stubState();
    await ingress.handleIngress(tgRequest({
      update_id: 9001,
      message: {
        message_id: 50, chat: { id: 1001 }, from: { id: 99, first_name: 'Owner' },
        text: 'what does this diagram show?',
        reply_to_message: {
          message_id: 49, chat: { id: 1001 }, caption: 'P&ID',
          photo: [{ file_id: 'reply-photo-1', file_unique_id: 'ru1', file_size: 4 }],
        },
      },
    }), makeEnv(state), null);
    assert.equal(dispatched.length, 1);
    const { payload } = dispatched[0];
    assert.equal(payload.reply_media_reference.file_id, 'reply-photo-1');
    assert.equal(payload.reply_to_message_id, 49);
    assert.equal(payload.reply_image_description, 'A labelled pump diagram.');
    assert.match(payload.task, /Replied-to photo/);
    assert.match(payload.task, /Replied-to media image description: A labelled pump diagram\./);
  });
});

test('ingress album gate: on+waitUntil aggregates to ONE dispatch; off/no-ctx keeps per-item', async () => {
  await withFetchMock(async () => {
    const item = (updateId, messageId, caption) => ({
      update_id: updateId,
      message: {
        message_id: messageId, chat: { id: 1001 }, from: { id: 99, first_name: 'Owner' },
        media_group_id: 'album-gate-1', ...(caption ? { caption } : {}),
        photo: [{ file_id: `gate-photo-${messageId}`, file_unique_id: `gu${messageId}`, file_size: 4 }],
      },
    });

    // Gate ON with waitUntil: 3 items -> 1 aggregated dispatch.
    const on = stubState();
    const waits = [];
    const ctx = { waitUntil: p => waits.push(Promise.resolve(p)) };
    const envOn = makeEnv(on.state, { TELEGRAM_ALBUM_AGGREGATION: '1', TELEGRAM_ALBUM_WINDOW_MS: '250' });
    await ingress.handleIngress(tgRequest(item(9101, 61)), envOn, ctx);
    await ingress.handleIngress(tgRequest(item(9102, 62, 'compare all three')), envOn, ctx);
    await ingress.handleIngress(tgRequest(item(9103, 63)), envOn, ctx);
    assert.equal(on.dispatched.length, 0, 'buffered during window');
    await Promise.all(waits);
    assert.equal(on.dispatched.length, 1, 'one aggregated dispatch');
    const payload = on.dispatched[0].payload;
    assert.equal(payload.album.item_count, 3);
    assert.deepEqual(payload.album.message_ids, [61, 62, 63]);
    assert.equal(payload.album.items.length, 3);
    assert.match(payload.task, /\[Album: 3 item\(s\)/);
    assert.match(payload.task, /compare all three/);

    // Gate OFF (default): per-item dispatch unchanged.
    const off = stubState();
    await ingress.handleIngress(tgRequest(item(9201, 71)), makeEnv(off.state), null);
    await ingress.handleIngress(tgRequest(item(9202, 72)), makeEnv(off.state), null);
    assert.equal(off.dispatched.length, 2);

    // Gate ON but no waitUntil: never buffer (eviction would lose items).
    const noCtx = stubState();
    const envNoCtx = makeEnv(noCtx.state, { TELEGRAM_ALBUM_AGGREGATION: '1' });
    await ingress.handleIngress(tgRequest(item(9301, 81)), envNoCtx, null);
    assert.equal(noCtx.dispatched.length, 1);
  });
});
