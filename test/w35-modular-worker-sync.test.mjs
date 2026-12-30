import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import * as liveSync from '../scripts/agent-live-sync.mjs';

test('W35: BridgeState inherits domain methods from withMeshAndProfiles mixin without cycle', async () => {
  const mixinSrc = readFileSync(new URL('../src/worker-mesh-and-profiles.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(mixinSrc, /from ['"]\.\/worker\.mjs['"]/);
  const methods = [
    'recordTelegramUserActivity',
    'getRecentConversationTurns',
    'getCloudExecutionContext',
    'getTelegramUserAnalytics',
    'getTelegramUserProfile',
    'getPersonalAnalyticsReport',
    'ingestMeshEnvelope',
    'meshEnvelopesFor',
    'meshDigestState',
    'meshAntiEntropy',
    'claimMeshDuty',
    'meshConsensusDecision',
    'getLiveChat',
    'recordProviderHealth',
    'createReminder',
    'listReminders',
    'upsertClientProfile',
    'listClientPlans',
    'updateClientPlanStatus',
    'getAnalyticsReport',
  ];
  for (const name of methods) {
    assert.ok(new RegExp(`\\b${name}\\s*\\(`).test(mixinSrc), `Missing method in mixin: ${name}`);
  }
  const workerSrc = readFileSync(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.match(workerSrc, /extends\s+(?:withJobsAndConsensus\()?withMeshAndProfiles\(withConsensusSweep\(/);
  const workerLines = workerSrc.replace(/\r\n/g, '\n').split('\n').length;
  assert.ok(workerLines <= 2950, `src/worker.mjs should be <=2950L, got ${workerLines}`);
  const { withMeshAndProfiles } = await import('../src/worker-mesh-and-profiles.mjs');
  class FakeBase {}
  const Composed = withMeshAndProfiles(FakeBase);
  for (const name of methods) {
    assert.equal(typeof Composed.prototype[name], 'function', `Missing Composed.prototype.${name}`);
  }
});

test('W35: agent-live-sync.mjs preserves all re-exports and shrinks <= 2300L', () => {
  const required = [
    'truncateUnicodeSafe',
    'redactSecrets',
    'parseRetryAfterMs',
    'verifyChatSyncAck',
    'clearEdgeChatSyncCache',
    'resolveLiveSyncOutboxPath',
    'resolveEdgeChatSyncConfig',
    'replayLiveSyncOutbox',
    'readPreToolChatDelta',
    'postLiveChatMessage',
    'readLiveChatMessages',
    'atomicWriteAndRename',
    'withFileMutex',
  ];
  for (const name of required) {
    assert.equal(typeof liveSync[name], 'function', `Missing agent-live-sync export: ${name}`);
  }
  const syncLines = readFileSync(new URL('../scripts/agent-live-sync.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n').split('\n').length;
  assert.ok(syncLines <= 2300, `scripts/agent-live-sync.mjs should be <=2300L, got ${syncLines}`);
});
