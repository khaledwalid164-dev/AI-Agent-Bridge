import { readBoundedTextBody, redactSensitiveText, timingSafeEqual } from './security.mjs';

const DEFAULT_GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemma-4-31b-it', 'gemini-3.1-flash-lite-preview', 'gemini-3-flash-preview'];
const ALLOWED_STANDALONE_MODES = new Set(['solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline', 'ask', 'review', 'code', 'ops', 'linear', 'research']);
const ALLOWED_STANDALONE_TOOLS = new Set(['antigravity_execute']);
const TOTAL_ADAPTER_BUDGET_MS = 25_000;

export async function executeAntigravityCloud({ prompt, messages = null, systemInstruction = null, mode = 'router', model = null, models = null, env = {}, fetchImpl = fetch }) {
  if (!env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not configured for antigravity-cloud');
  }
  const safeMode = ALLOWED_STANDALONE_MODES.has(String(mode || '').trim().toLowerCase())
    ? String(mode).trim().toLowerCase()
    : 'router';
  const startedAt = Date.now();
  // Track-C: F3 $0 model allowlist extended to the Gemini path — a
  // caller/env model outside DEFAULT_GEMINI_MODELS is never fetched
  // unless explicitly opted in via MESH_ALLOW_UNKNOWN_COST_MODELS.
  const optIn = String(env.MESH_ALLOW_UNKNOWN_COST_MODELS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  const candidates = [...new Set((models ?? [model, env.ANTIGRAVITY_MODEL, env.GEMINI_MODEL, ...DEFAULT_GEMINI_MODELS]).filter(Boolean).map(name => String(name).trim().toLowerCase()))]
    .filter(name => DEFAULT_GEMINI_MODELS.includes(name) || optIn.includes('*') || optIn.includes(name));
  if (!candidates.length) throw new Error('No allowlisted Gemini model configured (opt in via MESH_ALLOW_UNKNOWN_COST_MODELS)');
  const errors = [];

  for (const candidate of candidates) {
    const remainingMs = TOTAL_ADAPTER_BUDGET_MS - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      errors.push('total adapter wall-clock budget exceeded');
      break;
    }
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidate)}:generateContent`;
      const resp = await fetchImpl(url, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': env.GEMINI_API_KEY,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: typeof systemInstruction === 'string' && systemInstruction
              ? systemInstruction
              : `You are Antigravity Cloud Engine (mode=${safeMode}). Give a direct, helpful, accurate response in the user's language. Follow requested formatting and use clear, thoughtful reasoning without reciting rules.` }],
          },
          contents: Array.isArray(messages) && messages.length
            ? messages.filter(message => message && ['user', 'assistant'].includes(message.role)).map(message => ({ role: message.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(message.content ?? '') }] }))
            : [{ parts: [{ text: String(prompt ?? '') }] }],
          generationConfig: { maxOutputTokens: 4096, temperature: 0.3 },
        }),
        signal: AbortSignal.timeout(Math.min(25_000, remainingMs)),
      });
      if (!resp.ok) {
        errors.push(`${candidate}: HTTP ${resp.status}`);
        continue;
      }
      const data = JSON.parse(await readBoundedTextBody(resp, 262144)); // round5/6 upstream cap
      const output = (data?.candidates?.[0]?.content?.parts?.map(p => p.text ?? '').join('') ?? '').trim();
      if (!output) {
        errors.push(`${candidate}: empty candidate text`);
        continue;
      }
      return {
        provider: 'antigravity-cloud',
        model: candidate,
        executionPlane: 'cloudflare-edge',
        output,
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      errors.push(`${candidate}: ${redactSensitiveText(err?.message ?? err, [env.GEMINI_API_KEY])}`);
    }
  }
  throw new Error(`Antigravity cloud execution failed: ${errors.join(' | ')}`);
}

