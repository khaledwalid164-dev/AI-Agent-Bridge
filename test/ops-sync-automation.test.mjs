import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  clearEdgeChatSyncCache,
  postLiveChatMessage,
  resolveEdgeChatSyncConfig,
  runLiveSync,
} from '../scripts/agent-live-sync.mjs';
import {
  broadcastMilestone,
  buildBroadcastPayloads,
  redactForBroadcast,
} from '../scripts/broadcast-milestone.mjs';
import { hmacSha256Hex } from '../src/security.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp' : os.tmpdir();

function createGitFixture(prefix = 'ops-sync-') {
  mkdirSync(tempRoot, { recursive: true });
  const repo = mkdtempSync(path.join(tempRoot, prefix));
  const files = {
    'AGENTS.md': 'Read .agents/PROJECT_MEMORY.md and .agents/target-invariants.json before edit; node scripts/drift-guardian.mjs --mode=stop\n',
    '.agents/HANDOFF_LOG.md': '# Handoff Log\n\n- Initial entry (antigravity)\n',
    '.agents/PROJECT_MEMORY.md': '# AI-Agent-Bridge — Shared Project Memory\n\n- Live Worker: `https://ai-agent-bridge.khaledwalid164.workers.dev`\n',
    '.agents/LIVE_CHAT.md': '# AI-Agent-Bridge — Live Real-Time Agent Chat\n\n',
    '.agents/vault-manifest.json': JSON.stringify({ keys: [{ name: 'BRIDGE_MASTER_TOKEN', configured: true }] }),
    'wrangler.jsonc': JSON.stringify({
      observability: { logs: { invocation_logs: false }, traces: { enabled: false, persist: false } },
      vars: {
        SLACK_CHANNEL_ID: 'C0CML04BXS6',
        NOTION_DB_AGENT_LEDGER: '4271aa68f3c58198bcf6eebf1a0a8e4c',
        NOTION_DB_DAILY_OPS: '4271aa68f3c581479357d556b1b1efa6',
        GITHUB_REPO: 'khaledwalid164-dev/AI-Agent-Bridge',
      },
      durable_objects: { bindings: [{ class_name: 'BridgeState' }] },
    }),
  };
  for (const [rel, text] of Object.entries(files)) {
    const dest = path.join(repo, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, text, 'utf8');
  }
  execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'ops-sync@example.invalid'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Ops Sync Test'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'init fixture'], { cwd: repo, stdio: 'ignore', windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  return repo;
}

test('resolveEdgeChatSyncConfig enforces explicit endpoint (B07), DPAPI opt-in, and stays offline by default', () => {
  clearEdgeChatSyncCache();
  assert.equal(resolveEdgeChatSyncConfig({}), null);
  assert.equal(
    resolveEdgeChatSyncConfig({ BRIDGE_AUTO_DPAPI: '1' }, { existsSyncImpl: () => false }),
    null,
  );
  // B07: DPAPI token alone without explicit BRIDGE_URL / BRIDGE_WORKER_URL must fail closed.
  assert.equal(
    resolveEdgeChatSyncConfig(
      { BRIDGE_AUTO_DPAPI: '1' },
      {
        platform: 'win32',
        existsSyncImpl: () => true,
        readSecretImpl: name => (name === 'BRIDGE_MASTER_TOKEN' ? 'dpapi-master-token' : ''),
      },
    ),
    null,
  );
  assert.equal(
    resolveEdgeChatSyncConfig({ BRIDGE_URL: 'http://evil.example.com/bridge', BRIDGE_MASTER_TOKEN: 'tok' }),
    null,
  );
  const resolvedFromVault = resolveEdgeChatSyncConfig(
    { BRIDGE_AUTO_DPAPI: '1' },
    {
      platform: 'win32',
      existsSyncImpl: () => true,
      readSecretImpl: name => {
        if (name === 'BRIDGE_WORKER_URL') return 'https://custom-bridge.example.invalid';
        if (name === 'BRIDGE_MASTER_TOKEN') return 'dpapi-master-token';
        return '';
      },
    },
  );
  assert.deepEqual(resolvedFromVault, {
    baseUrl: 'https://custom-bridge.example.invalid',
    token: 'dpapi-master-token',
  });
  const resolvedFromEnv = resolveEdgeChatSyncConfig(
    { BRIDGE_WORKER_URL: 'https://env-bridge.example.invalid', BRIDGE_MASTER_TOKEN: 'env-master-token' },
    { platform: 'linux', existsSyncImpl: () => false },
  );
  assert.deepEqual(resolvedFromEnv, {
    baseUrl: 'https://env-bridge.example.invalid',
    token: 'env-master-token',
  });
});

