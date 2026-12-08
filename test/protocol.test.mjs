import assert from 'node:assert/strict';
import test from 'node:test';
import { assertTransition, assertWithinGrant, parseEnvelope } from '../src/protocol.mjs';
import { futureAdapters } from '../src/providers.mjs';

const task = {
  version: 1, messageId: 'm-1', taskId: 't-1', parentTaskId: null, correlationId: 'root-1',
  sender: 'instinct', recipient: 'codex', timestamp: '2026-11-28T10:00:00.000Z',
  type: 'handoff', objective: 'Review fixture', context: '', authorizedActions: ['read-fixture'],
  deliverables: ['summary'], priority: 'normal', status: 'PENDING', result: null, error: null,
  retryCount: 0, conversationRound: 1, approvalRequirements: [],
};

test('validates envelopes and rejects scope and loop violations', () => {
  assert.deepEqual(parseEnvelope(JSON.stringify(task)), task);
  for (const patch of [{ conversationRound: 4 }, { retryCount: 3 }, { parentTaskId: 't-1' },
    { timestamp: '2026' }, { messageId: 3 }, { status: 'constructor' }]) {
    assert.throws(() => parseEnvelope(JSON.stringify({ ...task, ...patch })));
  }
});

test('recognizes Muse as an external MCP orchestrator identity', () => {
  assert.deepEqual(parseEnvelope(JSON.stringify({ ...task, sender: 'muse', recipient: 'codex' })), { ...task, sender: 'muse', recipient: 'codex' });
});

test('requires an authenticated grant in addition to the sender label', () => {
  assert.throws(() => assertWithinGrant(task, null));
  const grant = {
    agent: 'instinct', taskId: 't-1', correlationId: 'root-1', messageTypes: ['handoff'],
    recipients: ['codex'], actions: ['read-fixture'],
  };
  assert.doesNotThrow(() => assertWithinGrant(task, grant));
  assert.throws(() => assertWithinGrant({ ...task, authorizedActions: ['deploy'] }, grant));
  assert.throws(() => assertWithinGrant({ ...task, recipient: 'gemini' }, grant));
  for (const malformed of [undefined, {}, { ...grant, actions: null }, { ...grant, recipients: 'codex' }]) {
    assert.throws(() => assertWithinGrant(task, malformed), /authenticated grant/);
  }
});

test('rejects byte oversized and malformed envelope inputs without coercion', () => {
  assert.throws(() => parseEnvelope('x'.repeat(32769)), /size limit/);
  assert.throws(() => parseEnvelope(Buffer.from(JSON.stringify(task))), /size limit/);
  assert.throws(() => parseEnvelope('{'), SyntaxError);
});

test('requires a review before completion and blocks changes after cancellation', () => {
  assert.doesNotThrow(() => assertTransition('REVIEW', 'COMPLETED'));
  assert.throws(() => assertTransition('PENDING', 'COMPLETED'));
  assert.throws(() => assertTransition('CANCELLED', 'IN_PROGRESS'));
});

test('future providers fail closed without making outbound calls', async () => {
  assert.deepEqual(Object.keys(futureAdapters).sort(), ['antigravity', 'gemini']);
  assert.throws(() => { futureAdapters.codex = {}; }, TypeError);
  for (const adapter of Object.values(futureAdapters)) {
    assert.equal((await adapter.status()).available, false);
    await assert.rejects(adapter.start());
  }
});