export async function dispatchGitHubCloudRunner({ job, leaseToken = 0, env = {}, fetchImpl = fetch }) {
  if (!env.GITHUB_DISPATCH_TOKEN || !env.GITHUB_REPO) {
    throw new Error('GITHUB_DISPATCH_TOKEN and GITHUB_REPO are required for cloud runner dispatch');
  }
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPO)) throw new Error('GITHUB_REPO must be owner/repository');
  if (!Number.isSafeInteger(leaseToken) || leaseToken < 1 || typeof job.idempotency_key !== 'string' || !job.idempotency_key.trim()) {
    throw new Error('GitHub runner requires a job key and positive lease token');
  }
  const target = job.target_agent || 'antigravity-runner';
  if (!['goose', 'gemini', 'github-runner', 'antigravity-runner', 'chemeng-cloud'].includes(target)) throw new Error('Unsupported GitHub runner target');
  if (typeof job.task !== 'string' || !job.task.trim() || new TextEncoder().encode(job.task).byteLength > 32768) {
    throw new Error('GitHub runner requires nonempty task text of at most 32 KiB');
  }
  const payload = {
    idempotency_key: job.idempotency_key,
    lease_token: leaseToken,
    mode: job.mode || 'router',
    target_agent: target,
    task: job.task,
  };
  if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > 65535) throw new Error('GitHub runner payload exceeds dispatch limit');
  const startedAt = Date.now();
  // Secret-scope reduction prep (deep-audit): repository_dispatch
  // requires a Contents:write-capable token; workflow_dispatch needs
  // only Actions:write (fine-grained). Opt-in via
  // GITHUB_DISPATCH_MODE=workflow_dispatch once Khaled issues the
  // narrower token (name GITHUB_DISPATCH_TOKEN unchanged); default
  // stays repository_dispatch so production behavior is unchanged.
  if (String(env.GITHUB_DISPATCH_MODE || '').trim().toLowerCase() === 'workflow_dispatch') {
    const wfResp = await fetchImpl(`https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/cloud-agent-runner.yml/dispatches`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'ai-agent-bridge-worker',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        ref: typeof env.GITHUB_DISPATCH_REF === 'string' && env.GITHUB_DISPATCH_REF.trim() ? env.GITHUB_DISPATCH_REF.trim() : 'main',
        inputs: {
          task: payload.task,
          target_agent: payload.target_agent,
          idempotency_key: payload.idempotency_key,
          lease_token: String(payload.lease_token),
          mode: payload.mode,
        },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (wfResp.status !== 204) {
      throw new Error(`GitHub workflow dispatch failed: HTTP ${wfResp.status}`);
    }
    return {
      provider: 'github-runner',
      executionPlane: 'github-cloud',
      asyncDispatched: true,
      dispatchMode: 'workflow_dispatch',
      latencyMs: Date.now() - startedAt,
    };
  }
  const resp = await fetchImpl(`https://api.github.com/repos/${env.GITHUB_REPO}/dispatches`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'ai-agent-bridge-worker',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      event_type: 'bridge_cloud_job',
      client_payload: payload,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (resp.status !== 204) {
    throw new Error(`GitHub dispatch failed: HTTP ${resp.status}`);
  }
  return {
    provider: 'github-runner',
    executionPlane: 'github-cloud',
    asyncDispatched: true,
    latencyMs: Date.now() - startedAt,
  };
}

export function createStandaloneMcpA2aHandler(env = {}) {
  return async function handleStandalone(request) {
    const url = new URL(request.url);
    if (request.method === 'GET' && (url.pathname === '/.well-known/agent-card.json' || url.pathname === '/.well-known/agent.json')) {
      return Response.json({
        name: 'Antigravity-Standalone-Node',
        description: 'Zero-dependency A2A v1.0 & MCP Streamable HTTP Antigravity engine.',
        version: '1.0.0',
        supportedInterfaces: [{ url: `${url.origin}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
        capabilities: { streaming: false, pushNotifications: false, extensions: [] },
        securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', description: 'Bearer token via ANTIGRAVITY_STANDALONE_TOKEN' } },
        securityRequirements: [{ bearerAuth: [] }],
        security: [{ bearerAuth: [] }],
        authentication: { schemes: ['bearer'] },
        defaultInputModes: ['application/json', 'text/plain'],
        defaultOutputModes: ['application/json', 'text/plain'],
        skills: [{ id: 'execute', name: 'Execute Prompt', description: 'Headless Antigravity cloud execution.', tags: ['antigravity', 'a2a'] }],
      });
    }
    if (request.method === 'POST' && (url.pathname === '/a2a' || url.pathname === '/mcp')) {
      // N147: standalone handler is auth-gated (fail closed).
      const expected = typeof env.ANTIGRAVITY_STANDALONE_TOKEN === 'string' ? env.ANTIGRAVITY_STANDALONE_TOKEN.trim() : '';
      const presented = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') || '')?.[1] || '';
      if (!expected || !timingSafeEqual(presented, expected)) return Response.json({ error: 'unauthorized' }, { status: 401 });
      let body = null;
      try { body = JSON.parse(await readBoundedTextBody(request, 65536) || 'null'); } catch (err) { if (err?.code === 'PAYLOAD_TOO_LARGE') return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload too large' } }, { status: 413 }); }
      if (!body || body.jsonrpc !== '2.0') {
        return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request' } }, { status: 400 });
      }
      if (body.method === 'initialize') {
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2026-07-28', capabilities: { tools: {} }, serverInfo: { name: 'antigravity-standalone', version: '1.0.0' } },
        });
      }
      if (body.method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [{ name: 'antigravity_execute', description: 'Run a prompt directly via Antigravity Cloud.', inputSchema: { type: 'object', properties: { prompt: { type: 'string' }, mode: { type: 'string' } }, required: ['prompt'], additionalProperties: false } }],
          },
        });
      }
      if (body.method === 'tasks/send' || body.method === 'message/send' || body.method === 'tools/call') {
        if (body.method === 'tools/call') {
          const toolName = body.params?.name;
          if (typeof toolName !== 'string' || !ALLOWED_STANDALONE_TOOLS.has(toolName)) {
            return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32602, message: 'Unknown or unsupported tool name' } }, { status: 400 });
          }
        }
        const parts = body.params?.message?.parts;
        const message = Array.isArray(parts) ? parts.map(part => typeof part?.text === 'string' ? part.text : '').join('\n') : '';
        const prompt = body.params?.arguments?.prompt ?? body.params?.task ?? message;
        if (typeof prompt !== 'string' || !prompt.trim() || new TextEncoder().encode(prompt).byteLength > 32768) {
          return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'A nonempty prompt of at most 32 KiB is required' } }, { status: 400 });
        }
        try {
          const out = await executeAntigravityCloud({ prompt, mode: body.params?.arguments?.mode || body.params?.mode || 'router', env });
          if (url.pathname === '/mcp') {
            return Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: out.output }], isError: false } });
          }
          return Response.json({ jsonrpc: '2.0', id: body.id, result: { status: { state: 'completed' }, output: out.output, model: out.model } });
        } catch (err) {
          return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: err.message } }, { status: 502 });
        }
      }
      return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32601, message: 'Method not found' } });
    }
    return new Response('Not found', { status: 404 });
  };
}
