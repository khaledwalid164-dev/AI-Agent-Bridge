import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executeGatewayTool } from '../scripts/mcp-dynamic-gateway.mjs';

test('execute_tool rejects arbitrary workers.dev endpoints before sending bearer auth', async () => {
  let sent = false;
  await assert.rejects(
    executeGatewayTool('bridge_status', {}, {
      endpoint: 'https://evil.workers.dev/mcp',
      secret: 'test-token',
      fetch: async () => { sent = true; throw new Error('fetch should not run'); },
    }),
    /not allowlisted/,
  );
  assert.equal(sent, false);
});

test('execute_tool permits the configured Bridge Worker hostname', async () => {
  let authorization;
  await executeGatewayTool('bridge_status', {}, {
    endpoint: 'https://ai-agent-bridge.khaledwalid164.workers.dev',
    env: { BRIDGE_WORKER_URL: 'https://ai-agent-bridge.khaledwalid164.workers.dev' },
    secret: 'test-token',
    fetch: async (_url, options) => {
      authorization = options.headers.authorization;
      return { ok: true, json: async () => ({ result: { content: [{ text: '{"ok":true}' }] } }) };
    },
  });
  assert.equal(authorization, 'Bearer test-token');
});

test('execute_tool permits loopback HTTP endpoints', async () => {
  let authorization;
  await executeGatewayTool('bridge_status', {}, {
    endpoint: 'http://127.0.0.1:8787',
    secret: 'test-token',
    fetch: async (_url, options) => {
      authorization = options.headers.authorization;
      return { ok: true, json: async () => ({ result: { content: [{ text: '{"ok":true}' }] } }) };
    },
  });
  assert.equal(authorization, 'Bearer test-token');
});
