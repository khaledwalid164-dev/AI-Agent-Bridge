/**
 * @typedef {object} AgentAdapter
 * @property {string} id
 * @property {() => Promise<{available: boolean, reason?: string}>} status
 * @property {(assignment: object, signal: AbortSignal) => Promise<{executionId: string}>} start
 * @property {(executionId: string, signal: AbortSignal) => Promise<void>} cancel
 */

function disabledAdapter(id, reason) {
  return Object.freeze({
    id,
    async status() {
      return { available: false, reason };
    },
    async start() {
      throw new Error(reason);
    },
    async cancel() {
      throw new Error(reason);
    },
  });
}

export const futureAdapters = Object.freeze({
  gemini: disabledAdapter('gemini', 'Gemini API project, credentials, and free-tier eligibility require verification'),
  antigravity: disabledAdapter('antigravity', 'Managed Antigravity API credentials and cost controls require verification'),
});
