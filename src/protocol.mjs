export const limits = Object.freeze({
  rounds: 3,
  childrenPerRoot: 4,
  deliveryAttempts: 3,
  bytes: 32768,
});

const transitions = {
  PENDING: ['ACKNOWLEDGED', 'WAITING_FOR_APPROVAL', 'BLOCKED', 'FAILED', 'CANCELLED'],
  ACKNOWLEDGED: ['IN_PROGRESS', 'WAITING_FOR_APPROVAL', 'BLOCKED', 'FAILED', 'CANCELLED'],
  IN_PROGRESS: ['REVIEW', 'WAITING_FOR_APPROVAL', 'BLOCKED', 'FAILED', 'CANCELLED'],
  REVIEW: ['COMPLETED', 'IN_PROGRESS', 'WAITING_FOR_APPROVAL', 'BLOCKED', 'FAILED', 'CANCELLED'],
  WAITING_FOR_APPROVAL: ['ACKNOWLEDGED', 'IN_PROGRESS', 'REVIEW', 'BLOCKED', 'FAILED', 'CANCELLED'],
  BLOCKED: ['PENDING', 'FAILED', 'CANCELLED'],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

const agents = new Set(['owner', 'bridge', 'chatgpt', 'codex', 'instinct', 'gemini', 'antigravity', 'muse', 'dot']);
const types = new Set(['task', 'ack', 'result', 'review', 'handoff', 'error']);
const priorities = new Set(['low', 'normal', 'high']);
const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function parseEnvelope(raw) {
  if (typeof raw !== 'string' || new TextEncoder().encode(raw).byteLength > limits.bytes) {
    throw new TypeError('Task envelope exceeds the request size limit');
  }

  const envelope = JSON.parse(raw);
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || envelope.version !== 1) {
    throw new TypeError('Invalid task envelope version');
  }

  for (const field of ['messageId', 'taskId', 'correlationId']) {
    if (typeof envelope[field] !== 'string' || !id.test(envelope[field])) {
      throw new TypeError(`Invalid ${field}`);
    }
  }
  if (envelope.parentTaskId !== null && (typeof envelope.parentTaskId !== 'string' ||
      !id.test(envelope.parentTaskId) || envelope.parentTaskId === envelope.taskId)) {
    throw new TypeError('Invalid parent task ID');
  }
  if (!agents.has(envelope.sender) || !agents.has(envelope.recipient) ||
      !types.has(envelope.type) || !priorities.has(envelope.priority) ||
      !Object.hasOwn(transitions, envelope.status)) {
    throw new TypeError('Invalid routing or status fields');
  }
  if (typeof envelope.timestamp !== 'string' || !Number.isFinite(Date.parse(envelope.timestamp)) ||
      new Date(envelope.timestamp).toISOString() !== envelope.timestamp ||
      typeof envelope.objective !== 'string' || !envelope.objective.trim() ||
      typeof envelope.context !== 'string') {
    throw new TypeError('Invalid timestamp, objective, or context');
  }

  for (const field of ['authorizedActions', 'deliverables', 'approvalRequirements']) {
    if (!Array.isArray(envelope[field]) ||
        !envelope[field].every(value => typeof value === 'string' && value.trim())) {
      throw new TypeError(`Invalid ${field}`);
    }
  }
  if (!Number.isInteger(envelope.conversationRound) || envelope.conversationRound < 0 ||
      envelope.conversationRound > limits.rounds ||
      !Number.isInteger(envelope.retryCount) || envelope.retryCount < 0 ||
      envelope.retryCount >= limits.deliveryAttempts) {
    throw new TypeError('Collaboration or retry limit exceeded');
  }
  if (envelope.result !== null && typeof envelope.result !== 'string') {
    throw new TypeError('Invalid result');
  }
  if (envelope.error !== null && (!envelope.error || typeof envelope.error.code !== 'string' ||
      typeof envelope.error.message !== 'string')) {
    throw new TypeError('Invalid error information');
  }
  return envelope;
}

export const TERMINAL_STATUSES = Object.freeze(['COMPLETED', 'FAILED', 'CANCELLED']);

export function isTerminalStatus(status) {
  return TERMINAL_STATUSES.includes(String(status || '').toUpperCase());
}

export function assertTransition(current, next) {
  if (!Object.hasOwn(transitions, current) || !transitions[current].includes(next)) {
    throw new RangeError(`Invalid task transition from ${current} to ${next}`);
  }
}

export function assertWithinGrant(envelope, grant) {
  if (!envelope || !grant || !Array.isArray(grant.messageTypes) ||
      !Array.isArray(grant.recipients) || !Array.isArray(grant.actions) ||
      !Array.isArray(envelope.authorizedActions) || grant.agent !== envelope.sender ||
      grant.taskId !== envelope.taskId || grant.correlationId !== envelope.correlationId ||
      !grant.messageTypes.includes(envelope.type) || !grant.recipients.includes(envelope.recipient) ||
      !envelope.authorizedActions.every(action => grant.actions.includes(action))) {
    throw new Error('Task message exceeds the authenticated grant');
  }
}
