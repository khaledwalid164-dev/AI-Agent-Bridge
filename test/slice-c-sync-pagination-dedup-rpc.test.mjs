import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { BridgeState } = await import('../src/worker.mjs');
const { handleIngress } = await import('../src/ingress.mjs');
const {
  CATCHUP_MAX_JSON_BYTES,
  normalizeCatchupResponse,
  paginateCatchupByUtf8Bytes,
  parseCatchupQuery,
  resolveWorkspaceDoName,
} = await import('../src/sync-catchup.mjs');
const {
  computeOutputFingerprint,
  postBridgeResult,
  verifyIdempotentCompletionAck,
} = await import('../deploy/cloud-runner-contract.mjs');
const {
  bridgeRequest,
  createDaemonWebSocketClient,
  processClaimedJob,
  resolveBridgeEndpoint,
} = await import('../local/daemon.mjs');
const {
  MAX_SANDBOX_ARTIFACT_BYTES,
  assertSafeSandboxRoot,
  resolveWorkspaceRoot,
} = await import('../local/lib/job-sandbox.mjs');
const { executeGatewayTool } = await import('../scripts/mcp-dynamic-gateway.mjs');
const {
  classifyEventPriority,
  createEventDeduplicator,
  formatProviderFailureCode,
  isWatchHealthEvent,
} = await import('../local/bridge-router.mjs');
const { readLiveChatMessages, withFileMutex } = await import('../scripts/agent-live-sync.mjs');

function createBridgeState(env = {}) {
  const db = new DatabaseSync(':memory:');
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsRead: 0, rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsRead: rows.length, rowsWritten: 0, toArray: () => rows };
    }
    const res = stmt.run(...params);
    return { rowsRead: 0, rowsWritten: Number(res.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {},
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync: fn => fn(),
      async getAlarm() { return null; },
      async setAlarm() {},
    },
  };
  const state = new BridgeState(ctx, env);
  state.setControlMode('RUNNING');
  return { state, db, close: () => db.close() };
}

