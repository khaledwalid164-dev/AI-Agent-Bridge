import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  approvalFingerprintInput,
  approvalScopeCardLines,
  approvalScopeRecord,
} from '../src/approval-fingerprint.mjs';
import {
  BRIDGE_REVIEW_SCHEMA_ID,
  parseBridgeReviewVerdict,
  parseStructuredVerdict,
} from '../src/verdict.mjs';
import { classifyUniversalRequest } from '../src/universal-router.mjs';
import { isSafePattern } from '../src/expected-output.mjs';
import { hmacSha256Hex, verifyNotionSignature } from '../src/security.mjs';
import { executePruneExpired, RETENTION_POLICY } from '../src/do-quota-guard.mjs';
import {
  deleteClientPrivacyData as deletePrivacyMaint,
  exportClientPrivacyData as exportPrivacyMaint,
} from '../src/worker-quota-maintenance.mjs';
import {
  deleteClientPrivacyData as deletePrivacyStore,
  pruneExpiredReminders,
} from '../src/client-privacy-store.mjs';
import { MESH_PROTOCOL_VERSION, validateMeshEnvelope } from '../src/mesh-protocol.mjs';
import { evaluateTaskPolicy } from '../src/task-taxonomy.mjs';
import {
  createEnvelope,
  MESH_MAX_PAYLOAD_BYTES,
  relayEnvelope,
  verifyEnvelope,
} from '../src/agent-mesh.mjs';
import { withConsensusSweep } from '../src/consensus-sweep.mjs';
import { CONSENSUS_DEADLINE_MS } from '../src/dual-consensus.mjs';

function makeSqlAdapter(db) {
  return {
    exec(query, ...params) {
      const stmt = db.prepare(query);
      if (/^\s*(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(query)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows, rowsWritten: 0, changes: 0 };
      }
      const info = stmt.run(...params);
      return { toArray: () => [], rowsWritten: info.changes, changes: info.changes };
    },
  };
}

// CORE-01
test('CORE-01: approvalFingerprintInput and normList prevent newline and comma hash collisions', () => {
  const a = approvalScopeRecord({ jobKey: 'j1', action: 'run\nfoo', task: 'bar', targetAgent: 'codex' });
  const b = approvalScopeRecord({ jobKey: 'j1', action: 'run', task: 'foo\nbar', targetAgent: 'codex' });
  assert.notEqual(approvalFingerprintInput(a), approvalFingerprintInput(b));

  const c = approvalScopeRecord({ jobKey: 'j1', action: 'run', task: 't', writeScope: ['a,b', 'c'] });
  const d = approvalScopeRecord({ jobKey: 'j1', action: 'run', task: 't', writeScope: ['a', 'b,c'] });
  assert.notEqual(approvalFingerprintInput(c), approvalFingerprintInput(d));

  // Unordered list equivalence preserved
  const e1 = approvalScopeRecord({ jobKey: 'j1', action: 'run', task: 't', writeScope: ['b', 'a'] });
  const e2 = approvalScopeRecord({ jobKey: 'j1', action: 'run', task: 't', writeScope: 'a,b' });
  assert.equal(approvalFingerprintInput(e1), approvalFingerprintInput(e2));
  assert.match(approvalScopeCardLines(e1).join('\n'), /Write scope: \["a","b"\]/);
});

