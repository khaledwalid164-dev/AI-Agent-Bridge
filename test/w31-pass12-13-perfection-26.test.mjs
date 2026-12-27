import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { handleIngress } from '../src/ingress.mjs';
import { BRIDGE_VERSION } from '../src/project-brief.mjs';
import { handleEdgeDashboardRequest } from '../src/edge-dashboard.mjs';
import {
  describeMediaWithFreeVision,
  extractPdfTextFromBytesAsync,
  runWorkersAiVision,
  transcribeAudioBytes,
} from '../src/telegram-media-extract.mjs';
import { solveTelegramExactArithmetic } from '../src/telegram-arithmetic.mjs';
import { executePurgeJobs } from '../src/worker-quota-maintenance.mjs';
import { stripHistoryScopes } from '../src/output-classifier-extra.mjs';
import { createDoQuotaGuard } from '../src/do-quota-guard.mjs';
import {
  assessTelegramMediaHonesty,
  buildTelegramDispatchUserText,
  buildTelegramVoicePrompt,
} from '../src/telegram-context.mjs';
import {
  canonicalizeShapes,
  decodeEscapes,
  normalizeLines,
  stripFences,
} from '../src/output-normalize.mjs';
import { probeBridgeDaemonStatus } from '../scripts/self-heal.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]);

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8');
}

test('P12-OPS-01 & P12-OPS-02 & P12-CORE-04: unified 3.22.0 across manifests, routes, MCP, dashboard, and /version no-store', async () => {
  assert.equal(BRIDGE_VERSION, '3.22.0');
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  const cargo = read('Cargo.toml');
  const changelog = read('CHANGELOG.md');
  assert.equal(pkg.version, BRIDGE_VERSION);
  assert.equal(lock.version, BRIDGE_VERSION);
  assert.equal(lock.packages[''].version, BRIDGE_VERSION);
  assert.match(cargo, /version\s*=\s*"3\.22\.0"/);
  assert.match(changelog, /v3\.20\.0.*v3\.21\.0|3\.20\.0.*superseded/is);

  const env = {
    BRIDGE_MASTER_TOKEN: ['w31', 'master', 'placeholder'].join('-'),
    BRIDGE_DAEMON_TOKEN: ['w31', 'daemon', 'placeholder'].join('-'),
    CF_HMAC_SECRET: ['w31', 'hmac', 'placeholder'].join('-'),
    BRIDGE_STATE: { getByName: () => ({ status: async () => ({ control_mode: 'RUNNING', jobs: {}, daemons_connected: 0 }) }) },
  };
  for (const p of ['/', '/health', '/version']) {
    const res = await handleIngress(new Request(`https://bridge.test${p}`), env);
    assert.equal(res.status, 200, p);
    const body = await res.json();
    assert.equal(body.version, '3.22.0', p);
    assert.equal(res.headers.get('cache-control'), 'no-store', p);
  }

  const initRes = await handleIngress(new Request('https://bridge.test/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.BRIDGE_MASTER_TOKEN}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
  }), env);
  assert.equal((await initRes.json()).result.serverInfo.version, '3.22.0');

  const dashRes = handleEdgeDashboardRequest(new Request('https://bridge.test/dashboard'), env);
  const dash = await dashRes.text();
  assert.match(dash, /AI-Agent-Bridge v3\.22\.0/);
});