test('B03: file mode enforces artifact contract for 0, 1, 2097152, 2097153 bytes, wrong filename, and 4th file', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'slice-c-b03-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const prevWs = process.env.AI_BRIDGE_WORKSPACE;
  process.env.AI_BRIDGE_WORKSPACE = tmp;
  t.after(() => {
    if (prevWs === undefined) delete process.env.AI_BRIDGE_WORKSPACE;
    else process.env.AI_BRIDGE_WORKSPACE = prevWs;
  });

  const runCase = async ({ id, task = '/file budget.csv', writeFiles }) => {
    let posted;
    const res = await processClaimedJob({
      secret: 'fixture-secret',
      job: {
        idempotency_key: id,
        lease_token: 1,
        source: 'telegram',
        reply_target: 'telegram:12345:1',
        payload: { task },
        decision: { mode: 'file' },
        target_agent: 'auto',
      },
      sandboxRoot: path.join(tmp, 'jobs'),
      outputDir: path.join(tmp, 'out'),
      route: async (_t, opt) => {
        writeFiles(opt.cwd);
        return { provider: 'codex', status: 'succeeded', output: 'Created artifact.' };
      },
      request: async (_p, _s, body) => {
        posted = body;
        return { updated: true, status: body.ok ? 'succeeded' : 'retry_wait' };
      },
    });
    return { res, posted };
  };

  // 0 files -> missing_artifact
  const zeroFiles = await runCase({ id: 'b03-0files', writeFiles: () => {} });
  assert.equal(zeroFiles.posted.ok, false);
  assert.match(zeroFiles.posted.error, /missing_artifact/);
  assert.equal(zeroFiles.posted.error_details.code, 'missing_artifact');

  // 0-byte file -> missing_artifact
  const zeroBytes = await runCase({
    id: 'b03-0bytes',
    writeFiles: cwd => writeFileSync(path.join(cwd, 'budget.csv'), Buffer.alloc(0)),
  });
  assert.equal(zeroBytes.posted.ok, false);
  assert.match(zeroBytes.posted.error, /missing_artifact/);

  // 1 byte -> succeeds
  const oneByte = await runCase({
    id: 'b03-1byte',
    writeFiles: cwd => writeFileSync(path.join(cwd, 'budget.csv'), Buffer.from('a')),
  });
  assert.equal(oneByte.posted.ok, true);
  assert.equal(oneByte.posted.artifacts.length, 1);

  // Exact limit 2,097,152 bytes -> succeeds
  const exactMax = await runCase({
    id: 'b03-exact-max',
    writeFiles: cwd => writeFileSync(path.join(cwd, 'budget.csv'), Buffer.alloc(MAX_SANDBOX_ARTIFACT_BYTES, 65)),
  });
  assert.equal(exactMax.posted.ok, true);
  assert.equal(exactMax.posted.artifacts.length, 1);

  // 2,097,153 bytes -> too_large
  const overMax = await runCase({
    id: 'b03-over-max',
    writeFiles: cwd => writeFileSync(path.join(cwd, 'budget.csv'), Buffer.alloc(MAX_SANDBOX_ARTIFACT_BYTES + 1, 65)),
  });
  assert.equal(overMax.posted.ok, false);
  assert.match(overMax.posted.error, /too_large/);
  assert.equal(overMax.posted.error_details.code, 'too_large');

  // Wrong filename -> missing_artifact
  const wrongName = await runCase({
    id: 'b03-wrong-name',
    writeFiles: cwd => writeFileSync(path.join(cwd, 'other.txt'), Buffer.from('hello')),
  });
  assert.equal(wrongName.posted.ok, false);
  assert.match(wrongName.posted.error, /missing_artifact/);
  assert.match(wrongName.posted.error, /budget\.csv/);

  // 4th file -> too_many_artifacts
  const fourFiles = await runCase({
    id: 'b03-four-files',
    writeFiles: cwd => {
      for (const name of ['budget.csv', 'f2.txt', 'f3.txt', 'f4.txt']) {
        writeFileSync(path.join(cwd, name), Buffer.from('ok'));
      }
    },
  });
  assert.equal(fourFiles.posted.ok, false);
  assert.match(fourFiles.posted.error, /too_many_artifacts/);
  assert.equal(fourFiles.posted.error_details.code, 'too_many_artifacts');
});

test('B06: mutex blocks live owner even after >15s clock jump, prevents 2-proc overlap, and reclaims crashed owner and stale .reap', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'slice-c-b06-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'sync.lock');

  // 1) Simulated >15s clock jump while owner PID is alive -> no steal, no overlap
  const origNow = Date.now;
  let overlap = false;
  try {
    await withFileMutex(lockPath, async () => {
      Date.now = () => origNow() + 20_000;
      await assert.rejects(
        withFileMutex(lockPath, async () => { overlap = true; }, { deadlineMs: 180 }),
        err => err?.code === 'LIVE_SYNC_MUTEX_BUSY',
      );
    });
  } finally {
    Date.now = origNow;
  }
  assert.equal(overlap, false);

  // 2) Two real child processes contending on the same mutex
  const mutexUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'lib', 'live-sync-mutex.mjs')).href;
  const workerScript = `
    import { withFileMutex } from ${JSON.stringify(mutexUrl)};
    import { appendFileSync } from 'node:fs';
    const [lock, log, tag, holdMs] = process.argv.slice(1);
    await withFileMutex(lock, async () => {
      appendFileSync(log, tag + ':enter\\n');
      await new Promise(r => setTimeout(r, Number(holdMs)));
      appendFileSync(log, tag + ':exit\\n');
    }, { harness: tag, deadlineMs: 5000 });
  `;
  const logFile = path.join(dir, 'order.log');
  const runChild = (tag, holdMs) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, lockPath, logFile, tag, String(holdMs)], { stdio: 'pipe' });
    let stderr = '';
    child.stderr.on('data', d => { stderr += d; });
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`child ${tag} exited ${code}: ${stderr}`)));
  });
  await Promise.all([runChild('p1', 150), runChild('p2', 150)]);
  const lines = readFileSync(logFile, 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 4);
  assert.equal(lines[0].split(':')[0], lines[1].split(':')[0]);
  assert.ok(lines[0].endsWith(':enter') && lines[1].endsWith(':exit'));
  assert.equal(lines[2].split(':')[0], lines[3].split(':')[0]);
  assert.ok(lines[2].endsWith(':enter') && lines[3].endsWith(':exit'));

  // 3) Dead owner + dead stale .reap guard -> recovered cleanly
  writeFileSync(lockPath, JSON.stringify({ pid: 2_147_483_647, createdAt: Date.now() - 60_000, harness: 'crashed', token: 'old' }));
  writeFileSync(`${lockPath}.reap`, JSON.stringify({ pid: 2_147_483_646, createdAt: Date.now() - 60_000 }));
  let recovered = false;
  await withFileMutex(lockPath, async () => { recovered = true; }, { deadlineMs: 2_000 });
  assert.equal(recovered, true);
});

