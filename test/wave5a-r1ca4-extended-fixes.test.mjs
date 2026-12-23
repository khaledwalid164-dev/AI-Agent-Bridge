import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  deleteClientPrivacyData as deletePrivacyStore,
  setClientMemoryOptIn as setOptInStore,
} from '../src/client-privacy-store.mjs';
import { handleIngress } from '../src/ingress.mjs';
import {
  buildPersistedArtifactEntries,
  mergeArtifactStates,
  parsePersistedOutboxState,
} from '../src/outbox-artifact-store.mjs';
import { handleTelegramPrivacyCommand } from '../src/telegram-privacy-commands.mjs';
import {
  deleteClientPrivacyData as deletePrivacyMaint,
  setClientMemoryOptIn as setOptInMaint,
  sweepExpiredPreflightJobs,
} from '../src/worker-quota-maintenance.mjs';

const workerParitySrc = fs.readFileSync(path.resolve('test/worker-parity.test.mjs'), 'utf8');
const harnessHead = workerParitySrc
  .split("\ntest('")[0]
  .replaceAll("import('../src/", `import('${pathToFileURL(path.resolve('src')).href}/`);
const { createDoHarness } = await import(
  `data:text/javascript;base64,${Buffer.from(`${harnessHead}\nexport { createDoHarness }`).toString('base64')}`
);

const TG_ENV = {
  TELEGRAM_WEBHOOK_SECRET: 'fake-only',
  TELEGRAM_BOT_TOKEN: 'fake-only',
  TELEGRAM_ALLOWED_CHAT_IDS: '9999',
  TELEGRAM_ALLOW_PUBLIC_USERS: '1',
};

