// Expand-2051 D+A+C proof tests.
// D: classifier verdict must be shape-invariant — same verdict in any
// syntax/wrapper/encoding. A: monolith extraction re-export identity.
// C: daemon/router share one runtime-failure authority (object identity).
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectFalseSuccessOutput, RUNTIME_FAILURE_RE, validateProviderOutput } from '../src/output-classifier.mjs';
import { RUNTIME_FAILURE_RE as DAEMON_RE, validateDaemonOutput } from '../scripts/local-daemon.mjs';
import { RUNTIME_FAILURE_RE as ROUTER_RE, assertValidOutput } from '../scripts/bridge-router.mjs';
import { verifyPreCommitJobOutcome } from '../src/worker-gates.mjs';
import { sniffTelegramMediaMime, normalizeGeminiMimeType } from '../src/telegram-media-prompt.mjs';
import { telegramWelcome, TELEGRAM_CHANNEL_INSTRUCTION } from '../src/telegram-identity.mjs';

const INVALID_SHAPES = [
  '{"success":{"value":false}}', '{"status":{"value":"failed"}}',
  'success:=false', 'success -> false', 'success is false',
  '(success: false)', '[success: false]', '<success: false>',
  '"success: false"', "'success: false'",
  'success: ~', 'success: n', 'success: undefined', 'success: NaN',
  'success: nope', 'success: not true', 'success: ✗', 'status: ❌',
  'error: boom', 'Error: connection refused', 'ERROR: boom happened',
  'exception: boom', 'CRITICAL FAILURE: refused', 'CRITICAL-FAILURE: refused',
  '| success | false |', '|success|false|', 'success,false',
  'success;false', 'success|false', 'success/false', 'success\\false',
  'success\tfalse', '?success=false', 'success: (false)',
  'success: {value: false}', 'status: (failed)', 'Result - failed',
  'status code: 500', 'http status: 500', 'response code: 503',
  '%7B%22success%22%3Afalse%7D',
  Buffer.from('{"success":false}').toString('base64'),
  '{"data":"success: false"}', '{"data":"status: failed"}',
];
const VALID_SHAPES = [
  '{"success":true}', '{"success":{"value":true}}', 'success: true',
  '{"error":""}', '{"error":null}', 'error: none', 'error: null',
  'error: handling is documented here', 'The error: handling improved.',
  '{"status":"ok"}', 'status: pending', 'status: degraded',
  'success: false positives dropped to zero',
  'We discussed success: false as a shape in docs.',
  '{"data":"success: true"}', 'exit code: 0', 'status code: 200',
  'Reference example:\n```text\nERROR_CODE: EXAMPLE_ONLY\n```',
];

test('D: same verdict in every shape (invalid)', () => {
  for (const shape of INVALID_SHAPES) {
    assert.equal(detectFalseSuccessOutput(shape).invalid, true, shape);
    // daemon + router surfaces agree (C parity on the same shapes)
    assert.equal(validateDaemonOutput(shape).invalid, true, `daemon: ${shape}`);
    assert.throws(() => assertValidOutput('p', shape), /false-success|runtime error/, `router: ${shape}`);
  }
});

test('D: valid controls stay valid in every surface', () => {
  for (const shape of VALID_SHAPES) {
    assert.equal(detectFalseSuccessOutput(shape).invalid, false, shape);
    assert.equal(validateDaemonOutput(shape).invalid, false, `daemon: ${shape}`);
  }
});

test('C: one shared runtime-failure authority (identity, not copies)', () => {
  assert.equal(DAEMON_RE, RUNTIME_FAILURE_RE);
  assert.equal(ROUTER_RE, RUNTIME_FAILURE_RE);
  assert.equal(validateDaemonOutput, validateProviderOutput);
});

test('A: extracted modules carry the moved behaviour', () => {
  assert.equal(verifyPreCommitJobOutcome('{"success":false}').invalid, true);
  assert.equal(verifyPreCommitJobOutcome('all done, tests passed').invalid, false);
  assert.equal(normalizeGeminiMimeType('image/jpg'), 'image/jpeg');
  assert.equal(sniffTelegramMediaMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png');
  assert.match(telegramWelcome({ language_code: 'ar' }, 'Khaled'), /Khaled/);
  assert.match(TELEGRAM_CHANNEL_INSTRUCTION, /Telegram channel context/);
});