test('B07: empty endpoint env fails explicitly with zero requests to owner host across runner, daemon, and gateway', async () => {
  const prevWorker = process.env.BRIDGE_WORKER_URL;
  const prevUrl = process.env.BRIDGE_URL;
  delete process.env.BRIDGE_WORKER_URL;
  delete process.env.BRIDGE_URL;
  try {
    let calls = 0;
    const spyFetch = async () => { calls += 1; return Response.json({ updated: true }); };

    // Cloud runner contract
    await assert.rejects(
      postBridgeResult({ idempotency_key: 'k', lease_token: 1, ok: true, output: 'ok' }, { secret: 's', request: spyFetch, env: {} }),
      /BRIDGE_WORKER_URL is required/,
    );
    assert.equal(calls, 0);

    // Local daemon endpoint / bridgeRequest / WebSocket
    assert.throws(() => resolveBridgeEndpoint({}), /BRIDGE_WORKER_URL is required/);
    await assert.rejects(
      bridgeRequest('/jobs/claim-next', 's', {}, spyFetch, { env: {} }),
      /BRIDGE_WORKER_URL is required/,
    );
    assert.throws(
      () => createDaemonWebSocketClient({ secret: 's', env: {} }),
      /BRIDGE_WORKER_URL is required/,
    );
    assert.equal(calls, 0);

    // MCP dynamic gateway
    await assert.rejects(
      executeGatewayTool('bridge_status', {}, { secret: 's', env: {}, fetch: spyFetch }),
      /BRIDGE_WORKER_URL is required/,
    );
    assert.equal(calls, 0);

    // Verify two independent custom endpoints route strictly to those hosts
    const seenHosts = [];
    for (const ep of ['https://tenant-a.example.invalid', 'https://tenant-b.example.invalid']) {
      await postBridgeResult(
        { idempotency_key: 'k1', lease_token: 1, ok: true, output: 'ok' },
        { secret: 's', endpoint: ep, request: async u => { seenHosts.push(new URL(u).hostname); return Response.json({ updated: true }); } },
      );
      await executeGatewayTool('bridge_status', {}, {
        secret: 's',
        endpoint: ep,
        env: { BRIDGE_ALLOWED_HOSTS: 'tenant-a.example.invalid,tenant-b.example.invalid' },
        fetch: async u => {
          seenHosts.push(new URL(u).hostname);
          return Response.json({ result: { content: [{ type: 'text', text: '{}' }], isError: false } });
        },
      });
    }
    assert.deepEqual(seenHosts, [
      'tenant-a.example.invalid',
      'tenant-a.example.invalid',
      'tenant-b.example.invalid',
      'tenant-b.example.invalid',
    ]);
  } finally {
    if (prevWorker === undefined) delete process.env.BRIDGE_WORKER_URL;
    else process.env.BRIDGE_WORKER_URL = prevWorker;
    if (prevUrl === undefined) delete process.env.BRIDGE_URL;
    else process.env.BRIDGE_URL = prevUrl;
  }
});

