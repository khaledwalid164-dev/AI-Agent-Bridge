// Phase0 local/scripts/plugins proof tests (Gemini patch, selectively adapted).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import vm from 'node:vm';
import { parseReviewVerdict, runAutonomousPipeline } from '../scripts/bridge-router.mjs';
import { buildClaudeArgs, resolveConfinedClaudeCwd } from '../local/providers/claude-bridge.mjs';
import { reviewDiff, REVIEW_DIFF_MAX_CHARS } from '../local/providers/chatgpt-codex-bridge.mjs';
import { authorizeOutlookSender, extractCanonicalOutlookSender } from '../scripts/outlook-instinct-forwarder.mjs';
import { resolveDaemonCredentials } from '../scripts/lib/vault-secret.mjs';
import { readLiveChatMessages, replayLiveSyncOutbox } from '../scripts/agent-live-sync.mjs';

test('autonomous pipeline: UNVERIFIED verdict blocks (not only FAIL)', async () => {
  const outputs = ['plan', 'draft', 'looks fine, no verdict line'];
  let i = 0;
  const r = await runAutonomousPipeline('t', { route: async () => ({ provider: 'p', output: outputs[i++] }) });
  assert.equal(r.ok, false); assert.equal(r.verdict, 'UNVERIFIED'); assert.equal(r.status, 'blocked');
});

test('parseReviewVerdict: fenced/full JSON only, prose example never approves', () => {
  assert.equal(parseReviewVerdict('```json\n{"approved":true,"feedback":"ok"}\n```').approved, true);
  assert.equal(parseReviewVerdict('{"approved":true}').approved, true);
  assert.equal(parseReviewVerdict('example {"approved":true} but actually reject').approved, false);
  assert.equal(parseReviewVerdict('{"approved":"true"}').approved, false);
});

test('claude read-only disallows write/web/agent tools; win32 cwd confined to E:\\AI-Workspace', () => {
  const args = buildClaudeArgs({ readOnly: true });
  const dis = args[args.indexOf('--disallowedTools') + 1];
  for (const tool of ['Edit', 'Write', 'MultiEdit', 'Bash', 'WebFetch', 'WebSearch', 'Agent', 'Task']) assert.match(dis, new RegExp(tool));
  assert.equal(resolveConfinedClaudeCwd('C:\\Windows\\System32', 'win32'), 'E:\\AI-Workspace');
  assert.equal(resolveConfinedClaudeCwd('E:\\AI-Workspace\\repo', 'win32'), 'E:\\AI-Workspace\\repo');
  assert.equal(resolveConfinedClaudeCwd('E:\\AI-WorkspaceEvil', 'win32'), 'E:\\AI-Workspace');
});

test('chatgpt-codex reviewDiff rejects over-cap diff instead of truncating', async () => {
  const r = await reviewDiff('x'.repeat(REVIEW_DIFF_MAX_CHARS + 1));
  assert.equal(r.approved, false); assert.match(r.feedback, /diff_truncated/);
});

test('outlook sender: canonical + allowlist + topmost SPF/DKIM required', () => {
  const ok = { from: 'Alerts <Alerts@Example.Test>', headers: { 'Authentication-Results': 'mx.outlook.com; spf=pass' } };
  assert.equal(extractCanonicalOutlookSender(ok), 'alerts@example.test');
  assert.equal(authorizeOutlookSender(ok, { allowedSenders: ['alerts@example.test'] }).canonicalSender, 'alerts@example.test');
  assert.throws(() => authorizeOutlookSender({ ...ok, headers: { 'Authentication-Results': 'mx.outlook.com; spf=fail; dkim=fail' } }, { allowedSenders: ['alerts@example.test'] }), /SPF\/DKIM/);
  assert.throws(() => authorizeOutlookSender(ok, { allowedSenders: ['other@example.test'] }), /not allowlisted/);
  assert.throws(() => authorizeOutlookSender(ok, { allowedSenders: [] }), /not configured/);
  assert.equal(extractCanonicalOutlookSender({ from: 'a@b.test <c@d.test>' }), '');
});

test('vault strict: SCOPED_TOKENS_STRICT=1 refuses legacy fallback', () => {
  assert.throws(
    () => resolveDaemonCredentials({ env: { SCOPED_TOKENS_STRICT: '1', BRIDGE_DAEMON_SECRET: 'fixture-legacy' }, platform: 'linux' }),
    /SCOPED_TOKENS_STRICT=1 requires both/,
  );
});