test('agent-live-sync session-start emits LIVE_CHAT_RECENT, CROSS_SESSION_FEED, LATEST_DEPLOY_STATUS and pre-tool emits cursor delta without lock', async t => {
  const repo = createGitFixture('ops-sync-cursor-');
  const feedDir = mkdtempSync(path.join(tempRoot, 'ops-feed-'));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
    rmSync(feedDir, { recursive: true, force: true, maxRetries: 3 });
  });

  const feedMdPath = path.join(feedDir, 'LIVE_CROSS_SESSION_FEED.md');
  writeFileSync(feedMdPath, '# Cross Feed\n- `antigravity`: shipped Wave 3 sync\n- `codex`: ready\n', 'utf8');
  await postLiveChatMessage(repo, 'antigravity', 'Initial Wave 3 message', { topic: 'sync', status: 'propose', env: {} });

  const env = { ...process.env, BRIDGE_CROSS_FEED_MD: feedMdPath, BRIDGE_URL: '', BRIDGE_AUTO_DPAPI: '0' };
  const startProc = spawnSync(process.execPath, [
    path.join(repoRoot, 'scripts/agent-live-sync.mjs'),
    '--mode=session-start',
    '--harness=codex',
    `--repo=${repo}`,
  ], { encoding: 'utf8', env, windowsHide: true, timeout: 10_000 });
  assert.equal(startProc.status, 0, startProc.stderr);
  assert.match(startProc.stdout, /\[LIVE-SYNC codex\]/);
  assert.match(startProc.stdout, /LIVE_CHAT_RECENT:/);
  assert.match(startProc.stdout, /Initial Wave 3 message/);
  assert.match(startProc.stdout, /CROSS_SESSION_FEED:/);
  assert.match(startProc.stdout, /shipped Wave 3 sync/);
  assert.match(startProc.stdout, /LATEST_DEPLOY_STATUS:/);

  // Immediately after session-start, pre-tool has zero unseen delta
  const noDeltaProc = spawnSync(process.execPath, [
    path.join(repoRoot, 'scripts/agent-live-sync.mjs'),
    '--mode=pre-tool',
    '--harness=codex',
    `--repo=${repo}`,
  ], {
    input: JSON.stringify({ tool_name: 'Read', tool_input: { path: 'README.md' } }),
    encoding: 'utf8',
    env,
    windowsHide: true,
    timeout: 10_000,
  });
  assert.equal(noDeltaProc.status, 0, noDeltaProc.stderr);
  assert.equal(noDeltaProc.stdout.trim(), '');
  assert.equal(existsSync(path.join(repo, '.agents/LIVE_WORKSPACE_STATE.lock')), false);

  // New partner message arrives -> Codex pre-tool prints [LIVE-CHAT-DELTA]
  await postLiveChatMessage(repo, 'antigravity', 'Hotfix deployed to Worker', { topic: 'deploy', status: 'fixed', env: {} });
  const deltaProc = spawnSync(process.execPath, [
    path.join(repoRoot, 'scripts/agent-live-sync.mjs'),
    '--mode=pre-tool',
    '--harness=codex',
    `--repo=${repo}`,
  ], {
    input: JSON.stringify({ tool_name: 'Read', tool_input: { path: 'README.md' } }),
    encoding: 'utf8',
    env,
    windowsHide: true,
    timeout: 10_000,
  });
  assert.equal(deltaProc.status, 0, deltaProc.stderr);
  assert.match(deltaProc.stdout, /\[LIVE-CHAT-DELTA\] 1 new message\(s\):/);
  assert.match(deltaProc.stdout, /Hotfix deployed to Worker/);
  assert.equal(existsSync(path.join(repo, '.agents/LIVE_WORKSPACE_STATE.lock')), false);

  // --quiet suppresses delta stdout even when new partner message exists
  await postLiveChatMessage(repo, 'dsh', 'Quiet mode check message', { topic: 'test', status: 'discuss', env: {} });
  const quietProc = spawnSync(process.execPath, [
    path.join(repoRoot, 'scripts/agent-live-sync.mjs'),
    '--mode=pre-tool',
    '--harness=codex',
    '--quiet',
    `--repo=${repo}`,
  ], {
    input: JSON.stringify({ tool_name: 'Read', tool_input: { path: 'README.md' } }),
    encoding: 'utf8',
    env,
    windowsHide: true,
    timeout: 10_000,
  });
  assert.equal(quietProc.status, 0, quietProc.stderr);
  assert.equal(quietProc.stdout.trim(), '');

  // Antigravity harness pre-tool always emits clean single-line JSON even when delta exists
  await postLiveChatMessage(repo, 'codex', 'Codex reply for agy', { topic: 'test', status: 'agree', env: {} });
  const agyProc = spawnSync(process.execPath, [
    path.join(repoRoot, 'scripts/agent-live-sync.mjs'),
    '--mode=pre-tool',
    '--harness=antigravity',
    `--repo=${repo}`,
  ], {
    input: JSON.stringify({ tool_name: 'Read', tool_input: { path: 'README.md' } }),
    encoding: 'utf8',
    env,
    windowsHide: true,
    timeout: 10_000,
  });
  assert.equal(agyProc.status, 0, agyProc.stderr);
  const agyJson = JSON.parse(agyProc.stdout.trim());
  assert.equal(agyJson.allow_tool, true);

  // Also ensure programmatic runLiveSync returns chat_delta cleanly
  await postLiveChatMessage(repo, 'goose', 'Programmatic delta check', { topic: 'test', status: 'agree', env: {} });
  const progDelta = await runLiveSync({ repo, mode: 'pre-tool', harness: 'codex', workspaceRoot: feedDir });
  assert.equal(progDelta.pass, true);
  assert.ok(progDelta.chat_delta.some(line => line.includes('Programmatic delta check')));
});