// CORE-02
test('CORE-02: example/template guard rejects nearby examples and accepts real verdicts after distant example word', () => {
  const validStructured = JSON.stringify({
    verdict_version: 1,
    status: 'succeeded',
    evidence: [{ kind: 'test', ref: 'node --test' }],
  });
  const nearExampleStructured = `Example verdict:\n${validStructured}`;
  assert.equal(parseStructuredVerdict(nearExampleStructured).kind, 'malformed');
  assert.deepEqual(parseStructuredVerdict(nearExampleStructured).issues, ['example_verdict_not_authoritative']);

  const farExampleStructured = `This is an example description.\n${'x'.repeat(240)}\n${validStructured}`;
  assert.equal(parseStructuredVerdict(farExampleStructured).kind, 'structured');

  const validReview = JSON.stringify({
    schema: BRIDGE_REVIEW_SCHEMA_ID,
    verdict: 'approve',
    evidence: [{ kind: 'test', ref: 'node --test' }],
  });
  const nearExampleReview = `Template review:\n${validReview}`;
  assert.equal(parseBridgeReviewVerdict(nearExampleReview).kind, 'malformed');
  assert.deepEqual(parseBridgeReviewVerdict(nearExampleReview).issues, ['example_verdict_not_authoritative']);

  const farExampleReview = `This template note is early.\n${'x'.repeat(240)}\n${validReview}`;
  assert.equal(parseBridgeReviewVerdict(farExampleReview).kind, 'structured');
});

// CORE-03
test('CORE-03: classifyUniversalRequest blocks SSRF bypass hosts via assertPublicUrl', () => {
  const blockedHosts = [
    'https://0.0.0.0/secret',
    'https://100.64.0.1/metadata',
    'https://localhost./admin',
    'https://127.0.0.1.nip.io/admin',
    'https://[::]/admin',
    'https://[::ffff:127.0.0.1]/admin',
    'https://[fc00::1]/admin',
    'https://[fe80::1]/admin',
    `https://${['user', 'pass'].join(':')}@example.com/path`,
  ];
  const classified = classifyUniversalRequest({
    links: [
      ...blockedHosts,
      'http://example.com/plain',
      'https://example.com:8443/altport',
      'https://example.com/public',
    ],
  });
  for (let i = 0; i < blockedHosts.length; i += 1) {
    assert.equal(classified.links[i].verdict, 'rejected_private_host', blockedHosts[i]);
  }
  assert.equal(classified.links[blockedHosts.length].verdict, 'rejected_not_https');
  assert.equal(classified.links[blockedHosts.length + 1].verdict, 'rejected_not_443');
  assert.equal(classified.links[blockedHosts.length + 2].verdict, 'readable_https_443');
  assert.ok(classified.required.includes('link'));
});

// CORE-04
test('CORE-04: isSafePattern rejects overlapping alternation with exact quantifiers starting with 1 or 0', () => {
  for (const unsafe of ['(a|aa){10}', '(a|aa){19}', '(a|aa){100}', '(a|aa){199}', '(a|aa){02}']) {
    assert.equal(isSafePattern(unsafe), false, unsafe);
  }
  assert.equal(isSafePattern('(foo|bar){10}'), true);
  assert.equal(isSafePattern('(a|aa){1}'), true);
});

// CORE-05
test('CORE-05: verifyNotionSignature rejects stale body timestamps, forged timestamps, missing timestamps, and replays', async () => {
  const secret = 'notion-test-secret';
  const now = 1_795_960_000;
  const staleBody = JSON.stringify({ id: 'evt-old', timestamp: now - 600 });
  const staleSig = `sha256=${await hmacSha256Hex(secret, staleBody)}`;

  // Omitted timestamp arg must not let stale body pass
  assert.equal(await verifyNotionSignature({ rawBody: staleBody, signature: staleSig, secret, nowSeconds: now }), false);
  // Forged fresh timestamp arg must not rescue stale body
  assert.equal(await verifyNotionSignature({ rawBody: staleBody, signature: staleSig, secret, timestamp: now, nowSeconds: now }), false);

  // Timestamp-less JSON object with omitted timestamp arg fails closed
  const noTsBody = JSON.stringify({ id: 'evt-no-ts' });
  const noTsSig = `sha256=${await hmacSha256Hex(secret, noTsBody)}`;
  assert.equal(await verifyNotionSignature({ rawBody: noTsBody, signature: noTsSig, secret, nowSeconds: now }), false);

  // requireTimestamp rejects missing timestamp
  const freshBody = JSON.stringify({ id: 'evt-fresh', timestamp: now });
  const freshSig = `sha256=${await hmacSha256Hex(secret, freshBody)}`;
  assert.equal(await verifyNotionSignature({ rawBody: freshBody, signature: freshSig, secret, nowSeconds: now, requireTimestamp: true }), false);

  // Valid fresh payload with replayCache passes once and rejects replay
  const replayCache = new Map();
  assert.equal(await verifyNotionSignature({ rawBody: freshBody, signature: freshSig, secret, timestamp: now, nowSeconds: now, replayCache }), true);
  assert.equal(await verifyNotionSignature({ rawBody: freshBody, signature: freshSig, secret, timestamp: now, nowSeconds: now, replayCache }), false);
});

