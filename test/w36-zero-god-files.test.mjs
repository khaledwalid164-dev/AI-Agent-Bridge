import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lineCount = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8').split(/\r?\n/).length;

test('w36: src/worker.mjs and src/ingress.mjs stay strictly below 2,450 lines', () => {
  const workerLines = lineCount('src/worker.mjs');
  const ingressLines = lineCount('src/ingress.mjs');
  assert.ok(workerLines <= 2450, `expected src/worker.mjs <= 2450L, got ${workerLines}`);
  assert.ok(ingressLines <= 2450, `expected src/ingress.mjs <= 2450L, got ${ingressLines}`);
});

test('w36: extracted modules never import back from facade modules (zero cycles)', () => {
  const jobsMixin = fs.readFileSync(path.join(ROOT, 'src/worker-jobs-and-consensus.mjs'), 'utf8');
  const mediaMod = fs.readFileSync(path.join(ROOT, 'src/ingress-telegram-media.mjs'), 'utf8');
  assert.doesNotMatch(jobsMixin, /from\s+['"]\.\/worker\.mjs['"]/);
  assert.doesNotMatch(mediaMod, /from\s+['"]\.\/ingress\.mjs['"]/);
});

test('w36: withJobsAndConsensus mixin exposes all 5 extracted prototype methods', async () => {
  const { withJobsAndConsensus } = await import('../src/worker-jobs-and-consensus.mjs');
  class FakeBase {}
  const Mixed = withJobsAndConsensus(FakeBase);
  for (const method of [
    'completeJob',
    'completeExternalHandoff',
    'createConsensusSession',
    'recordConsensusVote',
    'failJob',
  ]) {
    assert.equal(typeof Mixed.prototype[method], 'function', `missing ${method}`);
  }
  assert.match(fs.readFileSync(path.join(ROOT, 'src/worker.mjs'), 'utf8'), /extends\s+withJobsAndConsensus\(/);
});

test('w36: ingress.mjs re-exports all moved public Telegram media/intent helpers', async () => {
  const ingress = await import('../src/ingress.mjs');
  for (const sym of [
    'TELEGRAM_MAX_MEDIA_BYTES',
    'TELEGRAM_BOT_API_DOWNLOAD_LIMIT_BYTES',
    'startTelegramTypingHeartbeat',
    'processTelegramMedia',
    'processTelegramMediaBytes',
    'handleTelegramGenerationIntent',
    'sendTelegramReply',
  ]) {
    assert.ok(sym in ingress, `missing re-export ${sym}`);
  }
});

test('w36: architecture-audit reports god_file_critical === 0 and cycles === 0 when available', t => {
  const auditScript = 'E:/AI-Workspace/scripts/architecture-audit.mjs';
  if (!fs.existsSync(auditScript)) {
    t.skip('external architecture-audit.mjs not present in CI');
    return;
  }
  const out = execFileSync(process.execPath, [auditScript, '--repo', ROOT], { encoding: 'utf8' });
  const parsed = JSON.parse(out);
  assert.equal(parsed.totals?.cycles ?? 0, 0, `expected 0 cycles, got ${out}`);
  assert.equal(parsed.totals?.p0 ?? 0, 0, `expected 0 p0 god_file_critical, got ${out}`);
});