test('B09: workspace DO routing isolates distinct workspaces and preserves single-owner default', () => {
  assert.equal(resolveWorkspaceDoName({}), 'project');
  assert.equal(resolveWorkspaceDoName({ BRIDGE_WORKSPACE_ID: 'lab-bot-1' }), 'lab-bot-1');
  assert.equal(resolveWorkspaceDoName({ BRIDGE_DO_NAME: 'tenant-alpha' }), 'tenant-alpha');
  const reqWithWs = new Request('https://fixture.invalid/chat/sync', { headers: { 'x-bridge-workspace': 'team-b' } });
  // Untrusted header ignored when multi-workspace flag is off
  assert.equal(resolveWorkspaceDoName({}, reqWithWs), 'project');
  // Isolated DO when explicitly enabled
  assert.equal(resolveWorkspaceDoName({ BRIDGE_MULTI_WORKSPACE: '1' }, reqWithWs), 'ws:team-b');
});

test('B13: allowlisted HTTP 409 parser classifies stale_lease, invalid_success, substitution with trace_id and zero raw body leakage', async () => {
  const cases = [
    { body: { stale_lease: true, trace_id: 'tr-stale-1', secret_leak: 'DO_NOT_LEAK_STALE' }, expected: 'stale_lease', trace: 'tr-stale-1' },
    { body: { invalid_success: true, trace_id: 'tr-inv-2', output: 'DO_NOT_LEAK_OUTPUT' }, expected: 'invalid_success', trace: 'tr-inv-2' },
    { body: { substitution: true, trace_id: 'tr-sub-3', error: 'DO_NOT_LEAK_RAW_MSG' }, expected: 'substitution', trace: 'tr-sub-3' },
  ];
  for (const c of cases) {
    let caught;
    try {
      await postBridgeResult(
        { idempotency_key: 'k', lease_token: 1, ok: true, output: 'x' },
        {
          secret: 's',
          endpoint: 'https://fixture.invalid',
          request: async () => Response.json(c.body, { status: 409 }),
          attempts: 1,
        },
      );
    } catch (err) {
      caught = err;
    }
    assert.ok(caught);
    assert.equal(caught.status, 409);
    assert.equal(caught.reason, c.expected);
    assert.equal(caught[c.expected], true);
    assert.equal(caught.trace_id, c.trace);
    assert.ok(caught.message.includes(c.expected));
    assert.ok(caught.message.includes(c.trace));
    assert.ok(!caught.message.includes('DO_NOT_LEAK'));
  }
});

test('B14: idempotent completeJob ack accepts verified replay and rejects mismatched key, attempt, fingerprint, or auth', async t => {
  const reqBody = { idempotency_key: 'job-b14', lease_token: 7, ok: true, output: 'final answer' };
  const fp = computeOutputFingerprint(reqBody.output);

  // Valid replay via postBridgeResult
  const okAck = await postBridgeResult(reqBody, {
    secret: 's',
    endpoint: 'https://fixture.invalid',
    request: async () => Response.json({
      updated: false,
      already_succeeded: true,
      status: 'succeeded',
      idempotency_key: 'job-b14',
      lease_token: 7,
      output_fingerprint: fp,
    }),
  });
  assert.equal(okAck.idempotent_replay, true);

  // Mismatched fingerprint -> rejected
  await assert.rejects(
    postBridgeResult(reqBody, {
      secret: 's',
      endpoint: 'https://fixture.invalid',
      request: async () => Response.json({
        updated: false,
        already_succeeded: true,
        status: 'succeeded',
        output_fingerprint: createHash('sha256').update('different output').digest('hex'),
      }),
    }),
    /output_fingerprint_mismatch/,
  );

  // Mismatched job key / attempt / auth
  assert.equal(verifyIdempotentCompletionAck({ updated: false, already_succeeded: true, status: 'succeeded', idempotency_key: 'other' }, reqBody).reason, 'job_key_mismatch');
  assert.equal(verifyIdempotentCompletionAck({ updated: false, already_succeeded: true, status: 'succeeded', lease_token: 99 }, reqBody).reason, 'attempt_mismatch');
  assert.equal(verifyIdempotentCompletionAck({ updated: false, already_succeeded: true, status: 'succeeded' }, reqBody, { authOk: false }).reason, 'auth_mismatch');

  // Local daemon accepts verified already_succeeded replay
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'slice-c-b14-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const daemonRes = await processClaimedJob({
    secret: 's',
    job: { idempotency_key: 'job-b14-d', lease_token: 3, payload: { task: 'say hi' }, decision: { mode: 'ask' } },
    sandboxRoot: path.join(tmp, 'jobs'),
    outputDir: path.join(tmp, 'out'),
    route: async () => ({ status: 'succeeded', provider: 'codex', output: 'hello world' }),
    request: async () => ({
      updated: false,
      already_succeeded: true,
      status: 'succeeded',
      idempotency_key: 'job-b14-d',
      lease_token: 3,
      output_fingerprint: computeOutputFingerprint('hello world'),
    }),
  });
  assert.equal(daemonRes.status, 'succeeded');
});

