import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  deleteClientPrivacyData,
  ensurePrivacySchema,
  exportClientPrivacyData,
  getClientMemoryOptIn,
  setClientMemoryOptIn,
} from '../src/client-privacy-store.mjs';
import { handleIngress } from '../src/ingress.mjs';
import { handleMcpRequest } from '../src/mcp.mjs';
import { resolveTelegramPrivacyState } from '../src/telegram-identity.mjs';
import { resolveEmailEndpoint, forwardEmail } from '../scripts/instinct-email-forwarder.mjs';
import { resolveOutlookEndpoint, forwardOutlookAlert } from '../scripts/outlook-instinct-forwarder.mjs';
import { probeBridgeDaemonStatus } from '../scripts/self-heal.mjs';
import { runWorkersAi } from '../scripts/bridge-router.mjs';
import { broadcastMilestone } from '../scripts/broadcast-milestone.mjs';

const workerParitySrc = fs.readFileSync(path.resolve('test/worker-parity.test.mjs'), 'utf8');
const harnessHead = workerParitySrc
  .split("\ntest('")[0]
  .replaceAll("import('../src/", `import('${pathToFileURL(path.resolve('src')).href}/`);
const { createDoHarness } = await import(
  `data:text/javascript;base64,${Buffer.from(`${harnessHead}\nexport { createDoHarness }`).toString('base64')}`
);

function telegramReq(text, { seq, userId = 47821, firstName = 'ExampleGuest', secret = 'fake-only' }) {
  return new Request('https://fixture.invalid/webhooks/telegram', {
    method: 'POST',
    headers: {
      'x-telegram-bot-api-secret-token': secret,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      update_id: seq,
      message: {
        message_id: seq,
        date: Math.floor(Date.now() / 1000),
        from: { id: userId, first_name: firstName, language_code: 'en' },
        chat: { type: 'private', id: userId },
        text,
      },
    }),
  });
}