// CORE-06
test('CORE-06: executePruneExpired uses default retentions for album and inbox dead-letters instead of NaN', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE notion_verification (token TEXT, expires_at INTEGER);
    CREATE TABLE inbound_events (id TEXT, received_at INTEGER);
    CREATE TABLE telegram_album_buffer (id TEXT, status TEXT, updated_at INTEGER);
    CREATE TABLE telegram_inbox (id TEXT, status TEXT, updated_at INTEGER);
    CREATE TABLE slack_inbox (id TEXT, received_at INTEGER);
    CREATE TABLE email_send_log (id TEXT, sent_at INTEGER);
    CREATE TABLE jobs (idempotency_key TEXT, status TEXT, updated_at INTEGER);
    CREATE TABLE hitl_approvals (id TEXT, expires_at INTEGER, consumed INTEGER, consumed_at INTEGER);
    CREATE TABLE audit_events (seq INTEGER PRIMARY KEY, entry_hash TEXT);
  `);
  const now = 2_000_000_000_000;
  const oldAlbum = now - RETENTION_POLICY.telegram_album_dead_letter_ms - 10_000;
  const freshAlbum = now - 10_000;
  const oldInbox = now - RETENTION_POLICY.telegram_inbox_dead_letter_ms - 10_000;
  const freshInbox = now - 10_000;
  db.prepare('INSERT INTO telegram_album_buffer VALUES (?, ?, ?)').run('a-old', 'dead_letter', oldAlbum);
  db.prepare('INSERT INTO telegram_album_buffer VALUES (?, ?, ?)').run('a-fresh', 'dead_letter', freshAlbum);
  db.prepare('INSERT INTO telegram_inbox VALUES (?, ?, ?)').run('i-old', 'dead_letter', oldInbox);
  db.prepare('INSERT INTO telegram_inbox VALUES (?, ?, ?)').run('i-fresh', 'dead_letter', freshInbox);

  const sql = makeSqlAdapter(db);
  executePruneExpired(sql, {
    now,
    syncEmailInflight: () => {},
    invalidateJobsStatusCounts: () => {},
    checkpointAuditPrune: () => {},
    pruneOAuthStorage: () => ({ oauthCodes: 0, oauthTokens: 0 }),
    pruneDurableChatContext: () => 0,
  });

  assert.deepEqual(db.prepare('SELECT id FROM telegram_album_buffer').all().map(r => r.id), ['a-fresh']);
  assert.deepEqual(db.prepare('SELECT id FROM telegram_inbox').all().map(r => r.id), ['i-fresh']);
  db.close();
});

// CORE-07
test('CORE-07: deleteClientPrivacyData and exportClientPrivacyData fail closed on no such column schema drift', () => {
  const db = new DatabaseSync(':memory:');
  // telegram_users intentionally lacks chat_id to trigger 'no such column: chat_id'
  db.exec(`
    CREATE TABLE client_profiles (user_id TEXT, chat_id TEXT, onboarding_stage TEXT, digest_enabled INTEGER, updated_at INTEGER, memory_opt_in INTEGER DEFAULT 0, retention_days INTEGER DEFAULT 30, PRIMARY KEY (user_id, chat_id));
    CREATE TABLE telegram_users (user_id TEXT);
    CREATE TABLE telegram_reminders (id TEXT, user_id TEXT, chat_id TEXT, text TEXT, due_at INTEGER, created_at INTEGER, is_guest INTEGER, status TEXT, fired_at INTEGER);
  `);
  db.prepare('INSERT INTO telegram_users VALUES (?)').run('u1');
  const sql = makeSqlAdapter(db);

  const delMaint = deletePrivacyMaint(sql, 'u1', 'c1');
  assert.equal(delMaint.ok, false);
  assert.ok(delMaint.failed_tables.includes('telegram_users'));

  const expMaint = exportPrivacyMaint(sql, 'u1', 'c1');
  assert.equal(expMaint.ok, false);
  assert.ok(expMaint.failed_tables.includes('telegram_users'));

  const delStore = deletePrivacyStore(sql, 'u1', 'c1');
  assert.equal(delStore.ok, false);
  assert.ok(delStore.failed_tables.includes('telegram_users'));
  db.close();
});

// CORE-08
test('CORE-08: validateMeshEnvelope rejects sk-proj, sk-ant, AIza, AKIA, xoxb, and JWTs', () => {
  const base = {
    mesh_version: MESH_PROTOCOL_VERSION,
    id: 'msg-1',
    correlation_id: 'corr-1',
    author: 'codex',
    type: 'INFO',
    lamport: 1,
    hops: 0,
    created_at: new Date().toISOString(),
  };
  const leakedBodies = [
    `key is ${['sk', 'proj', '123456' + '7890ab' + 'cdefgh' + 'ijklmnop'].join('-')}`,
    `anthropic ${['sk', 'ant', 'api03', '123456' + '7890ab' + 'cdefghij'].join('-')}`,
    `google ${['AI', 'za', 'SyA123' + '456789' + '0abcde' + 'fghijklmno'].join('')}`,
    `aws ${['AK', 'IA', 'IOSFOD' + 'NN7EXA' + 'MPLE'].join('')}`,
    `slack ${['xoxb', '123456' + '789012', '123456' + '789012', 'abcdef' + 'ghijkl' + 'mnop'].join('-')}`,
    `jwt ${['eyJhbG' + 'ciOiJI' + 'UzI1NiJ9', 'eyJzdW' + 'IiOiIx' + 'MjM0NTYifQ', 'SflKxw' + 'RJSMeK' + 'KF2QT4' + 'fwpMeJ' + 'f36POk' + '6yJV_a' + 'dQssw5c'].join('.')}`,
  ];
  for (const body of leakedBodies) {
    const res = validateMeshEnvelope({ ...base, body });
    assert.equal(res.ok, false, body);
    assert.ok(res.issues.includes('body_credential_shaped'), body);
  }
  assert.equal(validateMeshEnvelope({ ...base, body: 'Only env var name BRIDGE_MESH_RELAY_TOKEN mentioned' }).ok, true);
});

// CORE-09
test('CORE-09: evaluateTaskPolicy fails closed when isOwner is omitted or freefallObserveEnabled is off', () => {
  const missingOwner = evaluateTaskPolicy('system_control', { humanApproved: true });
  assert.equal(missingOwner.allowed, false);
  assert.equal(missingOwner.reason, 'owner_privilege_required');

  const optedInBypass = evaluateTaskPolicy('local_gui_observe', {
    laptopOnline: true,
    freefallObserveEnabled: false,
    optedIn: true,
  });
  assert.equal(optedInBypass.allowed, false);
  assert.equal(optedInBypass.reason, 'opt_in_gate_off:BRIDGE_ALLOW_FREEFALL_OBSERVE');
});

// CORE-10
test('CORE-10: verifyEnvelope enforces expires_at > issued_at and payload cap; relayEnvelope rejects expired', async () => {
  const secret = 'mesh-agent-secret';
  const nowMs = 1_700_000_000_000;
  const valid = await createEnvelope({ from: 'muse', to: 'dot', kind: 'task', payload: { ok: true }, nowMs, lifetimeMs: 60_000, secret, allowSharedSecret: true });
  assert.equal((await verifyEnvelope(valid, { secret, allowSharedSecret: true, nowMs: nowMs + 1000 })).ok, true);

  // expires_at_ms <= issued_at_ms
  const badOrder = await createEnvelope({ from: 'muse', to: 'dot', kind: 'task', payload: { ok: true }, nowMs, lifetimeMs: 0, secret, allowSharedSecret: true });
  assert.equal((await verifyEnvelope(badOrder, { secret, allowSharedSecret: true, nowMs })).reason, 'bad_expiry');

  // Oversized payload (> 64 KiB) crafted manually bypassing createEnvelope
  const bigPayload = { data: 'a'.repeat(MESH_MAX_PAYLOAD_BYTES + 100) };
  assert.equal((await verifyEnvelope({ ...valid, payload: bigPayload }, { secret, allowSharedSecret: true, nowMs })).reason, 'payload_too_large');

  // relayEnvelope rejects already-expired envelope instead of clamping lifetimeMs to 0
  const expiredRelay = await relayEnvelope(valid, { relay: 'instinct', secret, allowSharedSecret: true, nowMs: nowMs + 60_000 });
  assert.equal(expiredRelay.ok, false);
  assert.equal(expiredRelay.reason, 'expired');
});

// CORE-11
test('CORE-11: deliverSweptConsensusFinals propagates failure status for non-agreed finals and ignores ambiguous in delivered count', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE consensus_sessions (
      session_id TEXT PRIMARY KEY,
      status TEXT,
      reply_target TEXT,
      participants_json TEXT,
      votes_json TEXT,
      final_text TEXT,
      final_outcome TEXT,
      final_delivered_at INTEGER,
      updated_at INTEGER
    );
  `);
  const now = 1_700_000_000_000;
  const staleAt = now - CONSENSUS_DEADLINE_MS - 5000;
  db.prepare(`INSERT INTO consensus_sessions VALUES (?, 'round1', 'email:fail@example.com', ?, ?, NULL, NULL, NULL, ?)`).run(
    's-failed',
    JSON.stringify(['muse', 'instinct']),
    JSON.stringify({}),
    staleAt,
  );
  db.prepare(`INSERT INTO consensus_sessions VALUES (?, 'round1', 'email:disagreed@example.com', ?, ?, NULL, NULL, NULL, ?)`).run(
    's-disagreed',
    JSON.stringify(['muse', 'instinct']),
    JSON.stringify({
      muse: { ok: true, structured: true, answer: 'The price is 100 dollars exactly.', confidence: 0.9, round: 1 },
      instinct: { ok: true, structured: true, answer: 'The price is 250 dollars exactly.', confidence: 0.9, round: 1 },
    }),
    staleAt,
  );
  db.prepare(`INSERT INTO consensus_sessions VALUES (?, 'round1', 'email:agreed@example.com', ?, ?, NULL, NULL, NULL, ?)`).run(
    's-agreed',
    JSON.stringify(['muse', 'instinct']),
    JSON.stringify({
      muse: { ok: true, structured: true, answer: 'Option A', confidence: 0.9, round: 1 },
      instinct: { ok: true, structured: true, answer: 'Option A', confidence: 0.9, round: 1 },
    }),
    staleAt,
  );
  db.prepare(`INSERT INTO consensus_sessions VALUES (?, 'round1', 'slack:C123', ?, ?, NULL, NULL, NULL, ?)`).run(
    's-ambig',
    JSON.stringify(['muse', 'instinct']),
    JSON.stringify({
      muse: { ok: true, structured: true, answer: 'Option A', confidence: 0.9, round: 1 },
      instinct: { ok: true, structured: true, answer: 'Option A', confidence: 0.9, round: 1 },
    }),
    staleAt,
  );

  class Base {
    constructor() {
      this.ctx = { storage: { sql: makeSqlAdapter(db) } };
      this.env = {
        SLACK_BOT_TOKEN: 'slack-test-token',
        INSTINCT_EMAIL_WEBHOOK: 'https://email.example.test/hook',
        CF_HMAC_SECRET: 'hmac-test-secret',
      };
      this.sensitiveValues = [];
    }
    tx(fn) { return fn(); }
    recordHopTelemetry() {}
    enqueueDeliveryIntent(sessionId, replyTarget, text, ts) {
      return { id: sessionId, status: 'pending', channel: replyTarget.startsWith('slack:') ? 'slack' : 'email', attempts: 0, reply_target: replyTarget, text, updated_at: ts };
    }
    claimDeliveryIntent() { return true; }
    markDeliveryIntent() {}
  }
  const Harness = withConsensusSweep(Base);
  const inst = new Harness();

  const emailBodies = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).includes('slack.com')) {
      throw new Error('network_ambiguous');
    }
    emailBodies.push(body);
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ ok: true }),
    };
  };
  try {
    const res = await inst.deliverSweptConsensusFinals(now);
    assert.equal(res.finals, 4);
    // 3 email deliveries confirmed, 1 telegram ambiguous -> delivered === 3 (not 4)
    assert.equal(res.delivered, 3);
    const byId = Object.fromEntries(emailBodies.map(b => [b.idempotency_key, b]));
    assert.equal(byId['s-failed'].status, 'failed');
    assert.equal(byId['s-disagreed'].status, 'failed');
    assert.equal(byId['s-agreed'].status, 'succeeded');
    // All 4 marked final_delivered_at so ambiguous is not resent
    const open = db.prepare('SELECT session_id FROM consensus_sessions WHERE final_delivered_at IS NULL').all();
    assert.equal(open.length, 0);
  } finally {
    globalThis.fetch = origFetch;
    db.close();
  }
});