test('B21: single path resolver supports custom drive, C:\\Users\\dev, spaces, and Arabic paths while rejecting OS system dirs and ai-agent-bridge', () => {
  const customWs = 'D:\\My Workspace\\مشروع تجريبي';
  assert.equal(resolveWorkspaceRoot(customWs, { platform: 'win32' }), customWs);
  assert.equal(resolveWorkspaceRoot('C:\\Users\\dev\\AI-Bridge-Workspace', { platform: 'win32' }), 'C:\\Users\\dev\\AI-Bridge-Workspace');
  assert.equal(
    assertSafeSandboxRoot(`${customWs}\\jobs`, 'win32', { workspaceRoot: customWs }),
    `${customWs}\\jobs`,
  );
  assert.throws(() => resolveWorkspaceRoot('C:\\Windows\\System32', { platform: 'win32' }), /Unsafe workspace root/);
  assert.throws(() => assertSafeSandboxRoot('C:\\Users\\khale\\AI-Agent-Bridge', 'win32', { workspaceRoot: customWs }), /Unsafe sandbox root/);
  assert.throws(() => assertSafeSandboxRoot('D:\\AI-Agent-Bridge\\jobs', 'win32', { workspaceRoot: customWs }), /Unsafe sandbox root/);
});

test('B26: router deprioritizes watch* checks, dedups 100 identical resource+revision events to 1, breaks loops, and emits short error codes', () => {
  assert.equal(isWatchHealthEvent({ idempotency_key: 'watch-linear-health' }), true);
  assert.equal(classifyEventPriority({ idempotency_key: 'watch-github-1', source: 'linear' }), 'low');
  assert.equal(classifyEventPriority({ idempotency_key: 'tg-1', source: 'telegram' }), 'high');

  const dedup = createEventDeduplicator({ ttlMs: 60_000 });
  const dupes = Array.from({ length: 100 }, () => ({ resource: 'issue:42', revision: 'v7', source: 'linear', idempotency_key: 'watch-42' }));
  dupes.push({ resource: 'issue:99', revision: 'v1', source: 'telegram', idempotency_key: 'user-msg-1' });
  dupes.push({ resource: 'issue:42', revision: 'v7', origin: 'agent-update', self_generated: true, idempotency_key: 'loop-42' });

  const { accepted, dropped } = dedup.batch(dupes);
  assert.equal(accepted.length, 2);
  assert.equal(dropped.length, 100);
  // High priority user event comes before low priority watch* event
  assert.equal(accepted[0].decision.priority, 'high');
  assert.equal(accepted[0].event.idempotency_key, 'user-msg-1');
  assert.equal(accepted[1].decision.priority, 'low');
  assert.equal(dropped.some(d => d.decision.reason === 'update_loop'), true);

  assert.equal(formatProviderFailureCode(new Error('upstream HTTP 503 very long payload...')), 'HTTP_503');
  assert.equal(formatProviderFailureCode(new Error('request timed out after 30s')), 'TIMEOUT');
  assert.equal(formatProviderFailureCode(new Error('insufficient quota')), 'QUOTA_EXCEEDED');
});

