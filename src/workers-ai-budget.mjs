// Workers AI $0 Free-Tier Daily Neuron Shield (AI-02).
// Cloudflare Workers AI Free Tier grants 10,000 neurons/UTC day.
// Soft cap at 8,500 neurons/day fails closed so $0 budget is never breached.

export const WORKERS_AI_FREE_DAILY_NEURONS = 10_000;
export const WORKERS_AI_DAILY_SOFT_CAP = 8_500;

const isolateDayCounters = new Map();
const envDayCounters = new WeakMap();
const mapDayQueues = new WeakMap();

function runSerialized(map, day, fn) {
  let queues = mapDayQueues.get(map);
  if (!queues) {
    queues = new Map();
    mapDayQueues.set(map, queues);
  }
  const prev = queues.get(day) ?? Promise.resolve();
  const task = prev.catch(() => {}).then(fn);
  queues.set(day, task);
  return task.finally(() => {
    if (queues.get(day) === task) queues.delete(day);
  });
}

export function utcDayKey(nowMs = Date.now()) {
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return new Date(ts).toISOString().slice(0, 10);
}

export function resolveWorkersAiSoftCap(env = {}) {
  const raw = Number(env?.WORKERS_AI_DAILY_NEURON_CAP);
  const parsed = Math.trunc(raw);
  if (Number.isFinite(raw) && parsed > 0) {
    return Math.min(WORKERS_AI_DAILY_SOFT_CAP, parsed);
  }
  return WORKERS_AI_DAILY_SOFT_CAP;
}

export function estimateWorkersAiNeurons(model = '', input = {}) {
  const name = String(model ?? '').toLowerCase();
  let base = 40;
  let charDivisor = 16;
  if (name.includes('120b')) {
    base = 300;
    charDivisor = 80;
  } else if (name.includes('flux')) {
    base = 380;
    charDivisor = 16;
  } else if (name.includes('70b')) {
    base = 240;
    charDivisor = 125;
  } else if (name.includes('32b') || name.includes('26b') || name.includes('17b') || name.includes('scout') || name.includes('llava')) {
    base = 160;
    charDivisor = 160;
  } else if (name.includes('whisper')) {
    base = 100;
    charDivisor = 16;
  } else if (name.includes('bge') || name.includes('embed')) {
    base = 20;
    charDivisor = 16;
  }

  let payloadChars = 0;
  if (typeof input === 'string') {
    payloadChars = input.length;
  } else if (input && typeof input === 'object') {
    if (typeof input.prompt === 'string') payloadChars += input.prompt.length;
    if (typeof input.text === 'string') payloadChars += input.text.length;
    if (Array.isArray(input.messages)) {
      for (const m of input.messages) {
        if (typeof m?.content === 'string') payloadChars += m.content.length;
      }
    }
    if (input.image?.byteLength) payloadChars += Math.ceil(input.image.byteLength / 64);
    if (input.audio?.length) payloadChars += Math.ceil(input.audio.length / 64);
  }
  const tokenUnits = Math.ceil(Math.max(0, payloadChars) / charDivisor);
  return Math.max(20, Math.min(2500, base + tokenUnits));
}

export function compactMessagesForWorkersAi(messages, maxChars = 6000) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const cap = Math.max(1, Math.trunc(Number(maxChars) || 6000));
  const valid = messages.filter(m => m && typeof m === 'object' && typeof m.content === 'string');
  if (valid.length === 0) return [];

  const sysIdx = valid.findIndex(m => m.role === 'system');
  let latestUserIdx = -1;
  for (let i = valid.length - 1; i >= 0; i -= 1) {
    if (valid[i].role === 'user' && i !== sysIdx) {
      latestUserIdx = i;
      break;
    }
  }

  let remaining = cap;
  let sysMsg = null;
  if (sysIdx !== -1) {
    const sysLimit = Math.min(1500, remaining);
    const content = valid[sysIdx].content.slice(0, sysLimit);
    sysMsg = { ...valid[sysIdx], content };
    remaining -= content.length;
  }

  let latestUserMsg = null;
  if (latestUserIdx !== -1 && remaining > 0) {
    const userLimit = Math.min(3000, remaining);
    const content = valid[latestUserIdx].content.slice(0, userLimit);
    latestUserMsg = { ...valid[latestUserIdx], content };
    remaining -= content.length;
  }

  const intervening = [];
  const upperIdx = latestUserIdx !== -1 ? latestUserIdx - 1 : valid.length - 1;
  for (let i = upperIdx; i >= 0 && remaining > 0; i -= 1) {
    if (i === sysIdx) continue;
    const msg = valid[i];
    if (msg.content.length <= remaining) {
      intervening.push(msg);
      remaining -= msg.content.length;
    } else if (intervening.length === 0 && msg.content.length > 0 && remaining >= 64) {
      intervening.push({ ...msg, content: msg.content.slice(0, remaining) });
      remaining = 0;
    }
  }
  intervening.reverse();

  const out = [];
  if (sysMsg) out.push(sysMsg);
  out.push(...intervening);
  if (latestUserMsg) out.push(latestUserMsg);
  return out;
}