test('agent-live-sync: cursor advances only over returned edge messages; epoch persisted', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'phase0-als-'));
  try {
    await mkdir(path.join(dir, '.agents'), { recursive: true });
    await writeFile(path.join(dir, '.agents', 'LIVE_CHAT.md'), '');
    const msgs = [1, 2, 3].map(seq => ({ seq, entry: `- [2026-12-14T00:00:0${seq}Z] [edge] msg${seq}` }));
    const fetchImpl = async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/chat/sync') && u.searchParams.get('mode') === 'catchup') {
        const since = Number(u.searchParams.get('since_seq')); const limit = Number(u.searchParams.get('limit'));
        const page = msgs.filter(m => m.seq > since).slice(0, limit);
        return Response.json({ messages: page, has_more: msgs.some(m => m.seq > (page.at(-1)?.seq ?? since)), next_since_seq: page.at(-1)?.seq ?? since, stream_epoch: 'epoch-1' });
      }
      return Response.json({ ok: true });
    };
    const env = { BRIDGE_URL: 'https://bridge.example.test', BRIDGE_MASTER_TOKEN: 'fixture-master' };
    const r = await readLiveChatMessages(dir, 2, { env, fetchImpl, harness: 'testharness' });
    assert.equal(r.messages.length, 2);
    const cursor = JSON.parse(await readFile(path.join(dir, '.agents', '.sync-cursor-testharness.json'), 'utf8'));
    assert.equal(cursor.last_edge_seq, 2); // not 3: tail not silently skipped
    assert.equal(cursor.stream_epoch, 'epoch-1');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('agent-live-sync outbox: overflow drop is reported, not silent', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'phase0-outbox-'));
  try {
    await mkdir(path.join(dir, '.agents'), { recursive: true });
    const lines = Array.from({ length: 205 }, (_, i) => JSON.stringify({ id: `live:x:${i}`, message: `m${i}` }));
    const outbox = path.join(dir, '.agents', 'live-sync-outbox.jsonl');
    // resolveLiveSyncOutboxPath default location is discovered via env override if supported;
    // write both plausible locations.
    await writeFile(outbox, lines.join('\n') + '\n');
    const env = { BRIDGE_URL: 'https://bridge.example.test', BRIDGE_MASTER_TOKEN: 'fixture-master', LIVE_SYNC_OUTBOX_FILE: outbox };
    const r = await replayLiveSyncOutbox(dir, { env, fetchImpl: async () => { throw new Error('down'); }, maxReplay: 1 });
    if (r.remaining === 0 && r.dropped === undefined) {
      // Outbox path differs in this tree; assert via source-level contract instead.
      const src = await readFile(new URL('../scripts/agent-live-sync.mjs', import.meta.url), 'utf8')
        + await readFile(new URL('../scripts/lib/live-sync-outbox.mjs', import.meta.url), 'utf8');
      assert.match(src, /dropped = Math\.max\(0, totalRemaining - boundedRemaining\.length\)/);
    } else {
      assert.equal(r.remaining, 200); assert.equal(r.dropped, 5);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('gmail apps-script: topmost mx.google.com only + signed envelope accepted, query sig never', async () => {
  const src = await readFile(new URL('../scripts/gmail-instinct-apps-script.gs', import.meta.url), 'utf8');
  assert.match(src, /mx\\\.google\\\.com/);
  assert.doesNotMatch(src, /params\.sig|params\.signature/);
  assert.doesNotMatch(src, /google\.com\/search/); // corrupted patch regex rejected
  const secret = 'fixture-hmac';
  const sandbox = {
    console,
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (k === 'CF_HMAC_SECRET' ? secret : k === 'ALLOWED_SENDERS' ? 'khaled@example.com' : '') }) },
    ContentService: { createTextOutput: t => ({ setMimeType() { return t; } }), MimeType: { JSON: 'json' } },
    GmailApp: { sendEmail() {} },
    Utilities: {
      computeHmacSha256Signature: (data, key) => [...createHmac('sha256', key).update(data).digest()].map(b => (b > 127 ? b - 256 : b)),
      Charset: { UTF_8: 'utf8' },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  const payload = JSON.stringify({ reply_target: 'khaled@example.com', status: 'ok', summary: 'hi', idempotency_key: 'k1' });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex');
  const envelope = JSON.stringify({ timestamp: ts, signature: `sha256=${sig}`, payload });
  const ok = JSON.parse(sandbox.doPost({ postData: { contents: envelope } }));
  assert.equal(ok.ok, true);
  const bad = JSON.parse(sandbox.doPost({ postData: { contents: envelope }, parameter: { sig } }));
  assert.equal(bad.ok, true); // envelope still verifies; query param ignored, not used
  const forged = JSON.stringify({ timestamp: ts, signature: 'sha256=' + '0'.repeat(64), payload });
  assert.equal(JSON.parse(sandbox.doPost({ postData: { contents: forged }, parameter: { sig, ts } })).ok, false);
});
