#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

const DEFAULT_BASE_URL = 'https://ai-agent-bridge.khaledwalid164.workers.dev';
const REQUEST_TIMEOUT_MS = 8_000;

function parseArgs(argv) {
  let baseUrl = process.env.BRIDGE_BASE_URL || DEFAULT_BASE_URL;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      return { help: true, baseUrl };
    }
    if (arg.startsWith('--url=')) {
      baseUrl = arg.slice('--url='.length);
    } else if (arg === '--url' && argv[i + 1]) {
      baseUrl = argv[i + 1];
      i += 1;
    } else if (!arg.startsWith('-')) {
      baseUrl = arg;
    }
  }
  return { help: false, baseUrl };
}

function normalizeBaseUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw || '').trim());
  } catch {
    throw new Error(`Invalid base URL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}" (must be http or https)`);
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

const CHECKS = [
  {
    path: '/.well-known/agent-card.json',
    validate(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return 'Expected JSON object';
      if (typeof data.name !== 'string' || !data.name.trim()) return 'Missing non-empty "name"';
      if (typeof data.version !== 'string' || !data.version.trim()) return 'Missing non-empty "version"';
      if (!Array.isArray(data.supportedInterfaces) || data.supportedInterfaces.length === 0) {
        return 'Missing non-empty "supportedInterfaces" array';
      }
      return null;
    },
  },
  {
    path: '/.well-known/agent.json',
    validate(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return 'Expected JSON object';
      if (typeof data.name !== 'string' || !data.name.trim()) return 'Missing non-empty "name"';
      if (typeof data.version !== 'string' || !data.version.trim()) return 'Missing non-empty "version"';
      if (!Array.isArray(data.supportedInterfaces) || data.supportedInterfaces.length === 0) {
        return 'Missing non-empty "supportedInterfaces" array';
      }
      return null;
    },
  },
  {
    path: '/.well-known/oauth-authorization-server',
    validate(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return 'Expected JSON object';
      if (typeof data.issuer !== 'string' || !data.issuer.trim()) return 'Missing "issuer"';
      if (typeof data.authorization_endpoint !== 'string' || !data.authorization_endpoint.trim()) {
        return 'Missing "authorization_endpoint"';
      }
      if (typeof data.token_endpoint !== 'string' || !data.token_endpoint.trim()) {
        return 'Missing "token_endpoint"';
      }
      return null;
    },
  },
  {
    path: '/.well-known/oauth-protected-resource',
    validate(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return 'Expected JSON object';
      if (typeof data.resource !== 'string' || !data.resource.trim()) return 'Missing "resource"';
      if (!Array.isArray(data.authorization_servers) || data.authorization_servers.length === 0) {
        return 'Missing non-empty "authorization_servers" array';
      }
      return null;
    },
  },
  {
    path: '/health',
    validate(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return 'Expected JSON object';
      if (data.ok !== true) return 'Expected "ok": true';
      return null;
    },
  },
];

/**
 * Verify A2A v1.0, OAuth 2.1 discovery, and health endpoints against a base URL.
 * @param {string} rawBaseUrl
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 */
export async function verifyA2aEndpoints(rawBaseUrl = DEFAULT_BASE_URL, { fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const baseUrl = normalizeBaseUrl(rawBaseUrl);
  const results = [];

  for (const check of CHECKS) {
    const url = `${baseUrl}${check.path}`;
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        results.push({ path: check.path, ok: false, status: response.status, error: `Expected HTTP 200, got ${response.status}` });
        continue;
      }
      let json;
      try {
        json = await response.json();
      } catch {
        results.push({ path: check.path, ok: false, status: response.status, error: 'Invalid JSON response' });
        continue;
      }
      const fieldError = check.validate(json);
      if (fieldError) {
        results.push({ path: check.path, ok: false, status: response.status, error: fieldError });
        continue;
      }
      results.push({ path: check.path, ok: true, status: response.status });
    } catch (err) {
      results.push({ path: check.path, ok: false, status: 0, error: err?.message || 'Request failed' });
    }
  }

  return {
    baseUrl,
    ok: results.every((r) => r.ok),
    results,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write('Usage: node scripts/verify-a2a.mjs [baseUrl]\n');
    return;
  }
  const report = await verifyA2aEndpoints(args.baseUrl);
  for (const entry of report.results) {
    const mark = entry.ok ? 'PASS' : 'FAIL';
    const detail = entry.ok ? `HTTP ${entry.status}` : `${entry.error}`;
    process.stdout.write(`${mark}  ${entry.path} (${detail})\n`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