function getBucketMap(env) {
  if (env && (typeof env === 'object' || typeof env === 'function')) {
    let map = envDayCounters.get(env);
    if (!map) {
      map = new Map();
      envDayCounters.set(env, map);
    }
    return map;
  }
  return isolateDayCounters;
}

function pruneOldDays(map, today) {
  if (map.size <= 4) return;
  for (const key of map.keys()) {
    if (key !== today) map.delete(key);
  }
}

export function getWorkersAiBudgetStatus({ env = {}, now = Date.now() } = {}) {
  const day = utcDayKey(now);
  const cap = resolveWorkersAiSoftCap(env);
  const map = getBucketMap(env);
  pruneOldDays(map, day);
  const used = Math.max(0, Number(map.get(day)) || 0);
  return {
    utc_day: day,
    used,
    cap,
    hard_limit: WORKERS_AI_FREE_DAILY_NEURONS,
    remaining: Math.max(0, cap - used),
    exceeded: used >= cap,
  };
}

export function secondsUntilNextUtcDay(now = Date.now()) {
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const nextMidnight = Date.UTC(
    new Date(ts).getUTCFullYear(),
    new Date(ts).getUTCMonth(),
    new Date(ts).getUTCDate() + 1,
    0, 0, 0, 0,
  );
  return Math.max(60, Math.ceil((nextMidnight - ts) / 1000));
}

export async function reserveWorkersAiNeurons({ env = {}, model = '', input = {}, neurons = null, state = null, now = Date.now() } = {}) {
  const day = utcDayKey(now);
  const cap = resolveWorkersAiSoftCap(env);
  const rawNeurons = Number(neurons);
  const parsedNeurons = Math.trunc(rawNeurons);
  const estimated = Number.isFinite(rawNeurons) && parsedNeurons > 0
    ? parsedNeurons
    : estimateWorkersAiNeurons(model, input);
  const map = getBucketMap(env);

  return runSerialized(map, day, async () => {
    pruneOldDays(map, day);
    let used = Math.max(0, Number(map.get(day)) || 0);

    if (env?.WORKERS_AI_ENABLED === '0' || !env?.AI || typeof env.AI.run !== 'function') {
      if (typeof state?.getWorkersAiUsage === 'function' && typeof state?.reserveWorkersAiUsage !== 'function') {
        const persisted = await Promise.resolve(state.getWorkersAiUsage(day)).catch(() => null);
        if (Number.isFinite(Number(persisted)) && Number(persisted) > used) {
          used = Math.trunc(Number(persisted));
        }
      }
      return {
        allowed: false,
        reason: env?.WORKERS_AI_ENABLED === '0' ? 'workers_ai_disabled' : 'workers_ai_unavailable',
        utc_day: day,
        used,
        estimated,
        cap,
        remaining: Math.max(0, cap - used),
      };
    }

    if (typeof state?.reserveWorkersAiUsage === 'function') {
      const rpc = await Promise.resolve(state.reserveWorkersAiUsage({ day, estimated, cap })).catch(() => null);
      if (rpc && typeof rpc.allowed === 'boolean') {
        const rpcUsed = Math.max(0, Math.trunc(Number(rpc.used) || 0));
        if (rpcUsed > used) map.set(day, rpcUsed);
        const remaining = Number.isFinite(Number(rpc.remaining))
          ? Math.max(0, Math.trunc(Number(rpc.remaining)))
          : Math.max(0, cap - rpcUsed);
        if (!rpc.allowed) {
          return {
            allowed: false,
            reason: rpc.reason || 'workers_ai_daily_budget_exceeded',
            utc_day: day,
            used: rpcUsed,
            estimated,
            cap,
            remaining,
            retry_after_sec: secondsUntilNextUtcDay(now),
          };
        }
        return {
          allowed: true,
          utc_day: day,
          used: rpcUsed,
          estimated,
          cap,
          remaining,
        };
      }
    }

    if (typeof state?.getWorkersAiUsage === 'function') {
      const persisted = await Promise.resolve(state.getWorkersAiUsage(day)).catch(() => null);
      if (Number.isFinite(Number(persisted)) && Number(persisted) > used) {
        used = Math.trunc(Number(persisted));
      }
    }

    if (used + estimated > cap) {
      return {
        allowed: false,
        reason: 'workers_ai_daily_budget_exceeded',
        utc_day: day,
        used,
        estimated,
        cap,
        remaining: Math.max(0, cap - used),
        retry_after_sec: secondsUntilNextUtcDay(now),
      };
    }

    const nextUsed = used + estimated;
    map.set(day, nextUsed);
    if (typeof state?.recordWorkersAiUsage === 'function') {
      await Promise.resolve(state.recordWorkersAiUsage({ day, estimated, total: nextUsed })).catch(() => {});
    }

    return {
      allowed: true,
      utc_day: day,
      used: nextUsed,
      estimated,
      cap,
      remaining: Math.max(0, cap - nextUsed),
    };
  });
}