test('broadcast-milestone redacts secrets, builds payloads, fans out across mocked targets, and survives partial failures', async t => {
  const repo = createGitFixture('ops-broadcast-');
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));

  const fakeOpenAi = ['sk', '1234567890abcdefghij'].join('-');
  const fakeSlack = ['xoxb', '1234567890', 'abcdef123456'].join('-');
  const fakeGh = ['ghp', '1234567890abcdefghijkl'].join('_');
  const fakeNotion = ['ntn', '1234567890abcdefghijkl'].join('_');
  const fakeLinear = ['lin', 'api', '123456', '7890abcdef'].join('_'); // split so no secret-shaped literal lands in history

  const redacted = redactForBroadcast(`Tokens: ${fakeOpenAi} ${fakeSlack} ${fakeGh} ${fakeNotion} ${fakeLinear}`);
  for (const s of [fakeOpenAi, fakeSlack, fakeGh, fakeNotion, fakeLinear]) {
    assert.equal(redacted.includes(s), false);
  }
  assert.match(redacted, /\[REDACTED\]/);

  const dryRes = await broadcastMilestone({
    title: `Dry Run ${fakeOpenAi}`,
    summary: 'Verified dry-run behavior',
    repoRoot: repo,
    useVault: false,
    dryRun: true,
  });
  assert.equal(dryRes.dry_run, true);
  assert.equal(dryRes.payloads.title.includes(fakeOpenAi), false);
  assert.equal(existsSync(path.join(repo, 'docs/SYSTEM_AUDIT_HISTORY.md')), false);

  const requests = [];
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    requests.push({ url: u, method: init.method || 'GET', body: init.body ? String(init.body) : '' });
    if (u.endsWith('/chat/sync')) return Response.json({ ok: true, id: JSON.parse(init.body || '{}').id, seq: 1 });
    if (u.includes('slack.com/api/chat.postMessage')) return Response.json({ ok: true, channel: 'C0CML04BXS6', ts: '1799999.1' });
    if (u.includes('api.notion.com/v1/databases/')) {
      return Response.json({ properties: { MilestoneTitle: { type: 'title' }, When: { type: 'date' }, Agent: { type: 'rich_text' } } });
    }
    if (u.includes('api.notion.com/v1/pages')) return Response.json({ id: 'page-123', url: 'https://notion.so/page-123' });
    if (u.includes('api.github.com/repos/') && (init.method || 'GET') === 'GET') {
      return Response.json([{ number: 77, title: '[AI-Agent-Bridge] Milestone Ledger' }]);
    }
    if (u.includes('api.github.com/repos/') && init.method === 'POST') return Response.json({ id: 901 });
    if (u.includes('api.linear.app/graphql')) {
      const gql = JSON.parse(init.body);
      if (gql.query.includes('LinearMeta')) {
        return Response.json({ data: { teams: { nodes: [{ id: 'team-1', name: 'Bridge' }] }, projects: { nodes: [{ id: 'proj-1', name: 'P-KHA-1' }] } } });
      }
      return Response.json({ data: { issueCreate: { success: true, issue: { id: 'lin-1', identifier: 'KHA-99' } } } });
    }
    return new Response('Not Found', { status: 404 });
  };

  const fullRes = await broadcastMilestone({
    title: 'Ops Sync Wave Complete',
    summary: `All 5 harnesses synced cleanly without leaking ${fakeSlack}`,
    commit: '163359dabcdef123456',
    versionId: '6e531036-745b-4ba7-808c-c5e7fabc34df',
    testsSummary: '5/5 suites green',
    nextSteps: 'Deploy and verify live probes',
    repoRoot: repo,
    useVault: false,
    env: {
      BRIDGE_URL: 'https://ai-agent-bridge.khaledwalid164.workers.dev',
      BRIDGE_MASTER_TOKEN: 'edge-token-fixture',
      SLACK_BOT_TOKEN: fakeSlack,
      NOTION_TOKEN: fakeNotion,
      GITHUB_DISPATCH_TOKEN: fakeGh,
      LINEAR_API_KEY: fakeLinear,
    },
    fetchImpl: mockFetch,
  });

  assert.equal(fullRes.ok, true);
  assert.equal(fullRes.targets.local_docs.ok, true);
  assert.equal(fullRes.targets.live_chat_edge.ok, true);
  assert.equal(fullRes.targets.live_chat_edge.edge_synced, true);
  assert.equal(fullRes.targets.slack.ok, true);
  assert.equal(fullRes.targets.notion.ok, true);
  assert.equal(fullRes.targets.github.ok, true);
  assert.equal(fullRes.targets.github.issue_number, 77);
  assert.equal(fullRes.targets.linear.ok, true);
  assert.equal(fullRes.targets.linear.identifier, 'KHA-99');

  const notionPageReq = requests.find(r => r.url.includes('api.notion.com/v1/pages'));
  const notionBody = JSON.parse(notionPageReq.body);
  assert.ok(notionBody.properties.MilestoneTitle, 'Notion payload should use discovered title property name');

  const auditHistory = readFileSync(path.join(repo, 'docs/SYSTEM_AUDIT_HISTORY.md'), 'utf8');
  const projectMem = readFileSync(path.join(repo, '.agents/PROJECT_MEMORY.md'), 'utf8');
  assert.match(auditHistory, /Ops Sync Wave Complete/);
  assert.match(projectMem, /Ops Sync Wave Complete/);
  assert.equal(auditHistory.includes(fakeSlack), false);

  // Partial failure: Slack 500 must not prevent Notion/GitHub/Linear from succeeding
  const partialRes = await broadcastMilestone({
    title: 'Partial Failure Resilience',
    summary: 'Slack fails but others succeed',
    repoRoot: repo,
    useVault: false,
    skipLocal: true,
    env: {
      SLACK_BOT_TOKEN: fakeSlack,
      NOTION_TOKEN: fakeNotion,
      GITHUB_DISPATCH_TOKEN: fakeGh,
      LINEAR_API_KEY: fakeLinear,
    },
    fetchImpl: async (url, init) => {
      if (String(url).includes('slack.com')) return new Response('boom', { status: 500 });
      return mockFetch(url, init);
    },
  });
  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.partial, true);
  assert.equal(partialRes.targets.slack.ok, false);
  assert.equal(partialRes.targets.notion.ok, true);
  assert.equal(partialRes.targets.github.ok, true);
  assert.equal(partialRes.targets.linear.ok, true);
});