function telegramReq(text, { seq, userId = 47821, firstName = 'ExampleGuest' }) {
  return new Request('https://fixture.invalid/webhooks/telegram', {
    method: 'POST',
    headers: {
      'x-telegram-bot-api-secret-token': TG_ENV.TELEGRAM_WEBHOOK_SECRET,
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

test('W5A-1: oversized artifact (524289 & 786432) preserves part_index, marks persisted=false/too_large, never resends item3.csv, never marks ledger sent', async () => {
  const env = { ...TG_ENV, BRIDGE_JOB_CALLBACK_TOKEN: 'fixture-callback' };
  const origFetch = globalThis.fetch;

  for (const size of [524288, 524289, 786432]) {
    const rig = createDoHarness(env);
    const s = rig.doInstance;
    s.setControlMode('RUNNING');
    const calls = [];
    let docAttempt = 0;
    const csv = Buffer.from('month,revenue,units\nJune,15000,32\n'.repeat(Math.ceil(size / 28)).slice(0, size));

    globalThis.fetch = async (u, o) => {
      const isDoc = String(u).endsWith('sendDocument');
      const what = isDoc ? o.body.get('document').name : 'text';
      if (isDoc && ++docAttempt === 2) {
        return Response.json({ ok: false, description: 'failed' }, { status: 400 });
      }
      calls.push(what);
      return Response.json({ ok: true, result: { message_id: calls.length } });
    };

    try {
      const fullEnv = { ...env, BRIDGE_STATE: { getByName: () => s } };
      s.dispatchEvent('bundle', 'fixture', { task: 'Prepare data' }, {
        mode: 'router',
        target_agent: 'codex',
        task: 'Prepare data',
        reply_target: 'telegram:123:1',
      });
      const claimed = s.claimNextJob();
      const body = {
        ok: true,
        provider: 'codex',
        output: 'A summary of three listed changes.',
        lease_token: claimed.lease_token,
        lease_generation: claimed.lease_generation,
        idempotency_key: 'bundle',
        artifacts: [1, 2, 3].map(n => ({
          filename: `item${n}.csv`,
          base64: n === 2 ? csv.toString('base64') : 'YSwxCg==',
        })),
      };
      const res = await handleIngress(new Request('https://fixture.invalid/jobs/complete', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.BRIDGE_JOB_CALLBACK_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      }), fullEnv);
      const ack = await res.json();
      assert.equal(res.status, 200);
      assert.equal(ack.reply_delivery?.outbox_status, 'failed');
      assert.deepEqual(calls, ['item1.csv', 'item3.csv', 'text']);

      const retry = await s.drainPendingDeliveries(Date.now() + 121_000);
      const outbox = s.listDeliveryOutbox('bundle')[0];
      const fullRow = s.getDeliveryOutboxRow(outbox.id);
      const parsed = parsePersistedOutboxState(fullRow);

      if (size <= 524_288) {
        assert.equal(retry.sent, 1);
        assert.equal(outbox.status, 'sent');
        assert.deepEqual(calls, ['item1.csv', 'item3.csv', 'text', 'item2.csv']);
        assert.equal(parsed.artifactStates.length, 3);
        assert.equal(parsed.artifactStates[1].persisted, true);
        assert.equal(parsed.artifactStates[1].status, 'sent');
      } else {
        assert.equal(retry.sent, 0);
        assert.equal(retry.failed, 1);
        assert.equal(outbox.status, 'failed');
        // item3.csv MUST NOT be resent on replay.
        assert.deepEqual(calls, ['item1.csv', 'item3.csv', 'text']);
        assert.equal(parsed.artifactStates.length, 3);
        assert.deepEqual(
          parsed.artifactStates.map(a => [a.part_index, a.filename]),
          [[0, 'item1.csv'], [1, 'item2.csv'], [2, 'item3.csv']],
        );
        assert.equal(parsed.artifactStates[0].status, 'sent');
        assert.equal(parsed.artifactStates[1].persisted, false);
        assert.equal(parsed.artifactStates[1].status, 'too_large');
        assert.equal(parsed.artifactStates[1].required, true);
        assert.equal(parsed.artifactStates[2].status, 'sent');
      }
    } finally {
      globalThis.fetch = origFetch;
      await rig.flushWaitUntil();
      rig.close();
    }
  }
});

test('W5A-1b: mergeArtifactStates never cross-matches shifted filenames onto another part slot', () => {
  const persisted = buildPersistedArtifactEntries([
    { filename: 'item1.csv', base64: 'YSwxCg==' },
    { filename: 'item2.csv', base64: Buffer.alloc(524_289, 65).toString('base64') },
    { filename: 'item3.csv', base64: 'YSwxCg==' },
  ]);
  assert.equal(persisted[1].persisted, false);
  assert.equal(persisted[1].part_index, 1);
  persisted[0].status = 'sent';
  persisted[1].status = 'failed';
  persisted[2].status = 'sent';

  // Even if a buggy caller reports item3.csv at part=2, merge must NOT overwrite item2.csv.
  const merged = mergeArtifactStates(persisted, [
    { part: 1, filename: 'item1.csv', status: 'sent' },
    { part: 2, filename: 'item3.csv', status: 'sent' },
  ]);
  assert.equal(merged[1].filename, 'item2.csv');
  assert.equal(merged[1].status, 'failed');
  assert.equal(merged[1].persisted, false);
});

test('W5A-2: sweepExpiredPreflightJobs advances cursor fairly past 50+ eligible legacy queued jobs', async () => {
  const rig = createDoHarness(TG_ENV);
  const s = rig.doInstance;
  s.setControlMode('RUNNING');
  try {
    const queue = (id, agent = 'codex') => s.dispatchEvent(
      id,
      'other',
      { task: 'Single provider' },
      { mode: 'router', target_agent: agent, task: 'Single provider', fallback: false },
      { executionPlane: 'local-daemon', maxQueued: 100 },
    );
    for (let i = 0; i < 50; i += 1) queue(`a${String(i).padStart(2, '0')}`, 'codex');
    queue('z-blocked', 'sambanova');
    rig.db.exec('UPDATE jobs SET offline_deadline_at=NULL, last_error_code=NULL, last_error=NULL');

    const now = Date.now() + 86_405_000;
    const sweep1 = sweepExpiredPreflightJobs(s, now);
    assert.equal(sweep1.scanned, 50);
    assert.equal(sweep1.blocked, 0);

    const sweep2 = sweepExpiredPreflightJobs(s, now + 60_000);
    assert.equal(sweep2.blocked, 1);
    const zRow = rig.db.prepare("SELECT status, last_error_code FROM jobs WHERE idempotency_key='z-blocked'").get();
    assert.equal(zRow.status, 'blocked');
    assert.equal(zRow.last_error_code, 'MISSING_CONDITION');
  } finally {
    await rig.flushWaitUntil();
    rig.close();
  }
});

test('W5A-3: /memory on surfaces write failure honestly when setMemoryOptIn throws or returns ok:false', async () => {
  const rig = createDoHarness(TG_ENV);
  const s = rig.doInstance;
  s.setControlMode('RUNNING');
  const origFetch = globalThis.fetch;
  const replies = [];
  globalThis.fetch = async (u, opt) => {
    if (String(u).endsWith('sendMessage')) replies.push(JSON.parse(opt.body).text);
    return Response.json({ ok: true, result: { message_id: replies.length + 1 } });
  };

  try {
    s.setMemoryOptIn = async () => { throw new Error('simulated write unavailable'); };
    const direct = await handleTelegramPrivacyCommand('/memory on', { doState: s, userId: '47821', chatId: '47821' });
    assert.equal(direct.ok, false);
    assert.equal(direct.persisted, false);
    assert.equal(direct.privacyState.memoryEnabled, false);
    assert.doesNotMatch(direct.text, /now enabled/i);
    assert.match(direct.text, /could not update memory setting/i);

    const env = { ...TG_ENV, BRIDGE_STATE: { getByName: () => s } };
    await handleIngress(telegramReq('/memory on', { seq: 101 }), env);
    await rig.flushWaitUntil();
    assert.equal(rig.db.prepare("SELECT COUNT(*) n FROM client_profiles WHERE user_id='47821'").get().n, 0);
    assert.doesNotMatch(replies.at(-1), /now enabled/i);
    assert.match(replies.at(-1), /could not update memory setting/i);

    s.setMemoryOptIn = async () => ({ ok: false, persisted: false, error: 'quota_full' });
    const softFail = await handleTelegramPrivacyCommand('/memory on', { doState: s, userId: '47821', chatId: '47821' });
    assert.equal(softFail.ok, false);
    assert.equal(softFail.persisted, false);
    assert.equal(softFail.privacyState.memoryEnabled, false);
    assert.doesNotMatch(softFail.text, /now enabled/i);
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});

test('W5A-4: /mydata delete surfaces honest failure on trigger fault, remaining rows, or thrown error', async () => {
  const rig = createDoHarness(TG_ENV);
  const s = rig.doInstance;
  s.setControlMode('RUNNING');
  const origFetch = globalThis.fetch;
  const replies = [];
  globalThis.fetch = async (u, opt) => {
    if (String(u).endsWith('sendMessage')) replies.push(JSON.parse(opt.body).text);
    return Response.json({ ok: true, result: { message_id: replies.length + 1 } });
  };

  try {
    await handleTelegramPrivacyCommand('/memory on', { doState: s, userId: '47821', chatId: '47821' });
    s.recordTelegramUserActivity({ user_id: '47821', chat_id: '47821', display_name: 'Demo', event_id: 'e1', text: 'hello' });
    rig.db.exec("CREATE TRIGGER stop_delete BEFORE DELETE ON client_profiles BEGIN SELECT RAISE(ABORT,'synthetic storage fault'); END");

    // Both deletion helpers report ok:false, deleted:false, partial:true, remaining:1, failed_tables:['client_profiles']
    const maintRes = deletePrivacyMaint(s.ctx.storage.sql, '47821', '47821');
    assert.equal(maintRes.ok, false);
    assert.equal(maintRes.deleted, false);
    assert.equal(maintRes.remaining, 1);
    assert.ok(maintRes.failed_tables.includes('client_profiles'));

    const storeRes = deletePrivacyStore(s.ctx.storage.sql, '47821', '47821');
    assert.equal(storeRes.ok, false);
    assert.equal(storeRes.deleted, false);
    assert.equal(storeRes.remaining, 1);
    assert.ok(storeRes.failed_tables.includes('client_profiles'));

    const env = { ...TG_ENV, BRIDGE_STATE: { getByName: () => s } };
    await handleIngress(telegramReq('/mydata delete', { seq: 102 }), env);
    await rig.flushWaitUntil();
    assert.equal(rig.db.prepare("SELECT COUNT(*) n FROM client_profiles WHERE user_id='47821'").get().n, 1);
    assert.doesNotMatch(replies.at(-1), /have been deleted/i);
    assert.match(replies.at(-1), /client_profiles/);

    // Thrown deleteClientData must also never claim erasure.
    s.deleteClientData = async () => { throw new Error('disk offline'); };
    const thrownRes = await handleTelegramPrivacyCommand('/mydata delete', { doState: s, userId: '47821', chatId: '47821' });
    assert.equal(thrownRes.ok, false);
    assert.equal(thrownRes.persisted, false);
    assert.equal(thrownRes.deleted, false);
    assert.doesNotMatch(thrownRes.text, /have been deleted/i);
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});

test('W5A-5: /memory off for guest with 0 profile rows creates NO client_profiles row, but updates existing row', async () => {
  const rig = createDoHarness(TG_ENV);
  const s = rig.doInstance;
  s.setControlMode('RUNNING');
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ ok: true, result: { message_id: 1 } });

  try {
    const maintOff = setOptInMaint(s.ctx.storage.sql, '47821', '47821', false);
    assert.equal(maintOff.ok, true);
    assert.equal(maintOff.memory_opt_in, false);
    assert.equal(maintOff.updated, false);
    assert.equal(maintOff.created, false);
    assert.equal(rig.db.prepare("SELECT COUNT(*) n FROM client_profiles WHERE user_id='47821'").get().n, 0);

    const storeOff = setOptInStore(s.ctx.storage.sql, '47821', '47821', false);
    assert.equal(storeOff.ok, true);
    assert.equal(storeOff.memory_opt_in, false);
    assert.equal(storeOff.updated, false);
    assert.equal(storeOff.created, false);
    assert.equal(rig.db.prepare("SELECT COUNT(*) n FROM client_profiles WHERE user_id='47821'").get().n, 0);

    const env = { ...TG_ENV, BRIDGE_STATE: { getByName: () => s } };
    await handleIngress(telegramReq('/memory off', { seq: 103 }), env);
    await rig.flushWaitUntil();
    assert.equal(rig.db.prepare("SELECT COUNT(*) n FROM client_profiles WHERE user_id='47821'").get().n, 0);

    // Existing opted-in profile MUST still be updated to memory_opt_in = 0.
    setOptInMaint(s.ctx.storage.sql, '47821', '47821', true);
    assert.equal(rig.db.prepare("SELECT COUNT(*) n FROM client_profiles WHERE user_id='47821'").get().n, 1);
    const turnedOff = setOptInMaint(s.ctx.storage.sql, '47821', '47821', false);
    assert.equal(turnedOff.ok, true);
    assert.equal(turnedOff.updated, true);
    assert.equal(turnedOff.created, false);
    assert.equal(turnedOff.memory_opt_in, false);
    assert.equal(rig.db.prepare("SELECT memory_opt_in FROM client_profiles WHERE user_id='47821'").get().memory_opt_in, 0);
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});