test('initial room read filters before the limit even when other rooms have newer messages', () => {
  const { state, close } = createBridgeState();
  const topic = "four-way 'private' review";
  try {
    state.postLiveChat({ id: 'room-1', harness: 'codex', topic, message: 'question' });
    state.postLiveChat({ id: 'room-2', harness: 'antigravity', topic, message: 'summary' });
    state.postLiveChat({ id: 'other-1', harness: 'codex', topic: 'different', message: 'other' });
    state.postLiveChat({ id: 'other-2', harness: 'codex', topic: 'different', message: 'newer' });
    assert.deepEqual(state.getLiveChat({ topic, limit: 2 }).map(row => row.id), ['room-1', 'room-2']);
    assert.deepEqual(state.getLiveChat({ topic, limit: 1 }).map(row => row.id), ['room-2']);
    assert.deepEqual(state.getLiveChat({ topic: 'empty', limit: 2 }), []);
    assert.deepEqual(state.getLiveChat({ limit: 2 }).map(row => row.id), ['other-1', 'other-2']);
  } finally { close(); }
});

test('B36: UTF-8 byte-aware catchup paginates 100x1800 Arabic, 30x3900 Japanese, emoji, and escaped JSON under 262144 B', async t => {
  const { state, close } = createBridgeState();
  t.after(close);
  const root = mkdtempSync(path.join(os.tmpdir(), 'slice-c-b36-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { BRIDGE_URL: 'https://fixture.invalid', BRIDGE_AUTO_DPAPI: '0', BRIDGE_MASTER_TOKEN: 'tok' };

  const fixtures = [
    { name: 'ar100', n: 100, width: 1800, chunk: 'التقرير النهائي يوثق اختبارات المزامنة. ' },
    { name: 'ja30', n: 30, width: 3900, chunk: '各項目の確認を完了した。' },
    { name: 'emojiEsc', n: 40, width: 1600, chunk: '😀 "quoted" \\\\ line\n' },
  ];

  for (const fx of fixtures) {
    const sub = createBridgeState();
    try {
      for (let i = 1; i <= fx.n; i++) {
        const lead = `ID${i} `;
        const msg = lead + fx.chunk.repeat(Math.ceil(fx.width / fx.chunk.length)).slice(0, fx.width - lead.length - 6) + ' ENDMK';
        sub.state.postLiveChat({ id: `${fx.name}-${i}`, harness: 'codex', message: msg });
      }
      const repo = path.join(root, fx.name);
      mkdirSync(path.join(repo, '.agents'), { recursive: true });
      let maxBytes = 0;
      const fetchImpl = async u => {
        const url = new URL(u);
        const page = sub.state.getLiveChat(Object.fromEntries(url.searchParams));
        const size = Buffer.byteLength(JSON.stringify(page), 'utf8');
        maxBytes = Math.max(maxBytes, size);
        assert.ok(size <= 262_144, `${fx.name} page exceeded 262144 B: ${size}`);
        assert.ok(size <= CATCHUP_MAX_JSON_BYTES || page.messages.length === 1);
        return Response.json(page);
      };
      const r1 = await readLiveChatMessages(repo, fx.n, { env, harness: 'goose', fetchImpl });
      assert.equal(r1.messages.length, fx.n, `${fx.name} should deliver all ${fx.n} messages`);
      assert.equal(r1.messages.filter(m => m.endsWith('ENDMK')).length, fx.n, `${fx.name} ENDMK lost`);
      assert.ok(maxBytes <= 262_144);
      const r2 = await readLiveChatMessages(repo, fx.n, { env, harness: 'goose', fetchImpl });
      assert.equal(r2.messages.length, 0, `${fx.name} follow-up poll should return 0`);
    } finally {
      sub.close();
    }
  }

  // Also test dynamic backoff against a legacy server returning >262,144 B on large limit
  for (let i = 1; i <= 100; i++) {
    state.postLiveChat({ id: `legacy-${i}`, harness: 'codex', message: `ID${i} ` + 'ع'.repeat(1790) });
  }
  const repoLegacy = path.join(root, 'legacy');
  mkdirSync(path.join(repoLegacy, '.agents'), { recursive: true });
  const legacySizes = [];
  const legacyFetch = async u => {
    const url = new URL(u);
    const since = Number(url.searchParams.get('since_seq'));
    const limit = Number(url.searchParams.get('limit'));
    legacySizes.push(limit);
    const rows = state.ctx.storage.sql.exec('SELECT seq,id,harness,status,topic,message,peer_id,hlc_ms,created_at FROM live_chat_messages WHERE seq>? ORDER BY seq ASC LIMIT ?', since, limit + 1).toArray();
    const hasMore = rows.length > limit;
    const msgs = hasMore ? rows.slice(0, limit) : rows;
    return Response.json({ messages: msgs, has_more: hasMore, next_since_seq: msgs.at(-1)?.seq ?? since, stream_epoch: 'ep-legacy' });
  };
  const legacyRes = await readLiveChatMessages(repoLegacy, 100, { env, harness: 'goose', fetchImpl: legacyFetch });
  assert.equal(legacyRes.messages.length, 100);
  assert.ok(legacySizes.some(s => s < 100), 'expected dynamic limit backoff when legacy page > 262144 B');
});

test('B37: identity uses workspace+stream_epoch+id/seq (not text dedup); handles 30 identical texts, replays, epoch change, and seq gaps', async t => {
  const { state, close } = createBridgeState();
  t.after(close);
  const root = mkdtempSync(path.join(os.tmpdir(), 'slice-c-b37-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, '.agents'), { recursive: true });
  const env = { BRIDGE_URL: 'https://fixture.invalid', BRIDGE_AUTO_DPAPI: '0', BRIDGE_MASTER_TOKEN: 'tok', BRIDGE_WORKSPACE_ID: 'ws-a' };

  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [1_800_000_000_000])); }
    static now() { return 1_800_000_000_000; }
  };
  try {
    for (let i = 1; i <= 30; i++) state.postLiveChat({ id: `id-${i}`, harness: 'codex', message: 'Ready' });
    const fetchImpl = async u => Response.json(state.getLiveChat(Object.fromEntries(new URL(u).searchParams)));
    const first = await readLiveChatMessages(root, 30, { env, harness: 'goose', fetchImpl });
    const second = await readLiveChatMessages(root, 30, { env, harness: 'goose', fetchImpl });
    assert.equal(first.messages.length, 30);
    assert.equal(second.messages.length, 0);

    // Replay same ID/seq -> no-op
    const replayFetch = async () => Response.json({
      messages: [{ seq: 1, id: 'id-1', harness: 'codex', status: 'open', message: 'Ready' }],
      has_more: false,
      next_since_seq: 1,
      stream_epoch: state.getStreamEpoch(),
    });
    const replayed = await readLiveChatMessages(root, 30, { env, harness: 'goose', fetchImpl: replayFetch });
    assert.equal(replayed.messages.length, 0);

    // Epoch change resets cursor and delivers new stream + handles seq gaps (1, 5, 10)
    const gapFetch = async u => {
      const since = Number(new URL(u).searchParams.get('since_seq'));
      const all = [
        { seq: 1, id: 'g1', harness: 'codex', status: 'open', message: 'Same' },
        { seq: 5, id: 'g5', harness: 'codex', status: 'open', message: 'Same' },
        { seq: 10, id: 'g10', harness: 'codex', status: 'open', message: 'Same' },
      ].filter(r => r.seq > since);
      return Response.json({ messages: all, has_more: false, next_since_seq: all.at(-1)?.seq ?? since, stream_epoch: 'epoch-new' });
    };
    const epochRes = await readLiveChatMessages(root, 30, { env, harness: 'goose', fetchImpl: gapFetch });
    assert.equal(epochRes.messages.length, 3);
    const cursor = JSON.parse(readFileSync(path.join(root, '.agents', '.sync-cursor-goose.json'), 'utf8'));
    assert.equal(cursor.stream_epoch, 'epoch-new');
    assert.equal(cursor.last_edge_seq, 10);
  } finally {
    globalThis.Date = RealDate;
  }
});