test('B25: guest /start stays ephemeral, /memory on persists, /mydata export returns stored JSON, /mydata delete erases all rows', async () => {
  const te = {
    TELEGRAM_WEBHOOK_SECRET: 'fake-only',
    TELEGRAM_BOT_TOKEN: 'fake-only',
    TELEGRAM_ALLOWED_CHAT_IDS: '9999',
    TELEGRAM_ALLOW_PUBLIC_USERS: '1',
  };
  const rig = createDoHarness(te);
  const doState = rig.doInstance;
  doState.setControlMode('RUNNING');
  const env = { ...te, BRIDGE_STATE: { getByName: () => doState } };

  const replies = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u, opt) => {
    if (String(u).endsWith('sendMessage')) replies.push(JSON.parse(opt.body).text);
    return Response.json({ ok: true, result: { message_id: 1 } });
  };

  try {
    const countUsers = () => rig.db.prepare("SELECT COUNT(*) n FROM telegram_users WHERE user_id='47821'").get().n;
    const countProfiles = () => rig.db.prepare("SELECT COUNT(*) n FROM client_profiles WHERE user_id='47821'").get().n;
    const countJobs = () => rig.db.prepare('SELECT COUNT(*) n FROM jobs').get().n;

    // 1. /start as guest: zero DB rows saved, zero jobs created
    const rStart = await handleIngress(telegramReq('/start', { seq: 101 }), env);
    await rig.flushWaitUntil();
    assert.equal(rStart.status, 200);
    assert.equal(countUsers(), 0);
    assert.equal(countProfiles(), 0);
    assert.equal(countJobs(), 0);
    assert.match(replies.at(-1), /ephemeral guest mode/i);
    replies.length = 0;

    // 2. /mydata export before opt-in returns {}
    await handleIngress(telegramReq('/mydata export', { seq: 102 }), env);
    await rig.flushWaitUntil();
    assert.equal(countUsers(), 0);
    assert.equal(countProfiles(), 0);
    assert.match(replies.at(-1), /\{\}\s*$/);
    replies.length = 0;

    // 3. /memory on sets memory_opt_in = true (1 in SQLite)
    await handleIngress(telegramReq('/memory on', { seq: 103 }), env);
    await rig.flushWaitUntil();
    assert.equal(countProfiles(), 1);
    assert.equal(Boolean(doState.getClientProfile('47821', '47821')?.memory_opt_in), true);
    assert.equal(resolveTelegramPrivacyState(doState.getClientProfile('47821', '47821')).memoryEnabled, true);
    assert.equal(countJobs(), 0);
    replies.length = 0;

    // 4. /memory status reports opt-in enabled
    await handleIngress(telegramReq('/memory status', { seq: 104 }), env);
    await rig.flushWaitUntil();
    assert.match(replies.at(-1), /opt-in memory enabled/i);
    replies.length = 0;

    // 5. /mydata export returns real stored JSON
    await handleIngress(telegramReq('/mydata export', { seq: 105 }), env);
    await rig.flushWaitUntil();
    const exportedJson = JSON.parse(replies.at(-1).split('\n').slice(1).join('\n'));
    assert.equal(exportedJson.user_id, '47821');
    assert.equal(exportedJson.memory_opt_in, true);
    assert.equal(Boolean(exportedJson.profile?.memory_opt_in), true);
    replies.length = 0;

    // 6. Seed additional tables to verify full deletion
    rig.db.prepare(
      "INSERT INTO telegram_users (user_id,chat_id,display_name,first_seen_at,last_seen_at,updated_at) VALUES ('47821','47821','ExampleGuest',1,1,1)",
    ).run();
    rig.db.prepare(
      "INSERT INTO client_memory_notes (id,user_id,chat_id,memory_type,content,content_hash,created_at) VALUES ('n1','47821','47821','semantic','likes tea','h1',1)",
    ).run();
    rig.db.prepare(
      "INSERT INTO conversation_turns (id,user_id,chat_id,role,content,created_at) VALUES ('t1','47821','47821','user','hello',1)",
    ).run();
    rig.db.prepare(
      "INSERT INTO telegram_chat_context (user_id,chat_id,updated_at,expires_at) VALUES ('47821','47821',1,9999999999999)",
    ).run();

    // 7. /memory off resets opt-in to false (0 in SQLite)
    await handleIngress(telegramReq('/memory off', { seq: 106 }), env);
    await rig.flushWaitUntil();
    assert.equal(Boolean(doState.getClientProfile('47821', '47821')?.memory_opt_in), false);
    assert.equal(countJobs(), 0);
    replies.length = 0;

    // 8. /mydata delete removes ALL rows across all tables
    await handleIngress(telegramReq('/mydata delete', { seq: 107 }), env);
    await rig.flushWaitUntil();
    assert.equal(countUsers(), 0);
    assert.equal(countProfiles(), 0);
    assert.equal(rig.db.prepare("SELECT COUNT(*) n FROM client_memory_notes WHERE user_id='47821'").get().n, 0);
    assert.equal(rig.db.prepare("SELECT COUNT(*) n FROM conversation_turns WHERE user_id='47821'").get().n, 0);
    assert.equal(rig.db.prepare("SELECT COUNT(*) n FROM telegram_chat_context WHERE user_id='47821'").get().n, 0);
    assert.equal(doState.getClientProfile('47821', '47821'), null);
    assert.match(replies.at(-1), /deleted/i);
    replies.length = 0;

    // 9. Subsequent /mydata export returns {}
    await handleIngress(telegramReq('/mydata export', { seq: 108 }), env);
    await rig.flushWaitUntil();
    assert.match(replies.at(-1), /\{\}\s*$/);
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});

test('B25: client-privacy-store tolerates missing tables cleanly', () => {
  const emptySql = { exec: () => { throw new Error('no such table: client_profiles'); } };
  assert.equal(ensurePrivacySchema(emptySql), false);
  assert.equal(getClientMemoryOptIn(emptySql, 'u1', 'c1').opted_in, false);
  assert.deepEqual(exportClientPrivacyData(emptySql, 'u1', 'c1'), {});
  const del = deleteClientPrivacyData(emptySql, 'u1', 'c1');
  assert.equal(del.deleted, false);
  const opt = setClientMemoryOptIn(emptySql, 'u1', 'c1', true);
  assert.equal(opt.persisted, false);
});

