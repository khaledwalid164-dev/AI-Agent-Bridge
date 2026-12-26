// Zero-dependency, browser- and Node.js-compatible (>= 24) Cloudflare Workers Free + DO SQLite
// $0 quota & binding estimator for AI agent workloads.

export const FREE_TIER_LIMITS = Object.freeze({
  requests: 100_000,
  rowsWritten: 100_000,
  rowsRead: 5_000_000,
  neurons: 10_000,
  bindings: 64,
});

// Core non-flag bindings reserved by a typical Bridge Worker (DOs, scoped tokens, webhook/channel keys).
const BASE_WORKER_BINDINGS = 20;

const KNOWN_PACKED_FLAGS = Object.freeze([
  'CLAUDE_CODE_ENABLED',
  'DOT_ENABLED',
  'DSH_ENABLED',
  'ENABLE_KILO_KEYLESS',
  'ENABLE_LLM7_KEYLESS',
  'ENABLE_OVHCLOUD_KEYLESS',
  'FREEFALL_ENABLED',
  'GEMINI_FILES_API_ENABLED',
  'GOOSE_ENABLED',
  'INSTINCT_ENABLED',
  'LOCAL_AGENT_EXEC_ENABLED',
  'MEDIA_GEN_ENABLED',
  'OPENBOT_ENABLED',
  'OPENCODE_ENABLED',
  'TELEGRAM_ALBUM_AGGREGATION',
  'TELEGRAM_ALBUM_ALL_MEDIA',
  'TELEGRAM_ALBUM_DO_BUFFER',
  'TELEGRAM_DURABLE_INBOX',
  'TELEGRAM_SUPERPOWER_ENABLED',
  'TELEGRAM_ALLOW_PUBLIC_USERS',
]);

function clampNumber(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function pct(used, limit) {
  if (limit <= 0) return 0;
  return Math.round((used / limit) * 1000) / 10;
}

function buildFeatureFlagsSnippet(count) {
  const packed = Object.create(null);
  const total = Math.max(0, Math.min(count, 40));
  for (let i = 0; i < total; i += 1) {
    const key = i < KNOWN_PACKED_FLAGS.length ? KNOWN_PACKED_FLAGS[i] : `FEATURE_FLAG_${i + 1}`;
    packed[key] = '1';
  }
  return JSON.stringify(packed, null, 2);
}

export function estimateFreeTierQuota(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const dailyUsers = clampNumber(src.dailyUsers, 50, 0, 1_000_000);
  const msgsPerUser = clampNumber(src.msgsPerUser, 10, 0, 10_000);
  const toolCallsPerMsg = clampNumber(src.toolCallsPerMsg, 2, 0, 50);
  const mediaMsgsPerUser = clampNumber(src.mediaMsgsPerUser, 1, 0, 1_000);
  const featureFlagsCount = clampNumber(src.featureFlagsCount, 20, 0, 200);

  const totalMessages = dailyUsers * msgsPerUser;
  const totalMedia = dailyUsers * mediaMsgsPerUser;
  const totalToolCalls = totalMessages * toolCallsPerMsg;

  // Conservative daily estimates assuming transactional dedupe + edge fast-paths + external $0 LLM mesh.
  const requests = Math.ceil(totalMessages * 1.15 + totalMedia * 2 + totalToolCalls * 0.25 + dailyUsers * 0.5);
  const rowsWritten = Math.ceil(totalMessages * 3 + totalMedia * 2 + totalToolCalls * 1.5);
  const rowsRead = Math.ceil(totalMessages * 12 + totalMedia * 8 + totalToolCalls * 5 + dailyUsers * 4);
  const neurons = Math.ceil(totalMessages * 8 + totalMedia * 35 + totalToolCalls * 4);

  // Unpacked individual flag bindings vs. the 64-binding Worker cap.
  const bindingUsed = BASE_WORKER_BINDINGS + featureFlagsCount;
  const bindingLimit = FREE_TIER_LIMITS.bindings;
  const packedBindingSaved = featureFlagsCount > 1 ? featureFlagsCount - 1 : 0;

  const utilizationPct = {
    requests: pct(requests, FREE_TIER_LIMITS.requests),
    rowsWritten: pct(rowsWritten, FREE_TIER_LIMITS.rowsWritten),
    rowsRead: pct(rowsRead, FREE_TIER_LIMITS.rowsRead),
    neurons: pct(neurons, FREE_TIER_LIMITS.neurons),
    bindings: pct(bindingUsed, bindingLimit),
  };

  const bottlenecks = [];
  const recommendations = [];

  if (requests > FREE_TIER_LIMITS.requests) {
    bottlenecks.push(`requests: ${requests.toLocaleString('en-US')}/${FREE_TIER_LIMITS.requests.toLocaleString('en-US')} (${utilizationPct.requests}%)`);
    recommendations.push('Enable cache-first edge reads and return 503 Retry-After load-shed under bursts.');
  }
  if (rowsWritten > FREE_TIER_LIMITS.rowsWritten) {
    bottlenecks.push(`rowsWritten: ${rowsWritten.toLocaleString('en-US')}/${FREE_TIER_LIMITS.rowsWritten.toLocaleString('en-US')} (${utilizationPct.rowsWritten}%)`);
    recommendations.push('Coalesce audit/receipt writes, batch tool logs per message, and defer non-critical DO alarms (writes halt until 00:00 UTC if capped).');
  }
  if (rowsRead > FREE_TIER_LIMITS.rowsRead) {
    bottlenecks.push(`rowsRead: ${rowsRead.toLocaleString('en-US')}/${FREE_TIER_LIMITS.rowsRead.toLocaleString('en-US')} (${utilizationPct.rowsRead}%)`);
    recommendations.push('Use O(1) SQLite trigger counters and keyset + UTF-8 byte-bounded pagination to keep idle reads minimal.');
  }
  if (neurons > FREE_TIER_LIMITS.neurons) {
    bottlenecks.push(`neurons: ${neurons.toLocaleString('en-US')}/${FREE_TIER_LIMITS.neurons.toLocaleString('en-US')} (${utilizationPct.neurons}%)`);
    recommendations.push('Route bulk text and fallback synthesis through external $0 LLM mesh pools before consuming Workers AI Neurons.');
  }
  if (bindingUsed > bindingLimit) {
    bottlenecks.push(`bindings: ${bindingUsed}/${bindingLimit} (${utilizationPct.bindings}%)`);
    recommendations.push(`Pack ${featureFlagsCount} feature flags into a single vars.BRIDGE_FEATURE_FLAGS_JSON binding to reclaim ${packedBindingSaved} slots.`);
  }

  if (recommendations.length === 0) {
    if (utilizationPct.rowsWritten >= 70 || utilizationPct.neurons >= 70) {
      recommendations.push('Headroom is tight (>70%); monitor DO quota telemetry and enable jittered backoff before scaling.');
    } else {
      recommendations.push('Workload fits comfortably within Cloudflare Workers Free + DO SQLite ($0). Keep BRIDGE_FEATURE_FLAGS_JSON packed to reserve secret slots.');
    }
  }

  return {
    fitsFreeTier: bottlenecks.length === 0,
    input: { dailyUsers, msgsPerUser, toolCallsPerMsg, mediaMsgsPerUser, featureFlagsCount },
    limits: { ...FREE_TIER_LIMITS },
    bindingUsed,
    bindingLimit,
    packedBindingSaved,
    daily: { requests, rowsWritten, rowsRead, neurons },
    utilizationPct,
    bottlenecks,
    recommendations,
    featureFlagsSnippet: buildFeatureFlagsSnippet(featureFlagsCount),
  };
}

function parseArgValue(args, flag) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith(`${flag}=`)) return args[i].slice(flag.length + 1);
  }
  return undefined;
}

