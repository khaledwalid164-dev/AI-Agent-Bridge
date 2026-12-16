import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const { handleIngress } = await import('../src/ingress.mjs');
const { consumeQueuedMediaEntry } = await import('../local/daemon-media-queue.mjs');

test('cloud-callback consensus final marks consensus final_delivered_at immediately', async () => {
  const marked = [];
  const sessionId = 'tg-991001';
  const mockDoState = {
    jobStatus: async () => ({ target_agent: 'muse', execution_plane: 'muse-connector' }),
    completeExternalHandoff: async () => ({ updated: true, status: 'succeeded', task: 'q', reply_target: 'telegram:12345' }),
    recordConsensusVote: async () => ({
      action: 'final',
      outcome: 'agreed',
      reply_target: 'telegram:12345',
      text: 'Agreed answer',
      participants: ['muse', 'instinct'],
    }),
    enqueueDeliveryIntent: async () => ({ id: `${sessionId}:telegram:0:abc`, channel: 'telegram', status: 'pending' }),
    claimDeliveryIntent: async () => ({ id: `${sessionId}:telegram:0:abc` }),
    markDeliveryIntent: async () => ({ status: 'sent' }),
    recordHopTelemetry: async () => {},
    markConsensusFinalDelivered: async (sid, ts) => { marked.push({ sid, ts }); return { marked: 1 }; },
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('api.telegram.org')) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  try {
    const req = new Request('https://bridge.example/jobs/cloud-callback', {
      method: 'POST',
      headers: {
        authorization: 'Bearer cb-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        idempotency_key: `${sessionId}:dual:muse:r1`,
        ok: true,
        output: 'Agreed answer',
        provider: 'muse',
      }),
    });
    const res = await handleIngress(
      req,
      {
        CLOUD_CALLBACK_SECRET: 'cb-secret',
        TELEGRAM_BOT_TOKEN: 'bot-tok',
        BRIDGE_STATE: { getByName: () => mockDoState, idFromName: () => 'id', get: () => mockDoState },
      },
      { waitUntil: () => {} },
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.reply_delivery?.delivered, true);
    assert.equal(marked.length, 1);
    assert.equal(marked[0].sid, sessionId);
    assert.equal(typeof marked[0].ts, 'number');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('daemon-media-queue retries transient Windows EPERM/EBUSY on .part -> final rename', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'win-rename-'));
  try {
    const entry = {
      status: 'queued_unread',
      explicit_unread: true,
      kind: 'telegram_link_reference',
      reference: { url: 'https://example.com/report.txt', file_name: 'report.txt' },
    };
    const payload = new TextEncoder().encode('transient rename test payload');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    let renameAttempts = 0;
    const { rename: fsRename } = await import('node:fs/promises');
    const flakyRename = async (src, dst) => {
      renameAttempts += 1;
      if (renameAttempts === 1) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      if (renameAttempts === 2) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      return fsRename(src, dst);
    };
    const res = await consumeQueuedMediaEntry({
      entry,
      jobKey: 'win-rename-1',
      outputDir: tmp,
      downloaders: {
        link: async ({ sink }) => {
          await sink(payload);
          return { bytes: payload.length, sha256 };
        },
        rename: flakyRename,
      },
    });
    assert.equal(renameAttempts, 3);
    assert.equal(res.sha256, sha256);
    assert.equal(await readFile(res.local_path, 'utf8'), 'transient rename test payload');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
