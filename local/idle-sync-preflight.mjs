import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

export const AGENTS = Object.freeze(['codex', 'antigravity', 'goose']);

// This checks named-agent availability only, not peer delivery, isolation or
// persistent idle-session wakeup. Never substitute a provider for a named CLI.
export async function runIdleSyncPreflight(runNamed, nonceFactory = randomUUID) {
  const agents = {};
  for (const agent of AGENTS) {
    const expected = 'IDLE_SYNC_PREFLIGHT:' + agent + ':' + nonceFactory();
    try {
      const result = await runNamed(agent, 'Return exactly this synthetic text, with no tools or other actions: ' + expected);
      const reason = result?.status === 'blocked' ? 'PROVIDER_BLOCKED'
        : result?.status !== 'succeeded' ? 'PROVIDER_UNAVAILABLE'
        : result.provider !== agent ? 'IDENTITY_MISMATCH'
        : typeof result.output !== 'string' || result.output.trim() !== expected ? 'OUTPUT_MISMATCH'
        : null;
      agents[agent] = reason ? { status: 'BLOCKED', reason } : { status: 'RESPONDED' };
    } catch {
      // Provider errors may contain credentials. Emit only a stable code.
      agents[agent] = { status: 'BLOCKED', reason: 'PROVIDER_ERROR' };
    }
  }
  const directions = AGENTS.flatMap(from => AGENTS.filter(to => to !== from).map(to => ({
    from, to,
    status: agents[from].status === 'RESPONDED' && agents[to].status === 'RESPONDED'
      ? 'READY_FOR_LIVE_TEST' : 'BLOCKED',
  })));
  return { agents, directions, liveVerified: 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // Process-only, never modify configuration. Preserve the existing router
  // guard against unsandboxed Antigravity execution.
  process.env.BRIDGE_ALLOW_WRITE = '0';
  const { routeLocalTask } = await import('./bridge-router.mjs');
  const result = await runIdleSyncPreflight((provider, task) =>
    routeLocalTask(task, { provider, mode: 'ask', overallTimeoutMs: 60_000 }));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.directions.some(row => row.status === 'BLOCKED') ? 2 : 0;
}