test('B38: HTTP and RPC catchup contracts unify mode, since_seq, limit, epoch, has_more with batches 30, 30, 15, 0', async t => {
  const secrets = { BRIDGE_MASTER_TOKEN: 'tok-master', BRIDGE_INTERNAL_DO_TOKEN: 'tok-internal' };
  const { state, close } = createBridgeState(secrets);
  t.after(close);
  for (let i = 1; i <= 75; i++) state.postLiveChat({ id: `m${i}`, harness: 'codex', message: `Event ${i}` });
  const routeTargets = {
    normal: state,
    rpc: { getLiveChat: opts => state.getLiveChat(opts) },
    fallback501: { fetch: async () => new Response(null, { status: 501 }), getLiveChat: opts => state.getLiveChat(opts) },
    fallback404: { fetch: async () => new Response(null, { status: 404 }), getLiveChat: opts => state.getLiveChat(opts) },
  };

  for (const [label, target] of Object.entries(routeTargets)) {
    const req = async u => handleIngress(
      new Request(u, { headers: { authorization: `Bearer ${secrets.BRIDGE_MASTER_TOKEN}` } }),
      { ...secrets, BRIDGE_STATE: { getByName: () => target } },
    );

    const mid = await (await req('https://fixture.invalid/chat/sync?mode=catchup&since_seq=30&limit=30')).json();
    assert.equal(Array.isArray(mid), false, `${label} must return object, not array`);
    assert.equal(mid.messages[0].seq, 31, `${label} first seq`);
    assert.equal(mid.messages.at(-1).seq, 60, `${label} last seq`);
    assert.equal(mid.has_more, true, `${label} has_more`);
    assert.equal(mid.next_since_seq, 60, `${label} next_since_seq`);

    // Full catchup drain yields batches 30, 30, 15, 0
    const batches = [];
    let cursor = 0;
    for (let i = 0; i < 4; i++) {
      const page = await (await req(`https://fixture.invalid/chat/sync?mode=catchup&since_seq=${cursor}&limit=30`)).json();
      batches.push(page.messages.length);
      cursor = page.next_since_seq;
    }
    assert.deepEqual(batches, [30, 30, 15, 0], `${label} batches`);
  }

  // Real 500 error must NOT be converted into empty success
  const errRes = await handleIngress(
    new Request('https://fixture.invalid/chat/sync?mode=catchup&since_seq=0&limit=30', { headers: { authorization: `Bearer ${secrets.BRIDGE_MASTER_TOKEN}` } }),
    { ...secrets, BRIDGE_STATE: { getByName: () => ({ fetch: async () => new Response('boom', { status: 500 }), getLiveChat: opts => state.getLiveChat(opts) }) } },
  );
  assert.equal(errRes.status, 500);

  // Legacy array from old DO RPC normalized safely when mode=catchup
  const q = parseCatchupQuery(new URLSearchParams('mode=catchup&since_seq=30&limit=30'));
  const norm = normalizeCatchupResponse([{ seq: 31, message: 'a' }, { seq: 32, message: 'b' }], q, { streamEpoch: 'ep-1' });
  assert.equal(Array.isArray(norm), false);
  assert.equal(norm.messages.length, 2);
  assert.equal(norm.next_since_seq, 32);
  assert.equal(paginateCatchupByUtf8Bytes([], { safeSince: 9, safeLimit: 10, streamEpoch: 'ep-1' }).next_since_seq, 9);
});