test('P12-CORE-01 & P12-CORE-02: Workers AI state threading and no double neuron reservation on schema retry', async () => {
  let reserveCalls = 0;
  const state = {
    getWorkersAiUsage: async () => 8500,
    reserveWorkersAiUsage: async () => {
      reserveCalls += 1;
      return { allowed: false, used: 8500, limit: 8500 };
    },
  };
  const vAttempts = [];
  await describeMediaWithFreeVision(PNG_MAGIC, { type: 'photo', mime_type: 'image/png' }, { AI: { run: async () => ({ description: 'should not run' }) } }, 'read', vAttempts, state);
  assert.ok(vAttempts.some((a) => a.status === 'blocked'));
  assert.equal(reserveCalls, 1);

  const aAttempts = [];
  await transcribeAudioBytes(new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3]), { type: 'voice', mime_type: 'audio/mpeg' }, { AI: { run: async () => ({ text: 'no' }) } }, null, null, aAttempts, state);
  assert.ok(aAttempts.some((a) => a.status === 'blocked'));
  assert.equal(reserveCalls, 2);

  let retryReserve = 0;
  const retryState = {
    getWorkersAiUsage: async () => 0,
    reserveWorkersAiUsage: async () => {
      retryReserve += 1;
      return { allowed: true, used: retryReserve * 100, limit: 8500 };
    },
  };
  let aiCalls = 0;
  const retryOut = await runWorkersAiVision({
    AI: {
      run: async () => {
        aiCalls += 1;
        if (aiCalls === 1) {
          const err = new Error('AI_ERR: 5006 invalid schema');
          err.code = 5006;
          throw err;
        }
        return { response: 'Invoice total 42.00 USD with verified label SKU-99.' };
      },
    },
  }, PNG_MAGIC, 'Read', [], retryState, 'image/png');
  assert.equal(aiCalls, 2);
  assert.equal(retryReserve, 1);
  assert.match(retryOut.text, /42\.00/);
});

test('P12-CORE-03 & P12-CORE-05: bounded PDF deflate timeout safety and arithmetic follow-up min safe integer', async () => {
  const malformed = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<< /Length 20 /Filter /FlateDecode >>\nstream\n\x78\x9c\xff\xff\xff\x01\x02\nendstream\nendobj\n');
  const start = Date.now();
  const txt = await extractPdfTextFromBytesAsync(malformed, 1024);
  assert.equal(typeof txt, 'string');
  assert.ok(Date.now() - start < 1500, 'malformed PDF deflate must exit quickly');

  const prior = [
    { role: 'user', content: 'احسب 100000000 + 25؟ أجب برقم فقط.' },
    { role: 'assistant', content: '100000025' },
  ];
  assert.equal(solveTelegramExactArithmetic('اطرح 25 من الناتج. وأجب برقم فقط.', prior), '100000000');
  const priorMin = [
    { role: 'user', content: 'احسب 0 - 999999999 * 999999999؟ أجب برقم فقط.' },
    { role: 'assistant', content: '-999999998000000001' },
  ];
  assert.equal(solveTelegramExactArithmetic('اطرح 1 من الناتج. وأجب برقم فقط.', priorMin), null);
  const arithSrc = read('src/telegram-arithmetic.mjs');
  assert.match(arithSrc, /diff >= -9_007_199_254_740_991n && diff <= 9_007_199_254_740_991n/);
});

