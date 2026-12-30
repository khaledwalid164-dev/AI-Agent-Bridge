import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { parseTelegramMedia } from '../src/telegram-media.mjs';
import { auditEntryHash, verifyAuditChain, AUDIT_CHAIN_GENESIS } from '../src/resilience.mjs';

test('P5Hn cleanNum strict + signed coordinates/shifts preserved', () => {
  const venue = parseTelegramMedia({ venue: { title: 'x', location: { latitude: -30.05, longitude: -31.25 } } });
  assert.equal(venue.attachment.latitude, -30.05);
  assert.equal(venue.attachment.longitude, -31.25);
  const sticker = parseTelegramMedia({ sticker: { file_id: 's', mask_position: { point: 'forehead', x_shift: -0.5, y_shift: -1.25, scale: 2 } } });
  assert.equal(sticker.mask_position.x_shift, -0.5);
  assert.equal(sticker.mask_position.y_shift, -1.25);
  for (const bad of [true, [], '0x10', '123', {}, null]) {
    const doc = parseTelegramMedia({ document: { file_id: 'd', file_size: bad, width: bad } });
    assert.equal(doc.file_size, null, `file_size ${JSON.stringify(bad)}`);
  }
  const ok = parseTelegramMedia({ document: { file_id: 'd', file_size: 123 } });
  assert.equal(ok.file_size, 123);
});

test('P5Hn audit prune checkpoint binds retained window to pruned prefix', () => {
  const mk = (seq, prev) => {
    const row = { seq, event_type: 'e', source: 's', detail: '{}', recorded_at: seq, prev_hash: prev };
    row.entry_hash = auditEntryHash({ prevHash: prev, eventType: 'e', source: 's', detail: '{}', recordedAt: seq });
    return row;
  };
  const r1 = mk(1, AUDIT_CHAIN_GENESIS);
  const r2 = mk(2, r1.entry_hash);
  const r3 = mk(3, r2.entry_hash);
  const checkpoint = { last_pruned_seq: 2, last_pruned_entry_hash: r2.entry_hash };
  assert.equal(verifyAuditChain([r3], { checkpoint }).ok, true);
  // Re-anchored window (rewritten prefix) must fail against checkpoint.
  const forged = mk(3, 'f'.repeat(64));
  const bad = verifyAuditChain([forged], { checkpoint });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'checkpoint_anchor_mismatch');
  assert.equal(verifyAuditChain([r2, r3], { checkpoint }).ok, true); // pending checkpoint, row still retained
});

test('P5Hn source guards: dual media, ingress ladder, daemon lease, linear fallback, recommendations bound', () => {
  const ingress = readFileSync(new URL('../src/ingress.mjs', import.meta.url), 'utf8')
    + '\n' + readFileSync(new URL('../src/ingress-telegram-media.mjs', import.meta.url), 'utf8');
  assert.match(ingress, /mediaPayload: dualMediaPayload/);
  assert.match(ingress, /dualUnderstood\.thumbnail_description/);
  // root0919 Track C: ingress ladder unified into reply-delivery
  // shared sender (429 budget + specific-400 fallback); ingress
  // must delegate, not carry its own sendMessage ladder.
  assert.match(ingress, /sendTelegramText\(env, \{/);
  assert.doesNotMatch(ingress, /sendMessage/);
  const delivery = readFileSync(new URL('../src/reply-delivery.mjs', import.meta.url), 'utf8');
  assert.match(delivery, /telegramRes\.status === 429/);
  assert.match(delivery, /TELEGRAM_MAX_TRANSIENT_RETRIES/);
  assert.doesNotMatch(ingress, /Fallback 3: message_thread_id failure/);
  const daemon = readFileSync(new URL('../local/daemon.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(daemon, /\$\{lease \?\? 'none'\}\.pending/);
  assert.doesNotMatch(daemon, /succeeded_backup_failed[^\n]*credentials/);
  const broadcast = readFileSync(new URL('../scripts/broadcast-milestone.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(broadcast, /\|\| projects\[0\]/);
  const worker = readFileSync(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /proactive_opt_in=1[\s\S]{0,200}LIMIT 100/);
  assert.match(worker, /checkpointAuditPrune/);
  assert.match(worker, /verifyAuditChain\(rows, \{ checkpoint: latest \}\)/);
});
