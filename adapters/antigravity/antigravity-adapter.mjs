/**
 * Cloudflare Worker AgentAdapter for Google Antigravity (AI-Agent-Bridge).
 *
 * Implements Codex's canonical AgentAdapter interface from src/providers.mjs:
 *   - status() -> Promise<{ available: boolean, reason?: string }>
 *   - start(assignment, signal) -> Promise<{ executionId: string, state?: string, output?: string }>
 *   - cancel(executionId, signal) -> Promise<void>
 *
 * Uses Web Fetch + Web Crypto (HMAC-SHA256) with Idempotency-Key, bounded
 * delegation metadata, SSRF-safe HTTPS URL enforcement, and non-terminal
 * state mapping. Fails closed when endpoint or credentials are unconfigured.
 */

const ALLOWED_SCHEMES = new Set(['https:']);
const BLOCKED_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '169.254.169.254']);

function validateEndpointUrl(rawUrl, allowedHosts = null) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('Antigravity endpoint URL is required');
  }
  const parsed = new URL(rawUrl);
  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    throw new Error('Antigravity endpoint must use HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Antigravity endpoint must not embed credentials');
  }
  const host = parsed.hostname.toLowerCase();
  if (BLOCKED_HOSTS.has(host) || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`Blocked internal Antigravity endpoint host: ${host}`);
  }
  if (allowedHosts && !allowedHosts.has(host)) {
    throw new Error(`Antigravity endpoint host '${host}' is not in ALLOWED_AGENT_HOSTS`);
  }
  return parsed.toString();
}

async function computeHmacSignature(secret, timestamp, nonce, rawBody) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const message = `${timestamp}.${nonce}.${rawBody}`;
  const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  const hex = Array.from(new Uint8Array(sigBuf))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
  return `sha256=${hex}`;
}

export function createAntigravityAdapter(env = {}) {
  const endpointUrl = (env.ANTIGRAVITY_BRIDGE_URL || '').trim();
  const authToken = (env.ANTIGRAVITY_BRIDGE_TOKEN || '').trim();
  const hmacSecret = (env.ANTIGRAVITY_HMAC_SECRET || '').trim();
  const allowedHosts = env.ALLOWED_AGENT_HOSTS
    ? new Set(String(env.ALLOWED_AGENT_HOSTS).split(',').map(h => h.trim().toLowerCase()).filter(Boolean))
    : null;

  async function postJsonRpc(method, params, signal) {
    const safeUrl = validateEndpointUrl(endpointUrl, allowedHosts);
    const bodyStr = JSON.stringify({
      jsonrpc: '2.0',
      id: crypto.randomUUID(),
      method,
      params,
    });

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (authToken) {
      headers.Authorization = `Bearer ${authToken}`;
    }
    if (hmacSecret) {
      const ts = Math.floor(Date.now() / 1000);
      const nonce = crypto.randomUUID().replace(/-/g, '');
      headers['X-Bridge-Timestamp'] = String(ts);
      headers['X-Bridge-Nonce'] = nonce;
      headers['X-Bridge-Signature'] = await computeHmacSignature(hmacSecret, ts, nonce, bodyStr);
    }

    const res = await fetch(safeUrl, {
      method: 'POST',
      headers,
      body: bodyStr,
      signal,
    });
    if (!res.ok) {
      throw new Error(`Antigravity node returned HTTP ${res.status}`);
    }
    const rpc = await res.json();
    if (rpc.error) {
      throw new Error(`Antigravity RPC error (${rpc.error.code}): ${rpc.error.message}`);
    }
    return rpc.result;
  }

  return Object.freeze({
    id: 'antigravity',

    async status() {
      if (!endpointUrl) {
        return {
          available: false,
          reason: 'ANTIGRAVITY_BRIDGE_URL is not configured',
        };
      }
      if (!authToken && !hmacSecret) {
        return {
          available: false,
          reason: 'ANTIGRAVITY_BRIDGE_TOKEN or ANTIGRAVITY_HMAC_SECRET is required',
        };
      }
      try {
        validateEndpointUrl(endpointUrl, allowedHosts);
        return { available: true };
      } catch (err) {
        return { available: false, reason: err.message };
      }
    },

    async start(assignment, signal) {
      if (!endpointUrl || (!authToken && !hmacSecret)) {
        throw new Error('Antigravity adapter is not configured with endpoint and credentials');
      }
      const taskId = String(assignment?.taskId || `agy-${crypto.randomUUID()}`);
      const chain = Array.isArray(assignment?.delegationChain) ? assignment.delegationChain : ['codex'];
      const result = await postJsonRpc(
        'message/send',
        {
          id: taskId,
          idempotency_key: assignment?.idempotencyKey || taskId,
          source_agent: assignment?.sender || 'codex',
          delegation_chain: chain,
          hop_count: chain.length,
          message: {
            role: 'user',
            parts: [{ type: 'text', text: String(assignment?.objective || '') }],
          },
        },
        signal,
      );
      return {
        executionId: result?.id || taskId,
        state: result?.status?.state || 'working',
        output: result?.output_text ?? null,
      };
    },

    async cancel(executionId, signal) {
      if (!executionId) {
        throw new Error('executionId is required to cancel an Antigravity execution');
      }
      await postJsonRpc('tasks/cancel', { id: String(executionId) }, signal);
    },
  });
}