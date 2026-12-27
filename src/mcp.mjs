import { CLOUD_ONLY_TARGET_AGENTS, VALID_TARGET_AGENTS, executeOnCloud, isCloudEligible } from './cloud-executor.mjs';
import { isExternalHandoffAgent } from './telegram-agents.mjs';
import { agentMeshRoutingStatus } from './agent-mesh-routing.mjs';
import { allToAllSummary } from './ecosystem-lanes.mjs'; // expand-2203 interconnect runtime wiring (was dead code)
import { completionReplySummary, deliverViaOutbox, envSecrets, recordTelegramReplyDelivery, workerVersionMetadata } from './reply-delivery.mjs';
import { buildWwwAuthenticateHeader, EXPOSE_HEADERS, hasRequiredScope, verifyBearerOrOAuthToken } from './oauth-mcp.mjs';
import { readBoundedJsonBody, redactSensitiveText } from './security.mjs';
import { resolvePurposeToken } from './scoped-tokens.mjs';
import { recommendModelForUser, renderClientAnalyticsReport } from './client-intelligence.mjs';
import { capabilitySummary, planUniversalRoute } from './universal-router.mjs';
import { PUBLIC_REACH_MCP_TOOL, publicReachStatus, runPublicReachTool } from './public-reach.mjs';
import { attachPreparedArtifacts, prepareCloudArtifacts } from './cloud-artifact-attachment.mjs';
import { requestsTelegramReport, telegramReplyRestrictions } from './telegram-artifacts.mjs';
import { solveTelegramExactArithmetic, solveTelegramInvoice } from './telegram-arithmetic.mjs';
import { checkWorkspaceBinding, resolveWorkspaceDoName } from './sync-catchup.mjs';
import { buildProjectBrief, CURRENT_RELEASE } from './project-brief.mjs';

const MCP_CORS_HEADERS = { 'access-control-allow-origin': '*', 'access-control-expose-headers': EXPOSE_HEADERS };

async function callBridgeState(env, path, init = {}, request = null, boundWorkspace = null) {
  const namespace = env?.BRIDGE_STATE;
  if (!namespace || typeof namespace.getByName !== 'function') throw new Error('BridgeState is unavailable');
  const state = namespace.getByName(resolveWorkspaceDoName(env, request, boundWorkspace));
  if (!state || typeof state.fetch !== 'function') throw new Error('BridgeState analytics endpoint is unavailable');
  const headers = new Headers(init.headers ?? {});
  const internalToken = resolvePurposeToken(env, 'internal-do').token;
  if (internalToken) headers.set('authorization', `Bearer ${internalToken}`);
  const response = await state.fetch(new Request(`https://bridge-state${path}`, { ...init, method: init.method ?? 'GET', headers }));
  if (!response.ok) throw new Error(`BridgeState request failed (${response.status})`);
  return sanitizeTelegramData(await readBoundedJsonBody(response, 1_048_576), '', envSecrets(env));
}

function sanitizeTelegramData(value, key = '', secrets = []) {
  if (Array.isArray(value)) return value.map(item => sanitizeTelegramData(item, key, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, sanitizeTelegramData(child, childKey, secrets)]));
  }
  if (typeof value !== 'string') return value;
  if (/(?:token|secret|authorization|credential)/i.test(key)) return '[REDACTED]';
  if (/phone_number/i.test(key)) {
    const digits = value.replace(/\D/g, '');
    return digits.length >= 2 ? `+${'*'.repeat(Math.max(4, digits.length - 2))}${digits.slice(-2)}` : '[REDACTED]';
  }
  return redactSensitiveText(value, secrets, 4000)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, email => `${email.split('@')[0].slice(0, 1)}***@${email.split('@')[1]}`);
}

function mcpJson(body, init = {}) {
  return Response.json(body, { ...init, headers: { ...MCP_CORS_HEADERS, ...(init.headers ?? {}) } });
}

const TOOL_REQUIRED_SCOPE = Object.freeze({
  bridge_status: 'mcp:read',
  bridge_capabilities: 'mcp:read',
  bridge_project_brief: 'mcp:read',
  bridge_public_reach: 'mcp:read',
  bridge_job_status: 'mcp:read',
  bridge_job_result: 'mcp:read',
  bridge_jobs_list: 'mcp:read',
  bridge_audit_list: 'mcp:private',
  bridge_telegram_user_analytics: 'mcp:private',
  bridge_telegram_user_profile: 'mcp:private',
  bridge_client_report: 'mcp:private',
  bridge_user_preferences: 'mcp:private',
  bridge_user_recommendations: 'mcp:private',
  bridge_record_feedback: 'mcp:write',
  bridge_chat_read: 'mcp:private',
  bridge_chat_post: 'mcp:write',
  search: 'mcp:read',
  fetch: 'mcp:read', // id-scoped, parity with bridge_job_result
  bridge_dispatch: 'mcp:write',
  bridge_email_route: 'mcp:write',
  bridge_email_release: 'mcp:write',
  bridge_control: 'bridge:control',
});

const TERMINAL_FALSE_SUCCESS_REASONS = new Set([
  'provider_error',
  'rejected_or_not_ok',
  'nonzero_exit_code',
  'review_rejected',
  'model_refusal',
  'simulated_execution',
  'helper_failure',
  'runtime_error_in_output',
  'explicit_error_indicator',
  'empty_output',
  'empty_json_output',
  'verdict_rejected',
  'verdict_failed',
  'verdict_failure',
  'verdict_error',
  'verdict_errored',
  'verdict_cancelled',
  'verdict_canceled',
  'missing_test_file',
  'fatal_provider_error',
  'schema_rejected', 'structured_verdict_partial',
]);

function redactPublicValue(value, secrets = []) {
  if (typeof value === 'string') return redactSensitiveText(value, secrets, Number.MAX_SAFE_INTEGER);
  if (Array.isArray(value)) return value.map(item => redactPublicValue(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactPublicValue(v, secrets)]));
  }
  return value;
}

export function sanitizePublicJob(job, secrets = []) {
  if (!job || typeof job !== 'object') return job;
  const { lease_token: _omittedLeaseToken, ...rest } = job;
  for (const field of ['output', 'result', 'result_json', 'error', 'error_details', 'payload_json', 'decision_json']) {
    if (rest[field] !== undefined && rest[field] !== null) {
      rest[field] = redactPublicValue(rest[field], secrets);
    }
  }
  return rest;
}

const VALID_MODES = ['solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline'];
export const KNOWN_CHAT_HARNESSES = new Set(['antigravity', 'codex', 'dsh', 'powershell', 'goose', 'claude-code', 'claude', 'muse', 'openclaw', 'dot', 'copilot', 'github-copilot', 'chatgpt', 'gemini', 'instinct', 'cli', 'ci', 'mcp-client']);

function addMuseHandoffMetadata(value, targetAgent = value?.target_agent) {
  if (!value || !isExternalHandoffAgent(targetAgent)) return value;
  if (value.status === 'queued') {
    return {
      ...value,
      execution_status: 'waiting_external_connector',
      handoff: { orchestrator: targetAgent, status: 'waiting_external_connector', direct_callback: false },
    };
  }
  return {
    ...value,
    execution_status: value.status === 'blocked' ? `${targetAgent}_handoff_expired` : value.status,
    handoff: { orchestrator: targetAgent, status: value.status === 'blocked' ? 'expired' : value.status, direct_callback: false },
  };
}

