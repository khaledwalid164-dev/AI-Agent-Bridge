import { classifyTaskRoute, executeLlmMeshCascade } from './llm-mesh.mjs';
import { scheduleCloudExecutionIfEligible as scheduleCloudExecution } from './mcp.mjs';
import { readBoundedTextBody, redactSensitiveText, timingSafeEqual } from './security.mjs';
import { envSecrets } from './reply-delivery.mjs';
import { verifyPurposeToken } from './scoped-tokens.mjs';
import { detectFalseSuccessOutput } from './output-classifier.mjs';
import { runWorkersAiGuarded } from './workers-ai-budget.mjs';

const json = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const bearer = request => {
  const auth = request.headers.get('authorization') || '';
  const m = /^Bearer\s+/i.exec(auth);
  if (!m) return '';
  const rest = auth.slice(m[0].length);
  if (rest) return /[\r\n]/.test(rest) ? rest.split(/[\r\n]/)[0] : rest;
  return m[0].length > 7 ? ' ' : '';
};
export async function handleOpenClawChatCompletions(request, env = {}, ctx = null, state = null) {
  if (request.method !== 'POST') return json({ error: { message: 'Method not allowed', type: 'invalid_request_error' } }, 405);
  const token = bearer(request);
  // N110 tightening (Instinct review): the daemon/internal shared
  // secret is never an external API credential. A dedicated
  // OPENCLAW_API_TOKEN, when configured, is the only accepted token;
  // otherwise the master token alone (existing clients), never dual.
  if (!verifyPurposeToken(env, 'openclaw', token).authorized) return json({ error: { message: 'Unauthorized', type: 'authentication_error' } }, 401);
  // N149: bound body/messages, role allowlist, mode allowlist.
  let raw;
  try { raw = await readBoundedTextBody(request, 65536); } catch (err) { if (err?.code === 'PAYLOAD_TOO_LARGE') return json({ error: { message: 'Payload too large', type: 'invalid_request_error' } }, 413); raw = ''; }
  let body;
  try { body = JSON.parse(raw || '{}'); } catch { return json({ error: { message: 'Invalid JSON', type: 'invalid_request_error' } }, 400); }
  if (!Array.isArray(body?.messages) || !body.messages.length || body.messages.length > 50 || body.messages.some(m => !m || !['system', 'developer', 'user', 'assistant'].includes(m.role) || typeof m.content !== 'string' || m.content.length > 8000)) return json({ error: { message: 'messages must be <=50 system/developer/user/assistant role/content objects (<=8000 chars each)', type: 'invalid_request_error' } }, 400);
  if (body.stream === true || body.tools !== undefined) return json({ error: { message: 'stream/tools not supported', type: 'invalid_request_error' } }, 400);
  if (body.mode !== undefined && !['solo','router','council','builder-reviewer','parallel-research','autonomous-pipeline'].includes(body.mode)) return json({ error: { message: 'invalid mode', type: 'invalid_request_error' } }, 400);
  const task = body.messages.map(m => `${m.role}: ${m.content}`).join('\n');
  const route = classifyTaskRoute(task);
  let result;
  try {
    result = await executeLlmMeshCascade({ task, mode: body.mode || 'router', messages: body.messages, env, preferredProviders: route.providers.filter(p => p !== 'workers-ai'), totalBudgetMs: 22_000 });
  } catch (error) {
    if (!env.AI?.run) return json({ error: { message: redactSensitiveText(error?.message || 'No provider available', envSecrets(env), 300), type: 'server_error' } }, 503);
    try {
      const doState = typeof state === 'function' ? state() : state;
      const guarded = await runWorkersAiGuarded({
        env,
        model: '@cf/meta/llama-3.1-8b-instruct',
        input: { messages: body.messages, max_tokens: 1024 },
        state: doState,
      });
      if (guarded.blocked) {
        const status = guarded.reason === 'workers_ai_daily_budget_exceeded' ? 429 : 503;
        return json({ error: { message: guarded.reason || 'Workers AI budget exceeded', type: status === 429 ? 'rate_limit_error' : 'server_error' } }, status);
      }
      const ai = guarded.result;
      if (ai?.success === false || ai?.errors?.length) throw new Error('Workers AI returned error envelope');
      result = { output: String(ai?.response || ai?.result?.response || ''), provider: 'workers-ai', model: '@cf/meta/llama-3.1-8b-instruct' };
    } catch (fallbackError) { return json({ error: { message: redactSensitiveText(fallbackError?.message || 'Workers AI failed', envSecrets(env), 300), type: 'server_error' } }, 503); }
  }
  if (!result || !String(result.output || '').trim()) return json({ error: { message: 'Provider returned empty completion', type: 'server_error' } }, 503);
  const strictInt = v => Number.isSafeInteger(v) && v >= 0;
  const outputText = String(result?.output || '');
  if (!outputText.trim() || detectFalseSuccessOutput(outputText, { mode: body.mode || 'router', expectedAgent: result.provider }).invalid) {
    return json({ error: { message: 'Provider returned invalid or empty output', type: 'server_error' } }, 503);
  }
  const hasRealUsage = result?.usage && typeof result.usage === 'object'
    && strictInt(result.usage.prompt_tokens) && strictInt(result.usage.completion_tokens);
  const usage = hasRealUsage
    ? {
        prompt_tokens: Number(result.usage.prompt_tokens),
        completion_tokens: Number(result.usage.completion_tokens),
        total_tokens: Number.isFinite(Number(result.usage.total_tokens))
          ? Number(result.usage.total_tokens)
          : Number(result.usage.prompt_tokens) + Number(result.usage.completion_tokens),
      }
    : undefined;
  const completion = { id: `chatcmpl-${crypto.randomUUID()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: result.model || result.provider || 'mesh', choices: [{ index: 0, message: { role: 'assistant', content: String(result.output || '') }, finish_reason: 'stop' }], ...(usage ? { usage } : {}) };
  return json(completion);
}

export async function handleOpenClawHookAgent(request, env = {}, ctx = null, state = null, scheduleCloudExecutionIfEligible = scheduleCloudExecution) {
  const configured = typeof env.OPENCLAW_HOOKS_TOKEN === 'string' ? env.OPENCLAW_HOOKS_TOKEN.trim() : '';
  if (!configured || !timingSafeEqual(bearer(request), configured)) return json({ error: 'unauthorized' }, 401);
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  const idempotencyKey = request.headers.get('Idempotency-Key')?.trim();
  if (!idempotencyKey || idempotencyKey.length > 200) return json({ error: 'valid Idempotency-Key required' }, 400);
  let rawHook;
  try { rawHook = await readBoundedTextBody(request, 65536); } catch (err) { if (err?.code === 'PAYLOAD_TOO_LARGE') return json({ error: 'payload_too_large' }, 413); rawHook = ''; }
  let body;
  try { body = JSON.parse(rawHook || '{}'); } catch { return json({ error: 'invalid_json' }, 400); }
  const task = typeof body?.message === 'string' ? body.message : typeof body?.task === 'string' ? body.task : '';
  if (!task.trim() || task.length > 20_000) return json({ error: 'message/task required' }, 400);
  const mode = /\b(research|investigate|sources)\b/i.test(task) ? 'parallel-research' : 'router';
  const accessor = typeof state === 'function' ? state() : state;
  if (!accessor || typeof accessor.dispatchEvent !== 'function') return json({ error: 'dispatch_unavailable' }, 503);
  try {
    const result = await accessor.dispatchEvent(`openclaw:${idempotencyKey}`, 'openclaw', { task, session_key: null }, { mode, task, target_agent: 'llm-mesh', fallback: true, allowRequestSessionKey: false, idempotency_key: idempotencyKey });
    if (result?.blocked || result?.status === 'blocked') return json({ error: 'blocked', idempotency_key: idempotencyKey }, 403);
    if (result?.queue_full || result?.status === 'queue_full') return json({ error: 'queue_full', idempotency_key: idempotencyKey }, 429);
    if (result?.conflict || result?.status === 'conflict') return json({ error: 'conflict', idempotency_key: idempotencyKey }, 409);
    if (!result || result.error || !(result.ok === true || result.accepted === true || result.job_id || result.id || typeof result.deduplicated === 'boolean' || ['queued','running','succeeded','blocked','dead_letter'].includes(String(result.status || '')))) return json({ error: 'dispatch_failed', idempotency_key: idempotencyKey }, 503);
    if (typeof scheduleCloudExecutionIfEligible === 'function') {
      const pending = scheduleCloudExecutionIfEligible({ env, ctx, state: () => accessor, key: `openclaw:${idempotencyKey}`, decision: { mode, task, target_agent: 'llm-mesh', fallback: true }, dispatchResult: result });
      if (ctx?.waitUntil) ctx.waitUntil(Promise.resolve(pending));
      else await Promise.resolve(pending);
    }
    return json({ ok: true, idempotency_key: idempotencyKey, mode, result: result ?? null }, 202);
  } catch (error) { return json({ error: redactSensitiveText(error?.message || 'dispatch_failed', envSecrets(env), 256) }, 503); }
}

export function normalizeOpenClawFrame(frame, seq = 0) {
  if (!frame || typeof frame !== 'object') throw new TypeError('frame must be an object');
  const type = ['req', 'res', 'event'].includes(frame.type) ? frame.type : 'event';
  return { type, seq: Number.isSafeInteger(seq) && seq >= 0 ? seq : 0, ...(typeof frame.id === 'string' ? { id: frame.id } : {}), ...(typeof frame.method === 'string' ? { method: frame.method } : {}), ...(Object.hasOwn(frame, 'payload') ? { payload: frame.payload } : {}), ...(Object.hasOwn(frame, 'result') ? { result: frame.result } : {}), ...(Object.hasOwn(frame, 'error') ? { error: frame.error } : {}), ...(typeof frame.event === 'string' ? { event: frame.event } : {}) };
}

export function parseSkillFrontmatterGating(markdown) {
  const allLines = String(markdown ?? '').split(/\r?\n/);
  const output = { name: '', description: '', requires: { bins: [], env: [] } };
  if (!/^---[ \t]*$/.test(allLines[0] ?? '')) return output;
  const endIdx = allLines.findIndex((l, idx) => idx > 0 && l === '---');
  if (endIdx === -1) return output;
  const lines = allLines.slice(1, endIdx);
  let section = '';
  let subsection = '';
  for (const line of lines) {
    const prop = /^\s{2}(bins|env):(?:\s*\[([^\]]*)\])?$/.exec(line.trimEnd());
    if (prop && section === 'requires') {
      subsection = prop[1];
      if (prop[2]) output.requires[subsection].push(...prop[2].split(',').map(v => v.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean));
      continue;
    }
    const itemMatch = /^\s{4}-(.*)$/.exec(line);
    if (itemMatch && section === 'requires' && subsection) {
      const hashIdx = itemMatch[1].indexOf('#');
      const cleaned = (hashIdx === -1 ? itemMatch[1] : itemMatch[1].slice(0, hashIdx)).trim();
      if (cleaned) {
        output.requires[subsection].push(cleaned.replace(/^['"]|['"]$/g, ''));
        continue;
      }
    }
    const field = /^(name|description|requires):(.*)$/.exec(line);
    if (field) {
      section = field[1]; subsection = '';
      if (field[1] === 'name' || field[1] === 'description') output[field[1]] = field[2].trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return output;
}