test('B09: mcp callBridgeState uses resolveWorkspaceDoName when BRIDGE_MULTI_WORKSPACE=1 and defaults to project otherwise', async () => {
  const seenNames = [];
  const fakeDo = {
    status: async () => ({ control_mode: 'RUNNING', jobs: {}, dead_letter: 0, daemons_connected: 0 }),
    fetch: async () => Response.json({ messages: [], next_since_seq: 0, has_more: false }),
    verifyOAuthToken: () => ({ valid: false }),
    recordSecurityEvent: async () => {},
  };
  const envBase = {
    BRIDGE_MASTER_TOKEN: 'master-test-tok',
    BRIDGE_STATE: {
      getByName(name) {
        seenNames.push(name);
        return fakeDo;
      },
    },
  };
  const callChatRead = async (env, wsHeader) => {
    const headers = {
      authorization: 'Bearer master-test-tok',
      'content-type': 'application/json',
      ...(wsHeader ? { 'x-bridge-workspace': wsHeader } : {}),
    };
    const req = new Request('https://fixture.invalid/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bridge_chat_read', arguments: {} } }),
    });
    const res = await handleMcpRequest({
      request: req,
      env,
      state: () => fakeDo,
      readJsonBounded: async r => ({ ok: true, data: await r.json() }),
      validateTaskSize: () => {},
      resolveValidMode: m => m || 'router',
      extractCommandPrefix: () => '',
      validateReplyTarget: v => v,
      validateTargetAgent: v => v,
    });
    assert.equal(res.status, 200);
  };

  await callChatRead(envBase, 'alpha');
  assert.deepEqual(seenNames, ['project']);

  seenNames.length = 0;
  await callChatRead({ ...envBase, BRIDGE_MULTI_WORKSPACE: '1' }, 'alpha');
  assert.deepEqual(seenNames, ['ws:alpha']);

  seenNames.length = 0;
  await callChatRead({ ...envBase, BRIDGE_MULTI_WORKSPACE: '1' }, 'beta');
  assert.deepEqual(seenNames, ['ws:beta']);
});

test('B07: scripts fail closed with no owner endpoint fallback when env is empty', async () => {
  assert.equal(resolveEmailEndpoint({}), '');
  assert.equal(resolveOutlookEndpoint({}), '');

  await assert.rejects(
    () => forwardEmail({ message_id: 'm1', from: 'a@b.test', text: 'hi' }, { secret: 's', policy: { senders: ['a@b.test'] }, endpoint: resolveEmailEndpoint({}) }),
    /BRIDGE_EMAIL_WEBHOOK_URL|BRIDGE_WORKER_URL|BRIDGE_URL/,
  );
  await assert.rejects(
    () => forwardOutlookAlert({ message_id: 'm1', from: 'a@b.test', text: 'hi' }, { secret: 's', endpoint: resolveOutlookEndpoint({}) }),
    /BRIDGE_EMAIL_WEBHOOK_URL|BRIDGE_WORKER_URL|BRIDGE_URL/,
  );
  await assert.rejects(
    () => runWorkersAi('hi', { secret: 's', endpoint: '' }),
    /BRIDGE_WORKER_URL|BRIDGE_URL/,
  );

  const probe = await probeBridgeDaemonStatus({
    platform: 'win32',
    env: {},
    fetchImpl: async () => { throw new Error('must not fetch'); },
  });
  assert.equal(probe.ok, false);
  assert.equal(probe.reason, 'missing_bridge_url');

  const bc = await broadcastMilestone({
    title: 'Test',
    summary: 'No owner defaults',
    env: { SLACK_BOT_TOKEN: 'xoxb-fake', NOTION_TOKEN: 'ntn_fake', GITHUB_DISPATCH_TOKEN: 'ghp_fake' },
    repoRoot: fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'bc-test-')),
    useVault: false,
    skipLocal: true,
    fetchImpl: async () => { throw new Error('must not fetch owner IDs'); },
  });
  assert.equal(bc.targets.slack.reason, 'missing_slack_channel_id');
  assert.equal(bc.targets.notion.reason, 'missing_notion_database_id');
  assert.equal(bc.targets.github.reason, 'missing_github_repo');
});