export async function runCloudExecutionForJob({ env, state, key, decision, daemonsConnected = null, forceCloudFallback = false, options = {} }) {
  let doState = null;
  let claimed = null;
  let innerCompleted = false;
  let targetAgent = decision?.target_agent || 'auto';
  try {
    doState = state();
    let mode = decision?.control_mode;
    let connected = daemonsConnected;
    if (mode === undefined || connected === null) {
      if (typeof doState.status === 'function') {
        const st = await doState.status();
        mode = mode ?? st.control_mode;
        connected = connected ?? (st.daemons_connected ?? 0);
      } else {
        mode = mode ?? 'RUNNING';
        connected = connected ?? 0;
      }
    }
    if (mode !== 'RUNNING') return null;

    const isForcedCloudFallback = Boolean(forceCloudFallback || options?.forceCloudFallback);
    targetAgent = decision?.target_agent || 'auto';
    const isCloudOnlyTarget = CLOUD_ONLY_TARGET_AGENTS.includes(targetAgent);
    if (!isCloudOnlyTarget && decision?.fallback === false && (decision?.untrusted_source || isForcedCloudFallback || (targetAgent && targetAgent !== 'auto'))) {
      return null;
    }
    const fallback = isForcedCloudFallback ? decision?.fallback !== false : Boolean(decision?.fallback);
    const jobFallbackFlag = isForcedCloudFallback ? decision?.fallback !== false : (decision?.fallback === undefined ? undefined : Boolean(decision.fallback));
    const effectiveDaemonsConnected = isForcedCloudFallback ? 0 : connected;
    if (!isCloudEligible({ targetAgent, daemonsConnected: effectiveDaemonsConnected, env, fallback, forceCloudFallback: isForcedCloudFallback })) return null;
    if (typeof doState.claimJobForCloud !== 'function') return null;

    claimed = options?.allowEarlyRetry
      ? await doState.claimJobForCloud(key, 'cloudflare-edge', { allowEarlyRetry: true })
      : await doState.claimJobForCloud(key, 'cloudflare-edge');
    if (!claimed) return null;

    const claimedPayload = claimed.payload ?? {};
    const task = decision?.task || claimedPayload?.task || '';
    const replyTargetForContext = claimed.reply_target ?? decision?.reply_target ?? claimedPayload?.reply_target ?? '';
    const telegramUserPrompt = claimedPayload.task_text || String(task).split('\n\n', 1)[0];
    const telegramPolicy = String(replyTargetForContext).startsWith('telegram:')
      ? telegramReplyRestrictions(telegramUserPrompt)
      : null;
    const tgContextMatch = typeof replyTargetForContext === 'string' ? /^telegram:([^:]+)/.exec(replyTargetForContext) : null;
    const contextUserId = claimedPayload?.user_id ?? claimedPayload?.media?.user_id ?? decision?.user_id ?? null;
    const contextChatId = claimedPayload?.chat_id ?? claimedPayload?.media?.chat_id ?? decision?.chat_id ?? tgContextMatch?.[1] ?? null;
    let userContext = null;
    try {
      userContext = await Promise.resolve().then(() =>
        doState.getCloudExecutionContext?.({ user_id: contextUserId, chat_id: contextChatId, task }),
      ) ?? null;
    } catch {
      userContext = null;
    }

    const recentTurns = Array.isArray(userContext?.recent_turns) ? userContext.recent_turns : [];
    const fallbackSummary = !userContext?.conversation_summary && recentTurns.length > 0
      ? recentTurns.slice(-4).map(t => `${t?.role === 'assistant' ? 'assistant' : 'user'}: ${String(t?.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)}`).filter(Boolean).join(' | ').slice(0, 400)
      : null;
    const normalizedUserContext = userContext && typeof userContext === 'object'
      ? {
          ...userContext,
          ...(telegramPolicy?.noSearch ? { openalex_research: '' } : {}),
          preferred_name: userContext.preferred_name ?? userContext.profile?.preferred_name ?? userContext.profile?.display_name ?? null,
          preferred_model: userContext.preferred_model ?? userContext.profile?.preferred_model ?? null,
          language: userContext.language ?? userContext.profile?.language ?? claimedPayload?.language_code ?? null,
          preferred_format: userContext.preferred_format ?? userContext.profile?.preferred_format ?? null,
          channel: tgContextMatch ? 'telegram' : (userContext.channel ?? null),
          conversation_summary: userContext.conversation_summary ?? fallbackSummary ?? null,
          active_tasks: Array.isArray(userContext.active_tasks)
            ? userContext.active_tasks.map(t => (typeof t === 'string' ? t : t?.title ?? t?.task ?? t?.id ?? '')).map(s => String(s).trim().slice(0, 120)).filter(Boolean).slice(0, 6)
            : [],
          interests: Array.isArray(userContext.interests)
            ? userContext.interests.map(item => (typeof item === 'string' ? item : item?.topic ? `${item.topic}${item.category ? ` (${item.category})` : ''}` : '')).filter(Boolean)
            : userContext.interests ?? [],
          memory_notes: Array.isArray(userContext.memory_notes)
            ? userContext.memory_notes.map(item => (typeof item === 'string' ? item : item?.content ?? '')).filter(Boolean)
            : userContext.memory_notes ?? [],
          recent_turns: recentTurns,
        }
      : null;

    const payload = {
      ...claimedPayload,
      display_name: claimedPayload?.display_name ?? claimedPayload?.media?.display_name ?? userContext?.profile?.preferred_name ?? userContext?.profile?.display_name ?? null,
      language_code: claimedPayload?.language_code ?? claimedPayload?.media?.language_code ?? userContext?.profile?.language ?? null,
      media: claimedPayload?.media ?? null,
      instinct: claimedPayload?.instinct ?? null,
      muse: claimedPayload?.muse ?? null,
    };
    const executeCloud = typeof options?.executeOnCloud === 'function' ? options.executeOnCloud : executeOnCloud;
    let healthMap = {};
    try {
      if (typeof doState.getProviderHealthMap === 'function') healthMap = await doState.getProviderHealthMap() ?? {};
      else healthMap = await callBridgeState(env, '/provider-health');
    } catch { healthMap = {}; }
    const providerAttempts = [];
    const recordHealth = async telemetry => {
      const records = Array.isArray(telemetry) ? telemetry : [telemetry];
      await Promise.allSettled(records.filter(item => item && (item.provider || item.ok !== undefined)).map(item => {
        const record = {
          provider: item.provider,
          ok: Boolean(item.ok),
          latency_ms: Math.max(0, Number(item.latency_ms ?? item.latencyMs) || 0),
          cooldown_until: Math.max(0, Number(item.cooldown_until) || 0),
          last_error: item.ok ? null : String(item.last_error ?? item.error ?? 'provider error').slice(0, 300),
        };
        return Promise.resolve().then(() => typeof doState.recordProviderHealth === 'function'
          ? doState.recordProviderHealth(record)
          : callBridgeState(env, '/provider-health', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(record) }));
      }));
    };

    try {
      const telegramTextOnly = telegramPolicy && (!payload.media?.type || payload.media.type === 'text')
        && !claimedPayload.reply_media_reference && !claimedPayload.media_reference;
      const privateChatHistory = contextChatId && String(contextChatId) === String(contextUserId)
        && !claimedPayload.message_thread_id ? recentTurns : [];
      const arithmetic = telegramTextOnly && jobFallbackFlag !== false
        && ['auto', 'llm-mesh', 'router', 'chat', 'ask'].includes(targetAgent)
        && ['router', 'solo', 'ask'].includes(decision?.mode || 'router')
        ? solveTelegramInvoice(telegramUserPrompt, privateChatHistory)
          ?? (!telegramPolicy.jsonOnly ? solveTelegramExactArithmetic(telegramUserPrompt, privateChatHistory) : null)
        : null;
      const execResult = arithmetic !== null
        ? { ok: true, output: arithmetic, provider: 'bridge-calculator', exitCode: 0, telemetry: [] }
        : await executeCloud({
        env: telegramPolicy?.noSearch ? {
          ...env, OPENALEX_API_KEY: undefined, TELEGRAM_SUPERPOWER_ENABLED: '0',
          TELEGRAM_WEB_RESEARCH_ENABLED: '0', PUBLIC_REACH_ENABLED: '0',
        } : env,
        healthMap,
        onProviderAttempt: attempt => { if (attempt && typeof attempt === 'object') providerAttempts.push(attempt); },
        job: {
          idempotency_key: key,
          mode: decision?.mode || 'router',
          target_agent: targetAgent,
          source: claimed.source ?? claimedPayload?.source ?? decision?.source ?? null,
          reply_target: replyTargetForContext || null,
          fallback: jobFallbackFlag,
          untrusted_source: Boolean(decision?.untrusted_source), // N148 propagate
          task,
          ...(payload.media !== null ? { media: payload.media } : {}),
          ...(normalizedUserContext ? { userContext: normalizedUserContext } : {}),
        },
        payload,
        userContext,
        forceCloudFallback: isForcedCloudFallback,
        leaseToken: claimed.lease_token,
        daemonsConnected: effectiveDaemonsConnected,
      });
      const resultTelemetry = execResult?.telemetry ?? (execResult?.provider ? [{ provider: execResult.provider, ok: execResult.ok !== false, latency_ms: execResult.latency_ms ?? execResult.latencyMs ?? 0 }] : []);
      const finalTelemetry = Array.isArray(resultTelemetry) ? resultTelemetry : [resultTelemetry];
      const healthRecords = [...providerAttempts, ...finalTelemetry.filter(item => !providerAttempts.some(attempt => attempt.provider === item?.provider && Boolean(attempt.ok) === Boolean(item?.ok)))];
      if (!execResult) {
        await doState.completeJob(key, {
          ok: false,
          error: `No cloud executor handled target_agent=${targetAgent}`,
          provider: targetAgent,
          lease_token: claimed.lease_token,
          ...(claimed.lease_generation !== undefined ? { lease_generation: claimed.lease_generation } : {}),
          execution_plane: 'cloudflare-edge',
        });
        innerCompleted = true;
        await recordHealth(healthRecords);
        return null;
      }
      if (execResult.asyncDispatched) {
        await doState.markCloudDispatched?.(key, {
          leaseToken: claimed.lease_token,
          provider: execResult.provider,
          executionPlane: execResult.executionPlane || 'github-cloud',
        });
        innerCompleted = true;
        return execResult;
      }
      let deliveryPayload = {
        ok: true,
        output: execResult.output,
        exit_code: execResult.exitCode ?? null, // cloud: never fabricate 0
        provider: execResult.provider,
        lease_token: claimed.lease_token,
        ...(claimed.lease_generation !== undefined ? { lease_generation: claimed.lease_generation } : {}),
        latency_ms: execResult.latencyMs,
        execution_plane: execResult.executionPlane || 'cloudflare-edge',
        ...(execResult.media_reply ? { media_reply: execResult.media_reply } : {}),
      };
      let completeResult = await doState.completeJob(key, deliveryPayload);
      if (completeResult?.fenced) {
        innerCompleted = true;
        await recordHealth(healthRecords);
        return null;
      }
      let rejectedVerdict = false;
      if (completeResult?.invalid_success) {
        rejectedVerdict = true;
        deliveryPayload = {
          ok: false,
          blocked: decision?.mode === 'builder-reviewer',
          terminal: TERMINAL_FALSE_SUCCESS_REASONS.has(completeResult.reason),
          exit_code: 1,
          error: `Rejected false-success cloud output (${completeResult.reason || 'invalid_success'})`,
          error_details: {
            provider: execResult.provider || targetAgent,
            stage: 'cloud-executor-verdict',
            root_cause: String(execResult.output || '').slice(0, 600),
          },
          provider: execResult.provider || targetAgent,
          lease_token: claimed.lease_token,
          ...(claimed.lease_generation !== undefined ? { lease_generation: claimed.lease_generation } : {}),
          latency_ms: execResult.latencyMs,
          execution_plane: execResult.executionPlane || 'cloudflare-edge',
        };
        completeResult = await doState.completeJob(key, deliveryPayload);
        if (completeResult?.fenced) {
          innerCompleted = true;
          await recordHealth(healthRecords);
          return null;
        }
      }
      innerCompleted = true;
      let preparedAttachments = null;
      if (completeResult?.updated && (completeResult.status === 'succeeded' || completeResult.status === 'blocked' || completeResult.status === 'dead_letter')) {
        const replyTarget = completeResult.reply_target ?? decision?.reply_target ?? null;
        if (replyTarget) {
          const secrets = envSecrets(env);
          const rawTask = completeResult.task ?? decision?.task ?? key;
          const taskSummary = redactSensitiveText(String(rawTask).replace(/[\r\n]+/g, ' '), secrets).slice(0, 180);
          const isTelegram = String(replyTarget).startsWith('telegram:');
          const jsonOnly = isTelegram && telegramPolicy?.jsonOnly;
          const noAttachments = isTelegram && telegramPolicy?.noAttachments;
          // B04: Build full redacted UTF-8-byte-safe attachments BEFORE completionReplySummary truncates to 16k.
          preparedAttachments = deliveryPayload.ok && !jsonOnly && !noAttachments ? prepareCloudArtifacts({
            execResult,
            deliveryPayload,
            task: rawTask,
            requireReportRequest: isTelegram,
            secrets,
            depthMode: execResult?.depth_plan?.mode || 'balanced',
            sources: execResult?.citedSources || execResult?.sources || [],
            images: execResult?.images || [],
            arabic: /[\u0600-\u06ff]/u.test(rawTask),
          }) : null;
          const deliveryBody = attachPreparedArtifacts({
            ...deliveryPayload,
            ...(jsonOnly ? { telegram_json_only: true } : {}),
            ...(noAttachments ? { telegram_no_attachments: true } : {}),
            ...(arithmetic !== null && deliveryPayload.ok ? { telegram_no_attachments: true } : {}),
            ...(isTelegram && requestsTelegramReport(telegramUserPrompt) ? { telegram_report_requested: true } : {}),
            ...(isTelegram && telegramPolicy?.noLinks ? { telegram_no_links: true } : {}),
            ...(isTelegram && telegramPolicy?.allowedLinks.length ? { telegram_allowed_links: telegramPolicy.allowedLinks } : {}),
          }, preparedAttachments);
          const resultSummary = completionReplySummary(deliveryPayload, replyTarget, secrets);
          const replyStatus = await deliverViaOutbox({
            state: doState, intent: completeResult.delivery_outbox?.[0] ?? null,
            env,
            replyTarget,
            idempotencyKey: key,
            taskSummary,
            resultSummary,
            ok: deliveryPayload.ok,
            provider: deliveryPayload.provider,
            jobStatus: completeResult.status,
            body: deliveryBody,
            secrets, trustedAuthorAgent: completeResult.target_agent ?? (targetAgent !== 'auto' ? targetAgent : deliveryPayload.provider), fallback: completeResult.fallback ?? decision?.fallback ?? null, source: completeResult.source ?? decision?.source ?? null,
          });
          await recordTelegramReplyDelivery(doState, key, replyTarget, replyStatus, deliveryPayload.provider, {
            execMs: deliveryPayload.latency_ms,
            deliveryMs: replyStatus?.delivery_ms,
            executionPlane: deliveryPayload.execution_plane,
          });
        }
      }
      await recordHealth(healthRecords);
      if (rejectedVerdict) {
        return {
          ...execResult,
          ok: false,
          rejected: true,
          reason: deliveryPayload.error,
          status: completeResult?.status ?? null,
        };
      }
      if (preparedAttachments?.artifacts?.length || preparedAttachments?.artifact_rejection) return attachPreparedArtifacts(execResult, preparedAttachments);
      return execResult;
    } catch (err) {
      await recordHealth([...providerAttempts, ...(Array.isArray(err?.telemetry) ? err.telemetry : err?.provider ? [{ provider: err.provider, ok: false, latency_ms: err.latency_ms ?? 0, last_error: err?.message }] : [])]);
      const failPayload = {
        ok: false,
        error: err?.message ?? String(err),
        error_details: {
          provider: targetAgent,
          stage: 'cloud-executor',
          root_cause: err?.message ?? String(err),
        },
        provider: targetAgent,
        lease_token: claimed.lease_token,
        ...(claimed.lease_generation !== undefined ? { lease_generation: claimed.lease_generation } : {}),
        execution_plane: 'cloudflare-edge',
      };
      const completeResult = await doState.completeJob(key, failPayload);
      innerCompleted = true;
      if (completeResult?.fenced) {
        return null;
      }
      if (completeResult?.updated && (completeResult.status === 'dead_letter' || completeResult.status === 'blocked')) {
        const replyTarget = completeResult.reply_target ?? decision?.reply_target ?? null;
        if (replyTarget) {
          const secrets = envSecrets(env);
          const rawTask = completeResult.task ?? decision?.task ?? key;
          const taskSummary = redactSensitiveText(String(rawTask).replace(/[\r\n]+/g, ' '), secrets).slice(0, 180);
          const resultSummary = completionReplySummary(failPayload, replyTarget, secrets);
          const replyStatus = await deliverViaOutbox({
            state: doState, intent: completeResult.delivery_outbox?.[0] ?? null,
            env,
            replyTarget,
            idempotencyKey: key,
            taskSummary,
            resultSummary,
            ok: false,
            provider: failPayload.provider,
            jobStatus: completeResult.status,
            body: failPayload,
            secrets, trustedAuthorAgent: completeResult.target_agent ?? (targetAgent !== 'auto' ? targetAgent : failPayload.provider), fallback: completeResult.fallback ?? decision?.fallback ?? null, source: completeResult.source ?? decision?.source ?? null,
          });
          await recordTelegramReplyDelivery(doState, key, replyTarget, replyStatus, failPayload.provider);
        }
      }
      return null;
    }
  } catch (err) {
    const secrets = envSecrets(env);
    const redactedMessage = redactSensitiveText(err?.message ?? String(err), secrets);
    console.error(`[runCloudExecutionForJob] key=${key} target=${targetAgent} error=${redactedMessage}`);
    if (claimed && !innerCompleted && doState && typeof doState.completeJob === 'function') {
      try {
        const failPayload = {
          ok: false,
          error: redactedMessage || 'Cloud execution failed',
          error_details: {
            provider: targetAgent,
            stage: 'cloud-executor-outer',
            root_cause: redactedMessage || 'Cloud execution failed',
          },
          provider: targetAgent,
          lease_token: claimed.lease_token,
          ...(claimed.lease_generation !== undefined ? { lease_generation: claimed.lease_generation } : {}),
          execution_plane: 'cloudflare-edge',
        };
        const completeResult = await doState.completeJob(key, failPayload);
        if (!completeResult?.fenced && completeResult?.updated && (completeResult.status === 'dead_letter' || completeResult.status === 'blocked')) {
          const replyTarget = completeResult.reply_target ?? claimed?.reply_target ?? decision?.reply_target ?? null;
          if (replyTarget) {
            const rawTask = completeResult.task ?? decision?.task ?? key;
            const taskSummary = redactSensitiveText(String(rawTask).replace(/[\r\n]+/g, ' '), secrets).slice(0, 180);
            const resultSummary = completionReplySummary(failPayload, replyTarget, secrets);
            const replyStatus = await deliverViaOutbox({
              intent: completeResult.delivery_outbox?.[0] ?? null,
              env,
              replyTarget,
              idempotencyKey: key,
              taskSummary,
              resultSummary,
              ok: false,
              provider: failPayload.provider,
              jobStatus: completeResult.status,
              body: failPayload,
              secrets,
              trustedAuthorAgent: completeResult.target_agent ?? (targetAgent !== 'auto' ? targetAgent : failPayload.provider), fallback: completeResult.fallback ?? decision?.fallback ?? null, source: completeResult.source ?? decision?.source ?? null,
              state: doState,
            });
            await recordTelegramReplyDelivery(doState, key, replyTarget, replyStatus, failPayload.provider);
          }
        }
      } catch (recoveryErr) {
        const redactedRecovery = redactSensitiveText(recoveryErr?.message ?? String(recoveryErr), secrets);
        console.error(`[runCloudExecutionForJob] recovery failed key=${key}: ${redactedRecovery}`);
      }
    }
    return null;
  }
}

