// Zero-API-key, offline local demo of AI-Agent-Bridge core durability invariants.
// Run from the repository root on Node.js >= 24:
//   node examples/demo.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

// Guarantee zero outbound network access during the demo.
globalThis.fetch = async () => {
  throw new Error('offline demo: outbound network calls are disabled');
};

// Stub Cloudflare's DurableObject base class and inline SQL migration imports
// so the real BridgeState class runs directly in Node.js with in-memory SQLite.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    }
    if (specifier.endsWith('.sql')) {
      return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, _context, nextLoad) {
    if (url === 'cloudflare-workers-stub:DurableObject') {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
      };
    }
    if (url.endsWith('.sql')) {
      const sqlText = readFileSync(new URL(url), 'utf8');
      return {
        format: 'module',
        shortCircuit: true,
        source: `export default ${JSON.stringify(sqlText)};`,
      };
    }
    return nextLoad(url, _context);
  },
});

const { BridgeState } = await import('../src/worker.mjs');

function createLocalBridgeRig() {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null;
  let txDepth = 0;
  const waitUntilTasks = [];

  const execSql = (query, ...params) => {
    const trimmed = String(query).trim();
    const firstWord = trimmed.split(/\s+/)[0]?.toUpperCase() || '';
    const hasReturning = /\bRETURNING\b/i.test(trimmed);
    const looksMultiStatement =
      trimmed.includes(';') &&
      trimmed.split(';').filter(statement => statement.trim()).length > 1 &&
      params.length === 0;
    if (looksMultiStatement) {
      db.exec(query);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(query);
    if (firstWord === 'SELECT' || firstWord === 'PRAGMA' || hasReturning) {
      const rows = stmt.all(...params);
      return { rowsWritten: hasReturning ? rows.length : 0, toArray: () => rows };
    }
    const info = stmt.run(...params);
    return { rowsWritten: Number(info.changes ?? 0), toArray: () => [] };
  };

  const ctx = {
    waitUntil(promise) {
      if (promise && typeof promise.then === 'function') {
        waitUntilTasks.push(promise);
      }
    },
    getWebSockets: () => [],
    storage: {
      sql: { exec: execSql },
      transactionSync(fn) {
        if (txDepth > 0) return fn();
        txDepth += 1;
        db.exec('BEGIN IMMEDIATE');
        try {
          const out = fn();
          db.exec('COMMIT');
          return out;
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        } finally {
          txDepth -= 1;
        }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(ts) { alarmAt = ts; },
    },
  };

  const state = new BridgeState(ctx, {});

  return {
    state,
    async close() {
      try {
        while (waitUntilTasks.length) {
          await Promise.allSettled(waitUntilTasks.splice(0));
        }
      } finally {
        db.close();
      }
    },
  };
}

const rig = createLocalBridgeRig();
try {
  const bridge = rig.state;
  bridge.setControlMode('RUNNING');

  // 1. Idempotent ingress: 100 concurrent deliveries of one event produce 1 job.
  const task = 'Summarize the release status';
  const outcomes = await Promise.all(
    Array.from({ length: 100 }, () =>
      bridge.dispatchEvent(
        'demo-event-1',
        'telegram',
        { task },
        { mode: 'router', target_agent: 'codex', task, reply_target: 'telegram:123:42' },
      ),
    ),
  );
  const duplicates = outcomes.filter(item => item.deduplicated).length;
  assert.equal(duplicates, 99);
  console.log('01   100 duplicate deliveries of one event -> 1 queued job, 99 deduplicated.');

  // 2. Stale lease fencing: completion with an outdated/wrong lease_generation is rejected.
  const claim = bridge.claimNextJob({ targetAgent: 'codex' });
  assert.ok(claim && claim.lease_token, 'expected an active lease claim');
  const completionBody = {
    provider: 'codex',
    ok: true,
    output: 'Sample report generated locally.',
    lease_token: claim.lease_token,
    lease_generation: claim.lease_generation,
  };
  const staleResult = bridge.completeJob('demo-event-1', {
    ...completionBody,
    lease_generation: claim.lease_generation + 1,
  });
  assert.equal(staleResult.fenced, true);
  console.log('02   Completion from wrong lease_generation rejected (fenced=true).');

  // 3. Idempotent completion replay: 1 durable delivery outbox intent, zero duplicate sends.
  const firstComplete = bridge.completeJob('demo-event-1', completionBody);
  assert.equal(firstComplete.updated, true);
  const replay = bridge.completeJob('demo-event-1', completionBody);
  assert.equal(replay.already_succeeded, true);
  assert.equal(replay.delivery_outbox.length, 1);
  console.log('03   Repeated valid completion -> 1 durable delivery intent (no external send attempted).');

  // 4. Ordered offline sync catch-up: paginate 100 messages strictly in order.
  for (let i = 1; i <= 100; i += 1) {
    bridge.postLiveChat({ id: `event-${i}`, harness: 'local', message: `demo message ${i}` });
  }
  let cursor = 0;
  const recovered = [];
  for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
    const page = bridge.getLiveChat({ since_seq: cursor, mode: 'catchup', limit: 7 });
    recovered.push(...page.messages.map(item => item.id));
    cursor = page.next_since_seq;
    if (!page.has_more) break;
  }
  assert.deepEqual(recovered, Array.from({ length: 100 }, (_, i) => `event-${i + 1}`));
  console.log('04   Ordered offline catch-up -> all 100 messages recovered in sequence.');
  console.log('PASS   Node.js + in-memory SQLite. Simulated execution. Zero API keys, zero network.');
} finally {
  await rig.close();
}
