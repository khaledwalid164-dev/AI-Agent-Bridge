# AI-Agent-Bridge Modular Plugin SDK (`v1.0.0`)

Build zero-cost (`$0`), bilingual (EN / AR) Telegram commands and A2A agent skills with zero external dependencies using [`sdk/plugin-sdk.mjs`](../sdk/plugin-sdk.mjs).

## Quickstart

Run the standalone offline demo:

```bash
node examples/custom-plugin-demo.mjs
```

## Manifest Schema

Every plugin is validated by `validatePluginManifest(manifest)` (or `defineBridgePlugin(manifest)`):

| Field | Required | Rules |
| --- | --- | --- |
| `id` | Yes | Kebab-case identifier (`/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/`) |
| `version` | Yes | Semver string (e.g. `1.0.0`) |
| `name` | Yes | Non-empty display name |
| `costTier` | No (defaults to `'free'`) | Must be `'free'` under `$0` bridge policy (`allowPaid: false` rejects paid tiers) |
| `permissions` | No | Subset of `['net:public', 'ai:read', 'storage:chat', 'media:generate']` |
| `commands` | No | Array of descriptors from `defineTelegramCommand(...)` |
| `skills` | No | Array of descriptors from `defineAgentSkill(...)` |

## Security Boundaries

1. **`$0` Free-Tier Enforcement**: Paid plugins (`costTier !== 'free'`) are rejected by default (`allowPaid: false`).
2. **Reserved Command Protection**: Plugins cannot override any of the **91 reserved commands** exported in `RESERVED_COMMANDS` from `sdk/plugin-sdk.mjs` (core commands such as `start`, `help`, `demo`, `status`, `agents`, `agent`, `enable`, `time`, `mydata`, `remind`, `reminders`, `weather`, `council`, `profile`, `remember`, `memory`, plus public-API, media, and agent-routing aliases including `chem`, `pubchem`, `arxiv`, `hn`, `hackernews`, `wiki`, `wikipedia`). Command names must match `/^[a-z][a-z0-9_-]{1,23}$/`.
3. **Owner-Only Guard**: Commands with `ownerOnly: true` reject execution unless `ctx.isOwner === true`.
4. **Bounded Execution Timeout**: `createPluginRegistry({ maxTimeoutMs = 10_000 })` wraps every command and skill run in `Promise.race` with deterministic `clearTimeout` cleanup.
5. **SSRF & Permission Allowlist**: Only declared permissions in `['net:public', 'ai:read', 'storage:chat', 'media:generate']` are accepted; internal/private network access is never granted.

## Minimal Plugin Example

```js
import {
  createPluginRegistry,
  defineAgentSkill,
  defineBridgePlugin,
  defineTelegramCommand,
} from '../sdk/plugin-sdk.mjs';

const plugin = defineBridgePlugin({
  id: 'hello-bridge',
  name: 'Hello Bridge',
  version: '1.0.0',
  costTier: 'free',
  permissions: ['ai:read'],
  commands: [
    defineTelegramCommand({
      name: 'greet',
      description: 'Greet user in EN or AR',
      descriptionAr: 'ترحيب بالمستخدم',
      handler: async ({ lang = 'en' } = {}) =>
        lang === 'ar' ? 'مرحباً بك في جسر الوكلاء!' : 'Hello from AI-Agent-Bridge!',
    }),
  ],
  skills: [
    defineAgentSkill({
      id: 'echo_upper',
      title: 'Uppercase Echo',
      description: 'Returns uppercased input text',
      tags: ['text'],
      handler: async ({ text }) => ({ result: String(text).toUpperCase() }),
    }),
  ],
});

const registry = createPluginRegistry({ maxTimeoutMs: 5000 });
registry.register(plugin);
console.log(await registry.runCommand('greet', { lang: 'en' }));
```

## Testing with `node:test`

```js
import assert from 'node:assert/strict';
import test from 'node:test';
import { createPluginRegistry, defineBridgePlugin, defineTelegramCommand } from '../sdk/plugin-sdk.mjs';

test('runs custom free plugin command', async () => {
  const registry = createPluginRegistry();
  registry.register(defineBridgePlugin({
    id: 'ping-addon',
    name: 'Ping Addon',
    version: '1.0.0',
    commands: [
      defineTelegramCommand({
        name: 'pingx',
        description: 'Respond pong',
        handler: async () => 'pong',
      }),
    ],
  }));
  assert.equal(await registry.runCommand('pingx'), 'pong');
});
```

Run the suite:

```bash
node --test test/w16-d-dashboard-sdk.test.mjs
```
