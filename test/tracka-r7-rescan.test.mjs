// Track-A round7 rescan proof tests: empty-credential timingSafeEqual,
// capped upstream JSON reads, scope_denied audit-write coalescing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readBoundedJsonBody, timingSafeEqual } from '../src/security.mjs';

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
const { BridgeState } = await import('../src/worker.mjs');

test('round7 timingSafeEqual: empty never authenticates', () => {
  assert.equal(timingSafeEqual('', ''), false);
  assert.equal(timingSafeEqual('', 'x'), false);
  assert.equal(timingSafeEqual('x', ''), false);
  assert.equal(timingSafeEqual('abc', 'abc'), true);
  assert.equal(timingSafeEqual('abc', 'abd'), false);
});

test('round7 readBoundedJsonBody caps oversized upstream JSON, parses small, keeps json()-only doubles', async () => {
  const big = new Response(JSON.stringify({ pad: 'x'.repeat(300_000) }), { headers: { 'content-type': 'application/json' } });
  await assert.rejects(readBoundedJsonBody(big), err => err.code === 'PAYLOAD_TOO_LARGE');
  const small = new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
  assert.deepEqual(await readBoundedJsonBody(small), { ok: true });
  assert.deepEqual(await readBoundedJsonBody({ json: async () => ({ ok: 1 }) }), { ok: 1 });
  await assert.rejects(readBoundedJsonBody(new Response('not json')));
});

test('round7 recordSecurityEvent coalesces identical denials, distinct ops still record', () => {
  const db = new DatabaseSync(':memory:');
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = stmt.run(...params);
    return { rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {},
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) { return fn(); },
      async getAlarm() { return null; },
      async setAlarm() {},
    },
  };
  const state = new BridgeState(ctx, {});
  try {
    const details = { required_scope: 'mcp:write', operation: 'bridge_dispatch' };
    assert.equal(state.recordSecurityEvent('scope_denied', 'mcp', details).recorded, true);
    for (let i = 0; i < 20; i += 1) {
      assert.deepEqual(state.recordSecurityEvent('scope_denied', 'mcp', details), { recorded: false, coalesced: true, event: 'scope_denied' });
    }
    assert.equal(state.recordSecurityEvent('scope_denied', 'mcp', { required_scope: 'bridge:control', operation: 'bridge_control' }).recorded, true);
    const count = db.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE event_type='scope_denied'").get().c;
    assert.equal(count, 2, '21 identical denials + 1 distinct = 2 audit rows, not 22');
  } finally { db.close(); }
});