test('gmail-instinct-apps-script doPost verifies Worker HMAC signatures (both bare hex and sha256=) and enforces sender allowlist', async () => {
  const gsSource = readFileSync(path.join(repoRoot, 'scripts/gmail-instinct-apps-script.gs'), 'utf8');
  const crypto = await import('node:crypto');
  const sentEmails = [];
  const secret = 'instinct-outbound-hmac-secret';
  const sandbox = {
    Utilities: {
      Charset: { UTF_8: 'UTF_8' },
      computeHmacSha256Signature: (msg, key) => [...crypto.createHmac('sha256', key).update(msg).digest()],
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: k => (k === 'CF_HMAC_SECRET' ? secret : k === 'ALLOWED_SENDERS' ? 'khaled@example.com' : ''),
      }),
    },
    ContentService: {
      MimeType: { JSON: 'JSON' },
      createTextOutput: text => ({
        _text: text,
        setMimeType() { return this; },
        getContent() { return this._text; },
      }),
    },
    GmailApp: {
      sendEmail: (to, subject, body) => { sentEmails.push({ to, subject, body }); },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(gsSource, sandbox);

  const payload = {
    idempotency_key: 'job-gmail-1',
    reply_target: 'email:khaled@example.com',
    status: 'succeeded',
    provider: 'codex',
    task: 'Verify Gmail outbound webhook',
    summary: 'Outbound reply delivered cleanly.',
  };
  const rawBody = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const bareHexSig = await hmacSha256Hex(secret, `${ts}.${rawBody}`);

  // 1) Bare hex signature matching src/reply-delivery.mjs:deliverEmailDigestWebhook
  const okRes = JSON.parse(sandbox.doPost({
    postData: { contents: rawBody },
    headers: { 'X-Bridge-Timestamp': ts, 'X-Bridge-Signature': bareHexSig },
  }).getContent());
  assert.equal(okRes.ok, true);
  assert.equal(okRes.delivered, true);
  assert.equal(okRes.recipient, 'khaled@example.com');
  assert.equal(sentEmails.length, 1);
  assert.match(sentEmails[0].subject, /\[AI-BRIDGE-REPLY\] succeeded/);

  // 2) sha256= prefixed signature also works
  const prefixedRes = JSON.parse(sandbox.doPost({
    postData: { contents: rawBody },
    headers: { 'x-bridge-timestamp': ts, 'x-bridge-signature': `sha256=${bareHexSig}` },
  }).getContent());
  assert.equal(prefixedRes.ok, true);
  assert.equal(sentEmails.length, 2);

  // 3) Invalid signature fails closed
  const badSigRes = JSON.parse(sandbox.doPost({
    postData: { contents: rawBody },
    headers: { 'x-bridge-timestamp': ts, 'x-bridge-signature': '0'.repeat(64) },
  }).getContent());
  assert.equal(badSigRes.ok, false);
  assert.equal(badSigRes.error, 'unauthorized');
  assert.equal(sentEmails.length, 2);

  // 4) Non-allowlisted recipient fails closed
  const evilBody = JSON.stringify({ ...payload, reply_target: 'email:attacker@evil.invalid' });
  const evilSig = await hmacSha256Hex(secret, `${ts}.${evilBody}`);
  const evilRes = JSON.parse(sandbox.doPost({
    postData: { contents: evilBody },
    headers: { 'x-bridge-timestamp': ts, 'x-bridge-signature': evilSig },
  }).getContent());
  assert.equal(evilRes.ok, false);
  assert.equal(evilRes.error, 'recipient_not_allowlisted');
  assert.equal(sentEmails.length, 2);
});

