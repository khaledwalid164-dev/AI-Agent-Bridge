const DEFAULT_GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-3.1-flash-lite', 'gemini-2.0-flash'];

export async function executeAntigravityCloud({ prompt, mode = 'router', model = null, models = null, env = {}, fetchImpl = fetch }) {
  if (!env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not configured for antigravity-cloud');
  }
  const startedAt = Date.now();
  const candidates = [...new Set((models ?? [model, env.ANTIGRAVITY_MODEL, env.GEMINI_MODEL, ...DEFAULT_GEMINI_MODELS]).filter(Boolean))];
  const errors = [];

  for (const candidate of candidates) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidate)}:generateContent`;
      const resp = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': env.GEMINI_API_KEY,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: `You are Antigravity Cloud Engine (mode=${mode}). Execute the user request directly, accurately, and concisely. Follow formatting instructions literally and do not recite system rules.` }],
          },
          contents: [{ parts: [{ text: String(prompt) }] }],
        }),
        signal: AbortSignal.timeout(25_000),
      });
      if (!resp.ok) {
        const bodyErr = await resp.text().catch(() => '');
        errors.push(`${candidate}: HTTP ${resp.status} ${bodyErr.slice(0, 180)}`.trim());
        continue;
      }
      const data = await resp.json();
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
      errors.push(`${candidate}: ${err?.message ?? err}`);
    }
  }
  throw new Error(`Antigravity cloud execution failed: ${errors.join(' | ')}`);
}

export async function dispatchGitHubCloudRunner({ job, leaseToken = 0, env = {}, fetchImpl = fetch }) {
  if (!env.GITHUB_DISPATCH_TOKEN || !env.GITHUB_REPO) {
    throw new Error('GITHUB_DISPATCH_TOKEN and GITHUB_REPO are required for cloud runner dispatch');
  }
  const startedAt = Date.now();
  const resp = await fetchImpl(`https://api.github.com/repos/${env.GITHUB_REPO}/dispatches`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'ai-agent-bridge-worker',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      event_type: 'bridge_cloud_job',
      client_payload: {
        idempotency_key: job.idempotency_key,
        lease_token: leaseToken,
        mode: job.mode || 'router',
        target_agent: job.target_agent || 'antigravity-runner',
        task: job.task,
      },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) {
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
    if (request.method === 'GET' && url.pathname === '/.well-known/agent-card.json') {
      return Response.json({
        name: 'Antigravity-Standalone-Node',
        description: 'Zero-dependency A2A v1.0 & MCP Streamable HTTP Antigravity engine.',
        version: '1.0.0',
        supportedInterfaces: [{ url: `${url.origin}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
        capabilities: { streaming: false, pushNotifications: false, extensions: [] },
        defaultInputModes: ['application/json', 'text/plain'],
        defaultOutputModes: ['application/json', 'text/plain'],
        skills: [{ id: 'execute', name: 'Execute Prompt', description: 'Headless Antigravity cloud execution.', tags: ['antigravity', 'a2a'] }],
      });
    }
    if (request.method === 'POST' && (url.pathname === '/a2a' || url.pathname === '/mcp')) {
      const body = await request.json().catch(() => null);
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
        const prompt = body.params?.arguments?.prompt ?? body.params?.task ?? body.params?.message?.parts?.map(p => p.text ?? '').join('\n') ?? '';
        if (!prompt.trim()) {
          return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'prompt is required' } }, { status: 400 });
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
