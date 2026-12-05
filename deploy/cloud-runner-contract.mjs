// Validate credentials before installers or fetch construct HTTP headers. Never echo values.
export function validateRunnerEnvironment(env) {
  const target = env.TARGET_AGENT || 'gemini';
  if (!['goose', 'gemini', 'github-runner', 'antigravity-runner', 'chemeng-cloud'].includes(target)) throw new Error('Unsupported cloud runner target');
  if (!env.TASK_TEXT?.trim()) throw new Error('Task text is required');
  if (Buffer.byteLength(env.TASK_TEXT) > 32768) throw new Error('Task exceeds 32 KiB');
  if (env.GITHUB_EVENT_NAME === 'repository_dispatch') {
    if (!env.BRIDGE_SECRET || !/^[A-Za-z0-9._~+\/-]+=*$/.test(env.BRIDGE_SECRET)) {
      throw new Error('CF_WEBHOOK_SHARED_SECRET must contain a valid ASCII bearer credential; securely rebind the Actions secret from the vault');
    }
    if (!env.JOB_KEY?.trim() || !Number.isSafeInteger(Number(env.LEASE_TOKEN)) || Number(env.LEASE_TOKEN) < 1) throw new Error('Bridge job key or positive lease token is missing');
  }
  if (target !== 'chemeng-cloud' && (!env.GEMINI_API_KEY || !/^[\x21-\x7e]+$/.test(env.GEMINI_API_KEY))) throw new Error('GEMINI_API_KEY is missing or invalid in Actions Secrets');
  return { target, bridgeJob: env.GITHUB_EVENT_NAME === 'repository_dispatch' };
}

async function postBridgeJob(route, body, { secret, request = fetch, endpoint = 'https://ai-agent-bridge.khaledwalid164.workers.dev' } = {}) {
  const base = new URL(endpoint);
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('BRIDGE_WORKER_URL must be an HTTPS origin');
  }
  const response = await request(new URL(route, base).href, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Bridge ${route === '/jobs/complete' ? 'completion' : 'heartbeat'} HTTP ${response.status}`);
  return response.json();
}

export async function postBridgeHeartbeat(body, options) {
  return postBridgeJob('/jobs/heartbeat', body, options);
}

export async function postBridgeResult(body, options) {
  const result = await postBridgeJob('/jobs/complete', body, options);
  if (result.updated !== true) throw new Error('Bridge rejected job completion; no success acknowledged');
  return result;
}