// FND-14
test('FND-14: pruneExpiredReminders respects retentionDays when retentionMs is omitted or null across 1d/10d/29d/30d/31d/60d', () => {
  const day = 86_400_000;
  const now = 1_795_960_000_000;

  function runScenario(opts) {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE telegram_reminders (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        chat_id TEXT,
        text TEXT,
        due_at INTEGER,
        created_at INTEGER,
        is_guest INTEGER DEFAULT 0,
        status TEXT,
        fired_at INTEGER
      );
    `);
    for (const age of [1, 10, 29, 30, 31, 60]) {
      const ts = now - age * day;
      db.prepare('INSERT INTO telegram_reminders VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)').run(
        `age${age}`, 'u1', 'c1', `r-${age}`, ts, ts - 1000, 'fired', ts,
      );
    }
    db.prepare('INSERT INTO telegram_reminders VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL)').run(
      'active', 'u1', 'c1', 'pending', now + 1000, now, 'pending',
    );
    const sql = makeSqlAdapter(db);
    pruneExpiredReminders(sql, { now, ...opts });
    const kept = db.prepare('SELECT id FROM telegram_reminders ORDER BY id').all().map(r => r.id);
    db.close();
    return kept;
  }

  // Omitted retentionMs -> defaults to 30 days (keeps 1d, 10d, 29d, 30d boundary, active; prunes 31d, 60d)
  assert.deepEqual(runScenario({}), ['active', 'age1', 'age10', 'age29', 'age30']);
  // Explicit retentionDays: 30 with omitted retentionMs
  assert.deepEqual(runScenario({ retentionDays: 30 }), ['active', 'age1', 'age10', 'age29', 'age30']);
  // Explicit retentionMs: null with retentionDays: 30
  assert.deepEqual(runScenario({ retentionMs: null, retentionDays: 30 }), ['active', 'age1', 'age10', 'age29', 'age30']);
  // Explicit retentionDays: 10
  assert.deepEqual(runScenario({ retentionDays: 10 }), ['active', 'age1', 'age10']);
  // Explicit retentionMs: 0 -> honors explicit zero (prunes all terminal reminders, keeps active)
  assert.deepEqual(runScenario({ retentionMs: 0 }), ['active']);
  // Explicit retentionMs: 30 * day
  assert.deepEqual(runScenario({ retentionMs: 30 * day }), ['active', 'age1', 'age10', 'age29', 'age30']);
});