async function checkWorkersAiBudgetAllowed({ env = {}, state = null, now = Date.now() } = {}) {
  const day = utcDayKey(now);
  const cap = resolveWorkersAiSoftCap(env);
  const map = getBucketMap(env);

  return runSerialized(map, day, async () => {
    pruneOldDays(map, day);
    let used = Math.max(0, Number(map.get(day)) || 0);
    if (typeof state?.getWorkersAiUsage === 'function') {
      const persisted = await Promise.resolve(state.getWorkersAiUsage(day)).catch(() => null);
      if (Number.isFinite(Number(persisted)) && Number(persisted) > used) {
        used = Math.trunc(Number(persisted));
      }
    }
    if (env?.WORKERS_AI_ENABLED === '0' || !env?.AI || typeof env.AI.run !== 'function') {
      return {
        allowed: false,
        reason: env?.WORKERS_AI_ENABLED === '0' ? 'workers_ai_disabled' : 'workers_ai_unavailable',
        utc_day: day,
        used,
        estimated: 0,
        cap,
        remaining: Math.max(0, cap - used),
      };
    }
    if (used >= cap) {
      return {
        allowed: false,
        reason: 'workers_ai_daily_budget_exceeded',
        utc_day: day,
        used,
        estimated: 0,
        cap,
        remaining: 0,
        retry_after_sec: secondsUntilNextUtcDay(now),
      };
    }
    return {
      allowed: true,
      utc_day: day,
      used,
      estimated: 0,
      cap,
      remaining: Math.max(0, cap - used),
    };
  });
}

export async function runWorkersAiGuarded({ env = {}, model, input, options = undefined, neurons = null, state = null, now = Date.now(), fallback = null, skipReservation = false } = {}) {
  const reservation = skipReservation === true
    ? await checkWorkersAiBudgetAllowed({ env, state, now })
    : await reserveWorkersAiNeurons({ env, model, input, neurons, state, now });
  if (!reservation.allowed) {
    if (typeof fallback === 'function') {
      const fb = await Promise.resolve(fallback({ reason: reservation.reason, budget: reservation }));
      return { ok: false, blocked: true, fallback_used: true, reason: reservation.reason, budget: reservation, fallback_result: fb };
    }
    return { ok: false, blocked: true, fallback_used: false, reason: reservation.reason, budget: reservation, result: null };
  }
  const result = options !== undefined
    ? await env.AI.run(model, input, options)
    : await env.AI.run(model, input);
  return { ok: true, blocked: false, budget: reservation, result };
}