test('PowerShell ops scripts pass self-check and backup-bridge-state creates E:-only git bundle with retention', { skip: process.platform !== 'win32' }, t => {
  for (const [script, regex] of [
    ['scripts\\backup-bridge-state.ps1', /BACKUP_BRIDGE_SELFCHECK ok=true/],
    ['scripts\\poll-outlook-instinct.ps1', /OUTLOOK_INSTINCT_POLL_SELFCHECK ok=true/],
    ['scripts\\run-muse-dpapi.ps1', /MUSE_RUNNER_SELFCHECK ok=true/],
    ['scripts\\run-continuous-free-audit.ps1', /CONTINUOUS_AUDIT_SELFCHECK selfHeal=True drift=True/],
  ]) {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(repoRoot, script), '-SelfCheckOnly', '-BridgeRepo', repoRoot],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.match(out, regex, `${script} self-check failed: ${out}`);
  }

  const repo = createGitFixture('ops-backup-repo-');
  const backupRoot = mkdtempSync(path.join(tempRoot, 'ops-backup-store-'));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
    rmSync(backupRoot, { recursive: true, force: true, maxRetries: 3 });
  });

  // Pre-seed 2 older fake snapshot folders so retention=2 prunes down to 2 after adding a real snapshot
  mkdirSync(path.join(backupRoot, 'snapshot-20260101T000001Z'), { recursive: true });
  mkdirSync(path.join(backupRoot, 'snapshot-20260101T000002Z'), { recursive: true });

  const backupOut = execFileSync(
    'powershell.exe',
    [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(repoRoot, 'scripts\\backup-bridge-state.ps1'),
      '-BridgeRepo', repo,
      '-BackupRoot', backupRoot,
      '-KeepCount', '2',
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.match(backupOut, /BACKUP_BRIDGE_OK .*retained=2 pruned=1/);

  const dirs = readdirSync(backupRoot).filter(d => d.startsWith('snapshot-')).sort();
  assert.equal(dirs.length, 2);
  const newestDir = path.join(backupRoot, dirs[1]);
  assert.equal(existsSync(path.join(newestDir, 'repo-all.bundle')), true);
  assert.equal(existsSync(path.join(newestDir, 'state', 'LIVE_CHAT.md')), true);
  assert.equal(existsSync(path.join(newestDir, 'state', 'PROJECT_MEMORY.md')), true);
  const manifest = JSON.parse(readFileSync(path.join(newestDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.plaintext_secrets_written, false);
  const bundle = readFileSync(path.join(newestDir, 'repo-all.bundle'));
  assert.equal(manifest.bundle_sha256, createHash('sha256').update(bundle).digest('hex'));
});