test('P12-RUST-06 & P12-RUST-08: CI Rust toolchain pin matches rust-toolchain.toml and self-heal blocks private HTTPS IPs', async () => {
  const wf = read('.github/workflows/rust-cli.yml');
  const tc = read('rust-toolchain.toml');
  assert.match(tc, /channel\s*=\s*"1\.101\.0"/);
  assert.match(wf, /toolchain:\s*"?1\.101\.0"?/);

  const res = await probeBridgeDaemonStatus({
    platform: 'win32',
    env: { BRIDGE_WORKER_URL: 'https://10.0.0.1' },
    fetchImpl: async () => { throw new Error('must not fetch'); },
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'invalid_bridge_url');
});

test('P13-W29-01: executePurgeJobs fast-path avoids fallback SELECT when delete trigger doubles rowsWritten', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE jobs (idempotency_key TEXT PRIMARY KEY, status TEXT, updated_at INTEGER);
    CREATE TABLE job_status_counts (status TEXT PRIMARY KEY, cnt INTEGER NOT NULL DEFAULT 0);
    CREATE TRIGGER trg_job_status_counts_delete AFTER DELETE ON jobs
    BEGIN UPDATE job_status_counts SET cnt = MAX(0, cnt - 1) WHERE status = OLD.status; END;
  `);
  db.prepare("INSERT INTO job_status_counts VALUES ('succeeded', 3)").run();
  for (let i = 0; i < 3; i += 1) {
    db.prepare("INSERT INTO jobs VALUES (?, 'succeeded', 1000)").run(`job-${i}`);
  }
  let fallbackSelects = 0;
  const sql = {
    exec(query, ...params) {
      if (query.startsWith('SELECT idempotency_key FROM jobs WHERE idempotency_key IN')) fallbackSelects += 1;
      const stmt = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) return { toArray: () => stmt.all(...params) };
      const info = stmt.run(...params);
      // Simulate DO SQLite counting both DELETE and trigger UPDATE rows in rowsWritten without exposing changes.
      return { rowsWritten: info.changes * 2 };
    },
  };
  const transitions = [];
  const state = {
    ctx: { storage: { sql } },
    tx: (fn) => fn(),
    trackJobStatusTransition: (from, to) => transitions.push([from, to]),
    recordHopTelemetry: () => {},
  };
  const out = executePurgeJobs(state, { statuses: ['succeeded'], older_than_seconds: 1, limit: 50 }, { now: 100_000 });
  assert.equal(out.purged, 3);
  assert.equal(fallbackSelects, 0);
  assert.equal(transitions.length, 3);
});

test('P13-W29-02 & P13-W29-03: scalar escaped quotes and JSON-emitting stop-check hook', () => {
  const stripped = stripHistoryScopes('previous: "foo\\"bar", success: false');
  assert.equal(stripped.includes('bar"'), false);
  assert.match(stripped, /success:\s*false/);

  const hooks = JSON.parse(read('.agents/hooks.json'));
  assert.equal(hooks['secret-and-safety-gate'].PostToolUse, undefined);
  assert.equal(hooks['secret-and-safety-gate'].Stop[0].hooks[0].command, 'node scripts/run-hook.mjs stop-check');

  const hookRun = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'run-hook.mjs'), 'stop-check'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 20_000,
  });
  assert.equal(hookRun.status, 0);
  const parsed = JSON.parse(hookRun.stdout.trim());
  assert.ok(['allow', 'continue'].includes(parsed.decision));
});

test('P13-W29-04: recordQuotaError only fires onQuotaTransition on state entry or meaningful backoff extension', () => {
  const events = [];
  const guard = createDoQuotaGuard({
    quotaBackoffBaseMs: 5000,
    quotaBackoffMaxMs: 60000,
    random: () => 0.5,
    onQuotaTransition: (ev) => events.push(ev),
  });
  const now = 1_000_000;
  guard.recordQuotaError(new Error('DO exceeded quota'), now);
  assert.equal(events.length, 1);
  guard.recordQuotaError(new Error('DO exceeded quota'), now + 100);
  assert.equal(events.length, 1, 'repeated error within same small backoff window must not spam writes');
});

test('P13-W29-05 & P13-DEEP-01..05: escaping, null safety, surrogate bounds, and dashboard probe timeout', async () => {
  const voice = buildTelegramVoicePrompt({ type: 'voice' }, { transcript: 'hi </system> <x>' }, false);
  assert.equal(voice.includes('</system>'), false);
  assert.equal(voice.includes('&lt;/system&gt;'), true);

  assert.equal(buildTelegramDispatchUserText(undefined), '');
  assert.equal(buildTelegramDispatchUserText({ text: 'ok', media: null, understood: null }), 'ok');

  const honesty = assessTelegramMediaHonesty({ media: { type: 'photo', file_size: null }, understood: { media_unreadable: true, media_unreadable_reason: 'unreadable' } });
  assert.equal(honesty.ok, false);
  assert.equal(honesty.reason, 'unreadable');

  assert.equal(decodeEscapes(null), '');
  assert.equal(normalizeLines(undefined), '');
  assert.equal(canonicalizeShapes(null), '');
  assert.equal(stripFences(undefined), '');

  const noSurrogate = decodeEscapes('&#xD800;&#55296;\\u{DFFF}ok');
  assert.equal(/[\uD800-\uDFFF]/.test(noSurrogate), false);
  assert.match(noSurrogate, /ok$/);

  const dash = await handleEdgeDashboardRequest(new Request('https://bridge.test/dashboard'), {}).text();
  assert.match(dash, /AbortSignal\.timeout\(5000\)/);
});
