#!/usr/bin/env node
// Compatibility shim (root0919 Track C): the canonical daemon is
// local/daemon.mjs (Windows Scheduled Task + Oracle systemd both run
// it). This file used to carry a second, divergent daemon
// implementation (own claim/heartbeat/completion/output logic);
// it now only adapts the legacy processOne/validateDaemonOutput
// surface onto processClaimedJob so the two paths cannot drift.
// Running this file directly delegates to the canonical main
// (including its single-instance lock).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bridgeRequest, fullJitterBackoff, processClaimedJob, runDaemonMain } from '../local/daemon.mjs';
import { detectFalseSuccessOutput, HELPER_FAILURE_RE, PROSE_RUNTIME_FAILURE_RE } from '../src/output-classifier.mjs';
import { sanitizeProviderError } from '../local/lib/resilience.mjs';
import { resolveDaemonCredentials } from './lib/vault-secret.mjs';

export { fullJitterBackoff };

// Expand-next parity: composed from the classifier's two regexes
// (single source) instead of a third hand-copied shape list that
// drifted from both. Flags: prose anchors need m; helper is i.
export const RUNTIME_FAILURE_RE = new RegExp(
  `${HELPER_FAILURE_RE.source}|${PROSE_RUNTIME_FAILURE_RE.source}`
  // Legacy RUNTIME-only markers preserved; ERROR_CODE deliberately
  // excluded — the classifier owns it with fenced-example logic
  // (N118) that a flat pre-check regex would preempt.
  + '|(?:^|\\n)\\s*CRITICAL(?:[_ -]+)FAILURE\\s*[:=]\\s*\\S'
  + '|authentication required|please sign in', 'im');

// N132 parity: same shared classifier as cloud/worker/router.
export function validateDaemonOutput(output) {
  const cleaned = String(output ?? '').replace(/^(?:\[Cloud fallback:[^\]]+\]\s*)+/i, '').trim();
  if (!cleaned) return { invalid: true, reason: 'empty_output' };
  if (RUNTIME_FAILURE_RE.test(cleaned)) return { invalid: true, reason: 'runtime_error_in_output' };
  return detectFalseSuccessOutput(cleaned);
}

const BLOCKED_RE = /No diff was produced|did not approve|refusing implicit approval|runtime provisioning service/i;

// Legacy routeTask(task, context) -> canonical route(task, options)
// result shape. Validation failures become failed/blocked results
// (provider preserved), never thrown past the canonical handler.
function adaptRouteTask(routeTask, secret) {
  return async (task, options = {}) => {
    const routed = await routeTask(task, {
      source: options.source ?? null,
      replyTarget: options.replyTarget ?? null,
      correlationId: options.correlationId ?? null,
    });
    const diagnostic = value => sanitizeProviderError(value ?? 'unknown', [secret], 2048).trim();
    if (!routed || typeof routed !== 'object') {
      const output = String(routed ?? '');
      if (!output.trim()) return { status: 'failed', provider: null, error: 'Router returned empty output' };
      const verdict = validateDaemonOutput(output);
      if (verdict.invalid) {
        return { status: 'failed', provider: null, error: `Router returned provider runtime error: provider envelope declined (${verdict.reason}): ${diagnostic(output)}` };
      }
      return { status: 'succeeded', provider: null, output };
    }
    const provider = typeof routed.provider === 'string' ? routed.provider : null;
    const output = String(routed.output ?? '');
    const exitCode = routed.exit_code ?? routed.exitCode;
    if (exitCode !== undefined && exitCode !== null && Number(exitCode) !== 0) {
      return {
        status: 'failed', provider,
        error: diagnostic(routed.error || `Provider exited with status ${exitCode}: ${output}`),
        error_details: { provider, stage: 'local-exec', exit_code: Number(exitCode), stderr_tail: diagnostic(routed.stderr ?? output).slice(0, 800) },
      };
    }
    if (routed.ok === false || routed.approved === false || routed.success === false
      || ['blocked', 'failed', 'fail', 'denied', 'rejected', 'error'].includes(String(routed.status ?? '').toLowerCase())) {
      const error = String(routed.error ?? routed.feedback ?? 'Provider did not approve the task');
      return { status: BLOCKED_RE.test(error) ? 'blocked' : 'failed', provider, error: diagnostic(error), reason: diagnostic(error) };
    }
    if (!output.trim()) return { status: 'failed', provider, error: 'Router returned empty output' };
    const verdict = validateDaemonOutput(output);
    if (verdict.invalid) {
      return { status: 'failed', provider, error: `Router returned provider runtime error: provider envelope declined (${verdict.reason}): ${diagnostic(output)}` };
    }
    return { status: 'succeeded', provider, output, ...(routed.model ? { model: routed.model } : {}) };
  };
}

// Legacy contract: claim one job; true = processed (any terminal
// ack), false = no job / lease lost, {status:'completion_unconfirmed'}
// = uncertain completion (pending retained), throw = authoritative
// completion rejection or output-promotion failure.
export async function processOne(secret, options = {}) {
  const request = options.request ?? bridgeRequest;
  const writeLog = options.log ?? (async () => {});
  const targetAgent = options.targetAgent ?? process.env.BRIDGE_AGENT_NAME ?? null;
  const claimed = await request('/jobs/claim-next', secret, targetAgent ? { target_agent: targetAgent } : {});
  if (!claimed?.job) return false;
  const job = claimed.job;
  const result = await processClaimedJob({
    secret,
    job,
    request,
    ...(options.routeTask ? { route: adaptRouteTask(options.routeTask, secret) } : {}),
    ...(options.outputDir ? { outputDir: options.outputDir } : {}),
    heartbeatMs: Math.max(1, Number(options.heartbeatMs ?? 60_000)),
    io: {
      ...(options.mkdir ? { mkdir: options.mkdir } : {}),
      ...(options.writeFile ? { writeFile: options.writeFile } : {}),
      // Legacy injected writeFile wrote the final file directly
      // (no pending promotion); keep that seam semantics.
      rename: options.rename ?? (options.writeFile ? async () => {} : undefined),
      ...(options.rm ? { rm: options.rm } : {}),
    },
    timers: {
      ...(options.setInterval ? { setInterval: options.setInterval } : {}),
      ...(options.clearInterval ? { clearInterval: options.clearInterval } : {}),
    },
  });
  const safeKey = String(job.idempotency_key ?? '').replace(/[\r\n]+/g, ' ');
  if (!result || result.status === 'stale_lease') return false;
  if (result.status === 'completion_unconfirmed') {
    await writeLog(`job=${safeKey} result=completion_unconfirmed diagnostic=${String(result.error ?? '').replace(/[\r\n]+/g, ' ')}`);
    return { idempotency_key: job.idempotency_key, status: 'completion_unconfirmed', error: result.error };
  }
  if (result.status === 'completion_rejected') {
    const error = new Error(`Bridge rejected job completion (${result.error ?? 'unacknowledged'})`);
    error.status = 'completion_rejected';
    throw error;
  }
  if (result.status === 'succeeded_backup_failed') {
    throw new Error(`Bridge accepted completion but output promotion failed: ${result.error ?? 'promotion failed'}`);
  }
  await writeLog(`job=${safeKey} result=${result.status === 'succeeded' ? 'succeeded' : 'failed'} attempts=${job.attempts}`);
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Resolve split purpose credentials by name first (fail fast with
  // the same surface check as canonical main), then delegate.
  resolveDaemonCredentials();
  runDaemonMain().catch(error => {
    process.stderr.write(`${sanitizeProviderError(error?.message ?? error)}\n`);
    process.exitCode = 1;
  });
}