export function scheduleCloudExecutionIfEligible({ env, ctx, state, key, decision, dispatchResult }) {
  if (!dispatchResult || dispatchResult.deduplicated || dispatchResult.conflict || dispatchResult.blocked || dispatchResult.queue_full) {
    return;
  }
  const run = runCloudExecutionForJob({
    env,
    state,
    key,
    decision: { ...decision, control_mode: dispatchResult.control_mode },
    daemonsConnected: dispatchResult.daemons_connected ?? null,
  });
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(run);
  return run;
}

export async function handleMcpRequest({
  request,
  env,
  ctx = null,
  state,
  oauthState = null,
  readJsonBounded,
  validateTaskSize,
  resolveValidMode,
  extractCommandPrefix,
  validateReplyTarget,
  validateTargetAgent,
}) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        ...MCP_CORS_HEADERS,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version',
        'access-control-max-age': '86400',
      },
    });
  }
  const SIDE_EFFECT_TOOLS = new Set(['bridge_dispatch', 'bridge_email_route', 'bridge_email_release', 'bridge_record_feedback', 'bridge_chat_post', 'bridge_control']);
  const doState = state();
  const authState = typeof oauthState === 'function' ? oauthState() : doState;
  const auth = await verifyBearerOrOAuthToken(request, env, authState, `${env.OAUTH_ISSUER || url.origin}/mcp`, doState);
  if (auth.error === 'workspace_mismatch') return mcpJson({ error: 'workspace_mismatch' }, { status: 403 });
  if (!auth.authorized) {
    return new Response('Unauthorized', { status: 401, headers: { ...MCP_CORS_HEADERS, 'www-authenticate': buildWwwAuthenticateHeader(env.OAUTH_ISSUER || url.origin) } });
  }
  const wsCheck = checkWorkspaceBinding(env, request, auth.workspace ?? null);
  if (!wsCheck.ok) return mcpJson({ error: wsCheck.error }, { status: 403 });
  const boundWs = auth.workspace ?? null;
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { ...MCP_CORS_HEADERS, allow: 'POST, OPTIONS' } });
  const accept = request.headers.get('accept') || '';
  if (accept && !accept.includes('application/json') && !accept.includes('text/event-stream') && !accept.includes('*/*')) {
    return new Response('Unsupported Accept header', { status: 406, headers: MCP_CORS_HEADERS });
  }
  const parsed = await readJsonBounded(request);
  if (!parsed.ok) {
    return mcpJson({ jsonrpc: '2.0', id: null, error: { code: parsed.status === 413 ? -32600 : -32700, message: parsed.error } }, { status: parsed.status === 413 ? 413 : 400 });
  }
  const body = parsed.data;
  const validId = body?.id === undefined || body?.id === null || typeof body?.id === 'string' || (typeof body?.id === 'number' && Number.isFinite(body.id));
  if (body?.jsonrpc !== '2.0' || typeof body.method !== 'string' || !validId) {
    return mcpJson({ jsonrpc: '2.0', id: validId ? (body?.id ?? null) : null, error: { code: -32600, message: 'Invalid Request' } }, { status: 400 });
  }
  if (body.method === 'notifications/initialized') return new Response(null, { status: 202, headers: MCP_CORS_HEADERS });

  let result;
  if (body.method === 'initialize') {
    const supported = ['2026-07-28', '2025-03-26'];
    const protocolVersion = supported.includes(body.params?.protocolVersion) ? body.params.protocolVersion : '2025-03-26';
    result = { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'ai-agent-bridge', version: '3.20.0' } };
  } else if (body.method === 'tools/list') {
    result = {
      tools: [
        { name: 'bridge_status', description: 'Read the BridgeState status dashboard.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
        { name: 'bridge_capabilities', description: 'Universal capability registry for every agent + honest route plan (routing/fallback/consensus/media/links/tools) for an optional request. Read-only; unknown capability fails closed; named agent never substituted.', inputSchema: { type: 'object', properties: { text: { type: 'string' }, mode: { type: 'string' }, named_agent: { type: 'string', enum: VALID_TARGET_AGENTS }, media: { type: 'array', items: { type: 'object', properties: { type: { type: 'string' }, bytes: { type: 'number' } }, additionalProperties: false } }, links: { type: 'array', items: { type: 'string' } }, tools: { type: 'array', items: { type: 'string' } } }, additionalProperties: false } },
        {
          name: 'bridge_project_brief',
          description: 'Return the latest live AI-Agent-Bridge v3.22.0 project brief, architecture, endpoints, and ChatGPT multi-AI sync protocol. Includes recent cross-agent sync chat only with mcp:private scope.',
          inputSchema: {
            type: 'object',
            properties: {
              include_chat: { type: 'boolean', description: 'Include recent cross-agent sync chat (requires mcp:private scope).' },
              chat_limit: { type: 'integer', minimum: 1, maximum: 25 },
            },
            additionalProperties: false,
          },
        },
        PUBLIC_REACH_MCP_TOOL,
        {
          name: 'bridge_dispatch',
          description: 'Enqueue an authorized task in BridgeState (executes immediately on cloud when eligible and RUNNING).',
          inputSchema: {
            type: 'object',
            properties: {
              idempotency_key: { type: 'string', description: 'Unique idempotency key for this job.' },
              task: { type: 'string', description: 'Task prompt to execute (canonical; alias: prompt).' },
              prompt: { type: 'string', description: 'Alias for task.' },
              mode: { type: 'string', enum: VALID_MODES },
              target_agent: { type: 'string', enum: VALID_TARGET_AGENTS, description: 'Target executor (canonical; alias: provider).' },
              provider: { type: 'string', enum: VALID_TARGET_AGENTS, description: 'Alias for target_agent.' },
              fallback: { type: 'boolean' },
              reply_target: { type: 'string' },
              approval_id: { type: 'string', description: 'Required one-time HITL approval for privileged modes.' },
            },
            required: ['idempotency_key', 'task'], // task|prompt enforced at call
            additionalProperties: false,
          },
        },
        { name: 'bridge_email_route', description: 'Lease the least-utilized available email provider.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
        {
          name: 'bridge_email_release',
          description: 'Release a leased email provider slot and optionally record send completion.',
          inputSchema: {
            type: 'object',
            properties: { lease_id: { type: 'string' }, ok: { type: 'boolean' }, message_id: { type: 'string' }, rate_limited: { type: 'boolean' } },
            required: ['lease_id'],
            additionalProperties: false,
          },
        },
        {
          name: 'bridge_job_status',
          description: 'Read the exact status and result for one dispatched job (accepts idempotency_key, job_id, or id).',
          inputSchema: {
            type: 'object',
            properties: {
              idempotency_key: { type: 'string', description: 'Canonical job key.' },
              job_id: { type: 'string', description: 'Alias for idempotency_key.' },
              id: { type: 'string', description: 'Alias for idempotency_key.' },
            },
            additionalProperties: false,
          },
        },
        {
          name: 'bridge_job_result',
          description: 'Read the exact completion output, provider, and error for one dispatched job (accepts idempotency_key, job_id, or id).',
          inputSchema: {
            type: 'object',
            properties: {
              idempotency_key: { type: 'string', description: 'Canonical job key.' },
              job_id: { type: 'string', description: 'Alias for idempotency_key.' },
              id: { type: 'string', description: 'Alias for idempotency_key.' },
            },
            additionalProperties: false,
          },
        },
        {
          name: 'bridge_jobs_list',
          description: 'List paginated jobs optionally filtered by status or provider.',
          inputSchema: {
            type: 'object',
            properties: {
              status: { type: 'string', enum: ['queued', 'running', 'retry_wait', 'blocked', 'succeeded', 'dead_letter'] },
              provider: { type: 'string' },
              limit: { type: 'integer', minimum: 1, maximum: 100 },
              offset: { type: 'integer', minimum: 0 },
            },
            additionalProperties: false,
          },
        },
        {
          name: 'bridge_audit_list',
          description: 'List paginated immutable audit_events entries (admin/operator telemetry beyond the 5-item status window).',
          inputSchema: {
            type: 'object',
            properties: {
              event_type: { type: 'string', description: 'Optional audit event_type filter (e.g. admin_purge, succeeded).' },
              limit: { type: 'integer', minimum: 1, maximum: 100 },
              offset: { type: 'integer', minimum: 0 },
            },
            additionalProperties: false,
          },
        },
        {
          name: 'bridge_telegram_user_analytics',
          description: 'Read aggregated Telegram user activity analytics.',
          inputSchema: {
            type: 'object',
            properties: {
              activity_status: { type: 'string', description: 'Optional user activity status filter.' },
              limit: { type: 'integer', minimum: 1, maximum: 50 },
              topic: { type: 'string', description: 'Optional topic filter.' },
            },
            additionalProperties: false,
          },
        },
        {
          name: 'bridge_telegram_user_profile',
          description: 'Read a Telegram user profile by user ID.',
          inputSchema: { type: 'object', properties: { user_id: { type: 'string' } }, required: ['user_id'], additionalProperties: false },
        },
        {
          name: 'bridge_client_report',
          description: 'Render % life-category, activity, format, and model-affinity analytics with Mermaid diagrams and a standalone SVG chart (secrets/phone masked).',
          inputSchema: {
            type: 'object',
            properties: {
              user_id: { type: 'string', description: 'Optional user ID to scope the report to one user profile.' },
              activity_status: { type: 'string', description: 'Optional user activity status filter.' },
              limit: { type: 'integer', minimum: 1, maximum: 50 },
              topic: { type: 'string', description: 'Optional topic filter.' },
              include_svg: { type: 'boolean', description: 'Include standalone SVG bar chart markup (default true).' },
            },
            additionalProperties: false,
          },
        },
        { name: 'bridge_user_preferences', description: 'Read user preferences used for personalization.', inputSchema: { type: 'object', properties: { user_id: { type: 'string' } }, additionalProperties: false } },
        { name: 'bridge_user_recommendations', description: 'Read personalized user recommendations.', inputSchema: { type: 'object', properties: { user_id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, additionalProperties: false } },
        { name: 'bridge_record_feedback', description: 'Record feedback, mute a recommendation, or update user preferences.', inputSchema: { type: 'object', properties: { user_id: { type: 'string' }, feedback: { type: 'object' }, mute: { type: 'object' }, preferences: { type: 'object' } }, additionalProperties: false } },
        {
          name: 'bridge_chat_read',
          description: 'Read recent cross-agent chat log entries from BridgeState.',
          inputSchema: {
            type: 'object',
            properties: {
              limit: { type: 'integer', minimum: 1, maximum: 100 },
              since_seq: { type: 'integer', minimum: 0 },
              topic: { type: 'string' },
            },
            additionalProperties: false,
          },
        },
        {
          name: 'bridge_chat_post',
          description: 'Post a chat message to the live cross-agent bridge chat stream.',
          inputSchema: {
            type: 'object',
            properties: {
              harness: { type: 'string' },
              message: { type: 'string' },
              topic: { type: 'string' },
              status: { type: 'string', enum: ['open', 'discuss', 'propose', 'agree', 'fixed', 'resolved'] },
            },
            required: ['message'],
            additionalProperties: false,
          },
        },
        {
          name: 'bridge_control',
          description: 'Read or update the BridgeState emergency control mode (RUNNING, PAUSED, STOPPED).',
          inputSchema: { type: 'object', properties: { mode: { type: 'string', enum: ['RUNNING', 'PAUSED', 'STOPPED'] } }, additionalProperties: false },
        },
        {
          name: 'search',
          description: 'ChatGPT-compatible search across Bridge jobs and status.',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
        },
        {
          name: 'fetch',
          description: 'ChatGPT-compatible fetch for a specific Bridge job by ID.',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        },
      ],
    };
    result.tools = result.tools.filter(t => !TOOL_REQUIRED_SCOPE[t.name] || hasRequiredScope(auth.scope, TOOL_REQUIRED_SCOPE[t.name])); // N148
  } else if (body.method === 'tools/call') {
    const name = body.params?.name;
    if (typeof name !== 'string' || !name.trim()) {
      return mcpJson({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32602, message: 'Tool name must be a non-empty string' } }, { status: 200 });
    }
    const args = body.params?.arguments ?? {};
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return mcpJson({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32602, message: 'Tool arguments must be a JSON object' } }, { status: 200 });
    }
    if (body.id === undefined && SIDE_EFFECT_TOOLS.has(name) && !(name === 'bridge_control' && args.mode === undefined)) {
      return mcpJson({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Side-effecting tool calls require a JSON-RPC id' } }, { status: 400 });
    }
    const requiredScope = Object.hasOwn(TOOL_REQUIRED_SCOPE, name) ? TOOL_REQUIRED_SCOPE[name] : null;
    if (requiredScope && !hasRequiredScope(auth.scope, requiredScope)) {
      await doState.recordSecurityEvent?.('scope_denied', 'mcp', { required_scope: requiredScope, operation: name });
      return mcpJson({
        jsonrpc: '2.0',
        id: body.id ?? null,
        error: { code: -32001, message: `Insufficient scope: requires ${requiredScope}` },
      }, {
        status: 403,
        headers: {
          'www-authenticate': buildWwwAuthenticateHeader(env.OAUTH_ISSUER || url.origin, { error: 'insufficient_scope', scope: requiredScope }),
        },
      });
    }
    const loadProjectBrief = async ({ includeChat = true, chatLimit = 10 } = {}) => {
      let trimmedStatus = null;
      if (typeof doState.status === 'function') {
        try {
          const rawStatus = await doState.status();
          if (rawStatus && typeof rawStatus === 'object') {
            trimmedStatus = {
              control_mode: rawStatus.control_mode ?? null,
              daemons_connected: rawStatus.daemons_connected ?? null,
              jobs: rawStatus.jobs ?? null,
              dead_letter: rawStatus.dead_letter ?? null,
            };
          }
        } catch { trimmedStatus = null; }
      }
      let recentChat = null;
      if (includeChat && hasRequiredScope(auth.scope, 'mcp:private')) {
        try {
          const fetched = await callBridgeState(env, `/chat/sync?limit=${chatLimit}`, {}, request, boundWs);
          if (fetched != null) recentChat = fetched;
        } catch { recentChat = null; }
      }
      return buildProjectBrief({
        origin: url.origin,
        workerVersion: workerVersionMetadata(env),
        doStatus: trimmedStatus,
        recentChat,
      });
    };
    let value;
    try {
      if (name === 'bridge_status') {
        value = await doState.status();
        // N148: read-only scope gets trimmed status, not full dashboard.
        if (!hasRequiredScope(auth.scope, 'mcp:write') && !hasRequiredScope(auth.scope, 'bridge:control')) {
          value = { control_mode: value.control_mode, jobs: value.jobs, dead_letter: value.dead_letter, daemons_connected: value.daemons_connected };
        }
        const workerVersion = workerVersionMetadata(env);
        if (workerVersion) value.worker_version = workerVersion;
        // Direct-first agent mesh routing: names/booleans only, UNPROVEN,
        // gates exact-'1' default-off (src/agent-mesh-routing.mjs).
        value.agent_mesh_routing = agentMeshRoutingStatus(env);
        value.public_reach = publicReachStatus(env); // names/counts only, gate exact-'1' default-off
      }
      else if (name === 'bridge_capabilities') {
        if (args.text !== undefined && typeof args.text !== 'string') throw new Error('text must be a string');
        if (args.mode !== undefined && typeof args.mode !== 'string') throw new Error('mode must be a string');
        value = { summary: capabilitySummary(), plan: planUniversalRoute({ request: { text: args.text ?? '', mode: args.mode ?? '', media: Array.isArray(args.media) ? args.media : [], links: Array.isArray(args.links) ? args.links : [], tools: Array.isArray(args.tools) ? args.tools : [] }, env, namedAgent: args.named_agent ?? null }),
          ecosystem: allToAllSummary(env), agent_mesh_routing: agentMeshRoutingStatus(env) };
      }
      else if (name === 'bridge_project_brief') {
        if (args.include_chat !== undefined && typeof args.include_chat !== 'boolean') throw new Error('include_chat must be a boolean');
        if (args.chat_limit !== undefined && (!Number.isInteger(args.chat_limit) || args.chat_limit < 1 || args.chat_limit > 25)) throw new Error('chat_limit must be an integer from 1 to 25');
        value = await loadProjectBrief({ includeChat: args.include_chat !== false, chatLimit: args.chat_limit ?? 10 });
      }
      else if (name === 'bridge_public_reach') value = await runPublicReachTool(args, env);
      else if (name === 'bridge_email_route') value = await doState.routeEmail() ?? { error: 'providers unavailable' };
      else if (name === 'bridge_email_release') {
        if (typeof args.lease_id !== 'string' || !args.lease_id.trim()) throw new Error('lease_id is required');
        if (args.ok !== undefined && typeof args.ok !== 'boolean') throw new Error('ok must be boolean');
        if (args.message_id !== undefined && typeof args.message_id !== 'string') throw new Error('message_id must be a string');
        if (args.rate_limited !== undefined && typeof args.rate_limited !== 'boolean') throw new Error('rate_limited must be boolean');
        value = await doState.releaseEmail(args.lease_id, { ok: args.ok ?? true, messageId: args.message_id ?? null, rateLimited: Boolean(args.rate_limited) });
        if (!value.released) value = { error: 'Lease not found or already released' };
      } else if (name === 'bridge_job_status' || name === 'bridge_job_result') {
        const lookupKey = args.idempotency_key ?? args.job_id ?? args.id;
        if (typeof lookupKey !== 'string' || !lookupKey) throw new Error('idempotency_key is required');
        const found = await doState.jobStatus(lookupKey);
        value = addMuseHandoffMetadata(found ? sanitizePublicJob(found, envSecrets(env)) : { error: 'Job not found' });
      } else if (name === 'bridge_jobs_list') {
        const VALID_JOB_ST = ['queued', 'running', 'retry_wait', 'blocked', 'succeeded', 'dead_letter'];
        if (args.status !== undefined && !VALID_JOB_ST.includes(args.status)) throw new Error('invalid status');
        if (args.provider !== undefined && typeof args.provider !== 'string') throw new Error('provider must be a string');
        if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100)) throw new Error('limit must be 1..100');
        if (args.offset !== undefined && (!Number.isInteger(args.offset) || args.offset < 0)) throw new Error('offset must be >= 0');
        const secrets = envSecrets(env);
        const listed = await doState.listJobs({ status: args.status ?? null, provider: args.provider ?? null, limit: args.limit ?? 50, offset: args.offset ?? 0 });
        value = Array.isArray(listed)
          ? { jobs: listed.map(j => sanitizePublicJob(j, secrets)), total: listed.length, limit: args.limit ?? 50, offset: args.offset ?? 0, has_more: false }
          : { ...listed, jobs: (listed?.jobs ?? []).map(j => sanitizePublicJob(j, secrets)) };
      } else if (name === 'bridge_audit_list') {
        if (args.event_type !== undefined && typeof args.event_type !== 'string') throw new Error('event_type must be a string');
        if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100)) throw new Error('limit must be 1..100');
        if (args.offset !== undefined && (!Number.isInteger(args.offset) || args.offset < 0)) throw new Error('offset must be >= 0');
        value = typeof doState.listAudits !== 'function'
          ? { audits: [], total: 0, limit: args.limit ?? 50, offset: args.offset ?? 0, has_more: false }
          : redactPublicValue(await doState.listAudits({ eventType: args.event_type ?? null, limit: args.limit ?? 50, offset: args.offset ?? 0 }), envSecrets(env));
      } else if (name === 'bridge_telegram_user_analytics') {
        if (args.activity_status !== undefined && typeof args.activity_status !== 'string') throw new Error('activity_status must be a string');
        if (args.topic !== undefined && typeof args.topic !== 'string') throw new Error('topic must be a string');
        if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50)) throw new Error('limit must be an integer from 1 to 50');
        const query = new URLSearchParams();
        if (args.activity_status) query.set('activity_status', args.activity_status);
        if (args.limit !== undefined) query.set('limit', String(args.limit));
        if (args.topic) query.set('topic', args.topic);
        value = await callBridgeState(env, `/analytics/users${query.size ? `?${query}` : ''}`, {}, request, boundWs);
      } else if (name === 'bridge_telegram_user_profile') {
        if (typeof args.user_id !== 'string' || !args.user_id.trim()) throw new Error('user_id is required');
        value = await callBridgeState(env, `/analytics/users/${encodeURIComponent(args.user_id.trim())}`, {}, request, boundWs);
      } else if (name === 'bridge_client_report') {
        if (args.user_id !== undefined && (typeof args.user_id !== 'string' || !args.user_id.trim())) throw new Error('user_id must be a non-empty string');
        if (args.activity_status !== undefined && typeof args.activity_status !== 'string') throw new Error('activity_status must be a string');
        if (args.topic !== undefined && typeof args.topic !== 'string') throw new Error('topic must be a string');
        if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50)) throw new Error('limit must be an integer from 1 to 50');
        if (args.include_svg !== undefined && typeof args.include_svg !== 'boolean') throw new Error('include_svg must be a boolean');
        let raw;
        if (args.user_id) {
          raw = await callBridgeState(env, `/analytics/users/${encodeURIComponent(args.user_id.trim())}`, {}, request, boundWs);
        } else {
          const query = new URLSearchParams();
          if (args.activity_status) query.set('activity_status', args.activity_status);
          if (args.limit !== undefined) query.set('limit', String(args.limit));
          if (args.topic) query.set('topic', args.topic);
          raw = await callBridgeState(env, `/analytics/users${query.size ? `?${query}` : ''}`, {}, request, boundWs);
        }
        if (raw && !Array.isArray(raw) && raw.error) throw new Error(raw.error);
        const rows = Array.isArray(raw) ? raw : (Array.isArray(raw?.users) ? raw.users : (raw && typeof raw === 'object' ? [raw] : []));
        const report = renderClientAnalyticsReport(rows);
        const { svg_chart: svgMarkup, ...reportWithoutSvg } = report;
        const baseReport = args.include_svg === false ? reportWithoutSvg : { ...reportWithoutSvg, svg_chart: svgMarkup };
        value = args.user_id && rows[0]
          ? { ...baseReport, scope: 'single_user', user: { user_id: rows[0].user_id ?? args.user_id.trim(), display_name: rows[0].display_name ?? null, handle_masked: rows[0].handle_masked ?? null, phone_number: rows[0].phone_number ?? null, activity_status: rows[0].activity_status ?? 'dormant' }, recommended_model: recommendModelForUser(rows[0], report.category_breakdown_pct) }
          : { ...baseReport, scope: 'cohort' };
      } else if (name === 'bridge_user_preferences') {
        const query = new URLSearchParams();
        if (args.user_id !== undefined) {
          if (typeof args.user_id !== 'string' || !args.user_id.trim()) throw new Error('user_id must be a non-empty string');
          query.set('user_id', args.user_id.trim());
        }
        value = await callBridgeState(env, `/analytics/preferences${query.size ? `?${query}` : ''}`, {}, request, boundWs);
      } else if (name === 'bridge_user_recommendations') {
        const query = new URLSearchParams();
        if (args.user_id !== undefined) {
          if (typeof args.user_id !== 'string' || !args.user_id.trim()) throw new Error('user_id must be a non-empty string');
          query.set('user_id', args.user_id.trim());
        }
        if (args.limit !== undefined) {
          if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50) throw new Error('limit must be an integer from 1 to 50');
          query.set('limit', String(args.limit));
        }
        value = await callBridgeState(env, `/analytics/recommendations${query.size ? `?${query}` : ''}`, {}, request, boundWs);
      } else if (name === 'bridge_record_feedback') {
        const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
        if (args.user_id !== undefined && (typeof args.user_id !== 'string' || !args.user_id.trim())) throw new Error('user_id must be a non-empty string');
        if (!args.feedback && !args.mute && !args.preferences) throw new Error('feedback, mute, or preferences is required');
        if ((args.feedback !== undefined && !isObj(args.feedback)) || (args.mute !== undefined && !isObj(args.mute)) || (args.preferences !== undefined && !isObj(args.preferences))) throw new Error('feedback, mute, and preferences must be objects');
        value = await callBridgeState(env, '/analytics/preferences', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) }, request, boundWs);
      } else if (name === 'bridge_chat_read') {
        if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100)) throw new Error('limit must be an integer from 1 to 100');
        if (args.since_seq !== undefined && (!Number.isInteger(args.since_seq) || args.since_seq < 0)) throw new Error('since_seq must be an integer >= 0');
        if (args.topic !== undefined && typeof args.topic !== 'string') throw new Error('topic must be a string');
        const query = new URLSearchParams();
        if (args.limit !== undefined) query.set('limit', String(args.limit));
        if (args.since_seq !== undefined) query.set('since_seq', String(args.since_seq));
        if (args.topic !== undefined && args.topic.trim()) query.set('topic', args.topic.trim());
        value = await callBridgeState(env, '/chat/sync' + (query.size ? '?' + query : ''), {}, request, boundWs);
      } else if (name === 'bridge_chat_post') {
        if (typeof args.message !== 'string' || !args.message.trim()) throw new Error('message must be a non-empty string');
        const VALID_CHAT_STATUSES = ['open', 'discuss', 'propose', 'agree', 'fixed', 'resolved'];
        if (args.status !== undefined && (typeof args.status !== 'string' || !VALID_CHAT_STATUSES.includes(args.status.trim()))) throw new Error(`status must be one of: ${VALID_CHAT_STATUSES.join(', ')}`);
        if (args.topic !== undefined && typeof args.topic !== 'string') throw new Error('topic must be a string');
        // OAuth writers record oauth:<client_id>; shared-secret writers use KNOWN_CHAT_HARNESSES allowlist.
        const claimedHarness = (typeof args.harness === 'string' && args.harness.trim()) ? args.harness.trim().toLowerCase() : '';
        const harness = auth.method === 'oauth' && auth.client_id
          ? `oauth:${String(auth.client_id).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 56)}`
          : (KNOWN_CHAT_HARNESSES.has(claimedHarness) ? claimedHarness : 'mcp-client');
        value = await callBridgeState(env, '/chat/sync', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ harness, message: args.message.trim(), ...(args.topic ? { topic: String(args.topic).trim() } : {}), ...(args.status ? { status: String(args.status).trim() } : {}) }) }, request, boundWs);
      } else if (name === 'bridge_control') {
        if (args.mode !== undefined && (typeof args.mode !== 'string' || !['RUNNING', 'PAUSED', 'STOPPED'].includes(args.mode))) throw new Error('mode must be RUNNING, PAUSED, or STOPPED');
        value = args.mode !== undefined ? await doState.setControlMode(args.mode) : { mode: await doState.controlMode() };
      } else if (name === 'search') {
        if (typeof args.query !== 'string') throw new Error('query must be a string');
        const q = args.query.trim().toLowerCase();
        const matches = [];
        if (!q || /\b(brief|project|sync|version|architecture|chatgpt|overview|status|latest)\b/i.test(q)) {
          matches.push({
            id: 'project-brief',
            title: 'AI-Agent-Bridge v3.22.0 Live Project Brief & Sync Guide',
            url: `${url.origin}/project-brief.json`,
          });
        }
        for (let page = 0; page < 1 && matches.length < 20; page += 1) { // N148 scan <=50
          const listed = await doState.listJobs({ limit: 50, offset: page * 50 });
          const rawJobs = Array.isArray(listed) ? listed : (listed?.jobs ?? []);
          const secrets = envSecrets(env);
          const jobs = rawJobs.map(j => sanitizePublicJob(j, secrets));
          for (const j of jobs) {
            if (!q || `${j.idempotency_key} ${j.status} ${j.provider ?? ''} ${j.target_agent ?? ''} ${j.error ?? ''}`.toLowerCase().includes(q)) {
              matches.push({
                id: j.idempotency_key,
                title: `${j.idempotency_key} [${j.status}] (${j.provider || j.target_agent || 'auto'})`,
                url: `${url.origin}/mcp?job=${encodeURIComponent(j.idempotency_key)}`,
              });
              if (matches.length >= 20) break;
            }
          }
          if (Array.isArray(listed) || !listed?.has_more || rawJobs.length === 0) break;
        }
        value = { results: matches };
      } else if (name === 'fetch') {
        if (typeof args.id !== 'string' || !args.id) throw new Error('id is required');
        if (args.id === 'project-brief') {
          const brief = await loadProjectBrief({ includeChat: true, chatLimit: 10 });
          value = {
            id: 'project-brief',
            title: 'AI-Agent-Bridge v3.22.0 Live Project Brief & Sync Guide',
            text: JSON.stringify(brief, null, 2),
            url: `${url.origin}/project-brief.json`,
            metadata: { release: CURRENT_RELEASE, type: 'project_brief' },
          };
        } else {
          const job = sanitizePublicJob(await doState.jobStatus(args.id), envSecrets(env));
          if (!job) value = { error: 'Job not found' };
          else {
            value = {
              id: job.idempotency_key,
              title: `${job.idempotency_key} [${job.status}]`,
              text: JSON.stringify(job, null, 2),
              url: `${url.origin}/mcp?job=${encodeURIComponent(job.idempotency_key)}`,
              metadata: { status: job.status, provider: job.provider, execution_plane: job.execution_plane },
            };
          }
        }
      } else if (name === 'bridge_dispatch') {
        if (typeof args.idempotency_key !== 'string' || !args.idempotency_key.trim()) throw new Error('idempotency_key is required');
        if (args.fallback !== undefined && typeof args.fallback !== 'boolean') throw new Error('fallback must be a boolean');
        if (args.approval_id !== undefined && typeof args.approval_id !== 'string') throw new Error('approval_id must be a string');
        const rawTask = args.task ?? args.prompt;
        validateTaskSize(rawTask);
        const mode = resolveValidMode(args.mode, extractCommandPrefix(rawTask));
        const replyTarget = validateReplyTarget(args.reply_target);
        const requestedAgent = args.target_agent ?? args.provider;
        const targetAgent = validateTargetAgent(requestedAgent);
        const fallback = Boolean(args.fallback);
        const decision = {
          mode,
          source: 'mcp',
          task: rawTask,
          fallback,
          ...(targetAgent ? { target_agent: targetAgent } : {}),
          ...(replyTarget ? { reply_target: replyTarget } : {}),
          ...(typeof args.approval_id === 'string' && args.approval_id ? { approval_id: args.approval_id } : {}),
        };
        value = await doState.dispatchEvent(
          args.idempotency_key.trim(),
          'mcp',
          { task: rawTask, fallback, ...(targetAgent ? { target_agent: targetAgent } : {}), ...(replyTarget ? { reply_target: replyTarget } : {}), ...(args.approval_id ? { approval_id: args.approval_id } : {}) },
          decision,
        );
        if (value?.blocked) value = { error: value.reason === 'approval_required' || value.reason === 'approval_invalid' ? 'HITL approval required or invalid' : 'Bridge control mode is STOPPED', status: value.status, reason: value.reason };
        else if (value?.queue_full) value = { error: 'QUEUE_FULL', queue_depth: value.queue_depth, max_queued: value.max_queued, retry_after_sec: 30 };
        else {
          const pending = scheduleCloudExecutionIfEligible({ env, ctx, state, key: args.idempotency_key.trim(), decision, dispatchResult: value });
          if (!ctx?.waitUntil) await pending;
        }
      } else {
        return mcpJson({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'Unknown tool' } }, { status: 200 });
      }
    } catch (error) {
      value = { error: redactSensitiveText(String(error?.message || 'error'), envSecrets(env), 300) }; // N148
    }
    result = { content: [{ type: 'text', text: JSON.stringify(value) }], isError: Boolean(value?.error || value?.conflict) };
  } else {
    return mcpJson({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } }, { status: 200 });
  }
  if (body.id === undefined) return new Response(null, { status: 202, headers: MCP_CORS_HEADERS });
  return mcpJson({ jsonrpc: '2.0', id: body.id, result });
}