async function runCli() {
  const [{ resolve }, { fileURLToPath }] = await Promise.all([
    import('node:path'),
    import('node:url'),
  ]);
  const selfPath = fileURLToPath(import.meta.url);
  if (!process.argv[1] || resolve(process.argv[1]) !== resolve(selfPath)) return;

  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const estimate = estimateFreeTierQuota({
    dailyUsers: parseArgValue(args, '--users'),
    msgsPerUser: parseArgValue(args, '--msgs'),
    toolCallsPerMsg: parseArgValue(args, '--tools'),
    mediaMsgsPerUser: parseArgValue(args, '--media'),
    featureFlagsCount: parseArgValue(args, '--flags'),
  });

  if (asJson) {
    console.log(JSON.stringify(estimate, null, 2));
    return;
  }

  console.log(`[cost-estimator] Fits $0 Free Tier: ${estimate.fitsFreeTier ? 'YES' : 'NO'}`);
  console.log(`  Inputs: users=${estimate.input.dailyUsers}, msgs=${estimate.input.msgsPerUser}, tools=${estimate.input.toolCallsPerMsg}, media=${estimate.input.mediaMsgsPerUser}, flags=${estimate.input.featureFlagsCount}`);
  console.log(`  Requests/day:     ${estimate.daily.requests.toLocaleString('en-US')} / 100,000 (${estimate.utilizationPct.requests}%)`);
  console.log(`  DO rowsWritten:   ${estimate.daily.rowsWritten.toLocaleString('en-US')} / 100,000 (${estimate.utilizationPct.rowsWritten}%)`);
  console.log(`  DO rowsRead:      ${estimate.daily.rowsRead.toLocaleString('en-US')} / 5,000,000 (${estimate.utilizationPct.rowsRead}%)`);
  console.log(`  Workers AI Neur.: ${estimate.daily.neurons.toLocaleString('en-US')} / 10,000 (${estimate.utilizationPct.neurons}%)`);
  console.log(`  Bindings used:    ${estimate.bindingUsed} / ${estimate.bindingLimit} (${estimate.utilizationPct.bindings}%) [pack saves ${estimate.packedBindingSaved}]`);
  if (estimate.bottlenecks.length) {
    console.log('  Bottlenecks:');
    for (const b of estimate.bottlenecks) console.log(`    - ${b}`);
  }
  console.log('  Recommendations:');
  for (const r of estimate.recommendations) console.log(`    - ${r}`);
}

if (typeof process !== 'undefined' && Array.isArray(process.argv) && process.argv[1]) {
  const isNodeCli = !globalThis.window && !globalThis.document;
  if (isNodeCli) {
    await runCli();
  }
}
