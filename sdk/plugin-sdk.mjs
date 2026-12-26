import { assertPublicUrl } from '../src/security.mjs';

export const SDK_VERSION = '1.0.0';

export const RESERVED_COMMANDS = Object.freeze([
  'start',
  'help',
  'demo',
  'status',
  'agents',
  'agent',
  'enable',
  'time',
  'mydata',
  'remind',
  'reminders',
  'weather',
  'council',
  'profile',
  'remember',
  'memory',
  'fx',
  'paper',
  'define',
  'holiday',
  'nasa',
  'apod',
  'country',
  'sticker',
  'interests',
  'preferences',
  'recommend',
  'mute',
  'plan',
  'schedule',
  'image',
  'draw',
  'img',
  'video',
  'voice',
  'tts',
  'say',
  'file',
  'doc',
  'pdf',
  'html',
  'gif',
  'animate',
  'plans',
  'study',
  'route',
  'gemini',
  'antigravity',
  'chatgpt',
  'gpt',
  'groq',
  'cohere',
  'zai',
  'both',
  'dual',
  'trio',
  'quad',
  'muse',
  'instinct',
  'dot',
  'dsh',
  'deepseek',
  'claude',
  'claude-code',
  'goose',
  'codex',
  'opencode',
  'openbot',
  'freefall',
  'solo',
  'router',
  'code',
  'ops',
  'linear',
  'review',
  'builder-reviewer',
  'research',
  'deep',
  'parallel-research',
  'autonomous-pipeline',
  'bridge',
  'task',
  'cancel',
  'forget',
  'chem',
  'pubchem',
  'arxiv',
  'hn',
  'hackernews',
  'wiki',
  'wikipedia',
]);

export const ALLOWED_PERMISSIONS = Object.freeze([
  'net:public',
  'ai:read',
  'storage:chat',
  'media:generate',
]);

const RESERVED_SET = new Set(RESERVED_COMMANDS);
const PERMISSION_SET = new Set(ALLOWED_PERMISSIONS);
const KEBAB_ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const COMMAND_NAME_RE = /^[a-z][a-z0-9_-]{1,23}$/;
const SKILL_ID_RE = /^[a-z][a-z0-9_.:-]{1,63}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateCostTier(costTier, allowPaid, label, errors) {
  const effective = costTier === undefined ? 'free' : costTier;
  if (effective === 'free') return;
  if (allowPaid === true && effective === 'paid') return;
  errors.push(`${label} must be "free" ($0 policy; paid plugins are rejected)`);
}

export function validatePluginManifest(manifest, { allowPaid = false } = {}) {
  const errors = [];
  if (!isPlainObject(manifest)) {
    return { ok: false, errors: ['manifest must be a non-null plain object'] };
  }

  if (typeof manifest.id !== 'string' || !KEBAB_ID_RE.test(manifest.id)) {
    errors.push('id must be a kebab-case string (e.g. "weather-helper")');
  }

  if (typeof manifest.version !== 'string' || !SEMVER_RE.test(manifest.version)) {
    errors.push('version must be a valid semver string (e.g. "1.0.0")');
  }

  if (typeof manifest.name !== 'string' || manifest.name.trim().length === 0) {
    errors.push('name must be a non-empty string');
  }

  if (manifest.allowPaid === false && manifest.costTier !== undefined && manifest.costTier !== 'free') {
    errors.push('costTier must be "free" when allowPaid is false');
  } else {
    validateCostTier(manifest.costTier, allowPaid, 'costTier', errors);
  }

  if (manifest.permissions !== undefined) {
    if (!Array.isArray(manifest.permissions)) {
      errors.push('permissions must be an array');
    } else {
      for (const perm of manifest.permissions) {
        if (typeof perm !== 'string' || !PERMISSION_SET.has(perm)) {
          errors.push(`permission "${String(perm)}" is not in allowlist (${ALLOWED_PERMISSIONS.join(', ')})`);
        }
      }
    }
  }

  const seenCommands = new Set();
  if (manifest.commands !== undefined) {
    if (!Array.isArray(manifest.commands)) {
      errors.push('commands must be an array');
    } else {
      manifest.commands.forEach((cmd, idx) => {
        if (!isPlainObject(cmd)) {
          errors.push(`commands[${idx}] must be an object`);
          return;
        }
        if (typeof cmd.name !== 'string' || !COMMAND_NAME_RE.test(cmd.name)) {
          errors.push(`commands[${idx}].name must match /^[a-z][a-z0-9_-]{1,23}$/`);
        } else {
          if (RESERVED_SET.has(cmd.name)) {
            errors.push(`commands[${idx}].name "${cmd.name}" collides with a reserved command`);
          }
          if (seenCommands.has(cmd.name)) {
            errors.push(`commands[${idx}].name "${cmd.name}" is duplicated in manifest`);
          }
          seenCommands.add(cmd.name);
        }
        if (typeof cmd.handler !== 'function') {
          errors.push(`commands[${idx}].handler must be a function`);
        }
        validateCostTier(cmd.costTier, allowPaid, `commands[${idx}].costTier`, errors);
      });
    }
  }

  const seenSkills = new Set();
  if (manifest.skills !== undefined) {
    if (!Array.isArray(manifest.skills)) {
      errors.push('skills must be an array');
    } else {
      manifest.skills.forEach((skill, idx) => {
        if (!isPlainObject(skill)) {
          errors.push(`skills[${idx}] must be an object`);
          return;
        }
        if (typeof skill.id !== 'string' || !SKILL_ID_RE.test(skill.id)) {
          errors.push(`skills[${idx}].id must match /^[a-z][a-z0-9_.:-]{1,63}$/`);
        } else {
          if (seenSkills.has(skill.id)) {
            errors.push(`skills[${idx}].id "${skill.id}" is duplicated in manifest`);
          }
          seenSkills.add(skill.id);
        }
        if (typeof skill.handler !== 'function') {
          errors.push(`skills[${idx}].handler must be a function`);
        }
        validateCostTier(skill.costTier, allowPaid, `skills[${idx}].costTier`, errors);
      });
    }
  }

  return { ok: errors.length === 0, errors };
}

export function defineTelegramCommand({
  name,
  description,
  descriptionAr = '',
  costTier = 'free',
  ownerOnly = false,
  handler,
} = {}) {
  const errors = [];
  if (typeof name !== 'string' || !COMMAND_NAME_RE.test(name)) {
    errors.push('name must match /^[a-z][a-z0-9_-]{1,23}$/');
  } else if (RESERVED_SET.has(name)) {
    errors.push(`command "${name}" is reserved`);
  }
  if (typeof description !== 'string' || description.trim().length === 0) {
    errors.push('description must be a non-empty string');
  }
  if (typeof descriptionAr !== 'string') {
    errors.push('descriptionAr must be a string');
  }
  if (costTier !== 'free') {
    errors.push('costTier must be "free"');
  }
  if (typeof ownerOnly !== 'boolean') {
    errors.push('ownerOnly must be a boolean');
  }
  if (typeof handler !== 'function') {
    errors.push('handler must be a function');
  }
  if (errors.length > 0) {
    throw new Error(`Invalid Telegram command: ${errors.join('; ')}`);
  }

  return Object.freeze({
    kind: 'telegram_command',
    name,
    description: description.trim(),
    descriptionAr: descriptionAr.trim(),
    costTier: 'free',
    ownerOnly,
    handler,
  });
}

export function defineAgentSkill({
  id,
  title,
  description,
  tags = [],
  costTier = 'free',
  handler,
} = {}) {
  const errors = [];
  if (typeof id !== 'string' || !SKILL_ID_RE.test(id)) {
    errors.push('id must match /^[a-z][a-z0-9_.:-]{1,63}$/');
  }
  if (typeof title !== 'string' || title.trim().length === 0) {
    errors.push('title must be a non-empty string');
  }
  if (typeof description !== 'string' || description.trim().length === 0) {
    errors.push('description must be a non-empty string');
  }
  if (!Array.isArray(tags) || tags.some(t => typeof t !== 'string' || !t.trim())) {
    errors.push('tags must be an array of non-empty strings');
  }
  if (costTier !== 'free') {
    errors.push('costTier must be "free"');
  }
  if (typeof handler !== 'function') {
    errors.push('handler must be a function');
  }
  if (errors.length > 0) {
    throw new Error(`Invalid agent skill: ${errors.join('; ')}`);
  }

  return Object.freeze({
    kind: 'agent_skill',
    id,
    title: title.trim(),
    description: description.trim(),
    tags: Object.freeze(tags.map(t => t.trim())),
    costTier: 'free',
    handler,
  });
}

export function defineBridgePlugin(manifest, options = {}) {
  const check = validatePluginManifest(manifest, options);
  if (!check.ok) {
    throw new Error(`Invalid bridge plugin manifest: ${check.errors.join('; ')}`);
  }

  const normalizedCommands = (manifest.commands ?? []).map(cmd => Object.freeze({
    kind: 'telegram_command',
    name: cmd.name,
    description: typeof cmd.description === 'string' ? cmd.description.trim() : '',
    descriptionAr: typeof cmd.descriptionAr === 'string' ? cmd.descriptionAr.trim() : '',
    costTier: cmd.costTier ?? 'free',
    ownerOnly: Boolean(cmd.ownerOnly),
    handler: cmd.handler,
  }));

  const normalizedSkills = (manifest.skills ?? []).map(skill => Object.freeze({
    kind: 'agent_skill',
    id: skill.id,
    title: typeof skill.title === 'string' ? skill.title.trim() : skill.id,
    description: typeof skill.description === 'string' ? skill.description.trim() : '',
    tags: Object.freeze(Array.isArray(skill.tags) ? [...skill.tags] : []),
    costTier: skill.costTier ?? 'free',
    handler: skill.handler,
  }));

  return Object.freeze({
    sdkVersion: SDK_VERSION,
    id: manifest.id,
    name: manifest.name.trim(),
    version: manifest.version,
    description: typeof manifest.description === 'string' ? manifest.description.trim() : '',
    costTier: manifest.costTier ?? 'free',
    permissions: Object.freeze([...(manifest.permissions ?? [])]),
    commands: Object.freeze(normalizedCommands),
    skills: Object.freeze(normalizedSkills),
  });
}

const ALLOWED_CONTEXT_KEYS = new Set([
  'chatId',
  'userId',
  'threadId',
  'isArabic',
  'arabic',
  'langCode',
  'locale',
  'lang',
  'name',
  'now',
  'text',
  'command',
  'args',
  'isOwner',
  'messageId',
  'username',
  'firstName',
  'channel',
]);
const PROTECTED_ENVELOPE_KEYS = new Set([
  'handled',
  'command',
  'text',
  'ok',
  'provider',
  'pluginId',
  'verdict',
  'denied',
  'audit',
  '__proto__',
  'constructor',
  'prototype',
]);

function combineAbortSignals(primary, secondary) {
  if (!primary) return secondary;
  if (!secondary) return primary;
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([primary, secondary]);
  }
  const controller = new AbortController();
  const cleanup = () => {
    primary.removeEventListener?.('abort', onPrimary);
    secondary.removeEventListener?.('abort', onSecondary);
  };
  const onPrimary = () => {
    cleanup();
    if (!controller.signal.aborted) controller.abort(primary.reason);
  };
  const onSecondary = () => {
    cleanup();
    if (!controller.signal.aborted) controller.abort(secondary.reason);
  };
  if (primary.aborted) {
    controller.abort(primary.reason);
  } else if (secondary.aborted) {
    controller.abort(secondary.reason);
  } else {
    primary.addEventListener?.('abort', onPrimary, { once: true });
    secondary.addEventListener?.('abort', onSecondary, { once: true });
  }
  return controller.signal;
}

function createBoundedCapabilities(rawCtx, plugin, signal) {
  const perms = new Set(plugin?.permissions ?? []);
  const pluginId = String(plugin?.id ?? 'plugin');
  const logger = Object.freeze({
    info: (msg) => { void msg; },
    warn: (msg) => { void msg; },
    error: (msg) => { void msg; },
  });
  const baseFetch = typeof rawCtx?.fetchImpl === 'function' ? rawCtx.fetchImpl : fetch;
  const http = perms.has('net:public')
    ? Object.freeze({
        fetch: (url, init = {}) => {
          const safeUrl = assertPublicUrl(String(url));
          const safeInit = init && typeof init === 'object' ? { ...init } : {};
          const combinedSignal = combineAbortSignals(signal, safeInit.signal);
          return baseFetch(safeUrl, {
            ...safeInit,
            redirect: 'manual',
            signal: combinedSignal,
          });
        },
      })
    : null;
  const doStorage = rawCtx?.doState?.storage;
  const storagePrefix = `plugin:${pluginId}:`;
  const storage = perms.has('storage:chat') && doStorage && typeof doStorage.get === 'function' && typeof doStorage.put === 'function'
    ? Object.freeze({
        get: (key) => doStorage.get(`${storagePrefix}${String(key ?? '')}`),
        put: (key, value) => doStorage.put(`${storagePrefix}${String(key ?? '')}`, value),
      })
    : null;
  return Object.freeze({
    permissions: Object.freeze([...perms]),
    logger,
    ...(http ? { http } : {}),
    ...(storage ? { storage } : {}),
  });
}

function createSandboxedPluginContext(rawCtx, { plugin, signal, command = undefined, args = undefined } = {}) {
  const safe = {};
  if (rawCtx && typeof rawCtx === 'object') {
    for (const [key, val] of Object.entries(rawCtx)) {
      if (!ALLOWED_CONTEXT_KEYS.has(key)) continue;
      safe[key] = val;
    }
  }
  if (command !== undefined) safe.command = command;
  if (args !== undefined) safe.args = args;
  safe.isOwner = Boolean(rawCtx?.isOwner === true);
  safe.signal = signal;
  safe.capabilities = createBoundedCapabilities(rawCtx, plugin, signal);
  return Object.freeze(safe);
}

async function runWithBoundedTimeout(fn, timeoutMs, label, parentSignal = undefined) {
  const controller = new AbortController();
  const onParentAbort = () => {
    controller.abort(parentSignal?.reason ?? new Error(`${label} aborted`));
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else if (typeof parentSignal.addEventListener === 'function') {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  let timerId;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      const err = new Error(`${label} timed out after ${timeoutMs}ms`);
      controller.abort(err);
      reject(err);
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      Promise.resolve().then(() => fn(controller.signal)),
      timeoutPromise,
    ]);
  } finally {
    clearTimeout(timerId);
    if (parentSignal && typeof parentSignal.removeEventListener === 'function') {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }
}

export function createPluginRegistry({ maxTimeoutMs = 10_000, allowPaid = false } = {}) {
  if (!Number.isFinite(maxTimeoutMs) || maxTimeoutMs <= 0) {
    throw new Error('maxTimeoutMs must be a positive finite number');
  }

  const plugins = new Map();
  const commands = new Map();
  const skills = new Map();

  function register(pluginInput) {
    const plugin = defineBridgePlugin(pluginInput, { allowPaid });

    if (plugins.has(plugin.id)) {
      throw new Error(`Plugin "${plugin.id}" is already registered`);
    }
    for (const cmd of plugin.commands) {
      if (commands.has(cmd.name)) {
        throw new Error(`Command "/${cmd.name}" conflicts with an already registered plugin command`);
      }
    }
    for (const skill of plugin.skills) {
      if (skills.has(skill.id)) {
        throw new Error(`Skill "${skill.id}" conflicts with an already registered plugin skill`);
      }
    }

    plugins.set(plugin.id, plugin);
    for (const cmd of plugin.commands) {
      commands.set(cmd.name, { pluginId: plugin.id, command: cmd });
    }
    for (const skill of plugin.skills) {
      skills.set(skill.id, { pluginId: plugin.id, skill });
    }

    return Object.freeze({
      id: plugin.id,
      commands: plugin.commands.map(c => c.name),
      skills: plugin.skills.map(s => s.id),
    });
  }

  function listPlugins() {
    return Array.from(plugins.values(), p => Object.freeze({
      id: p.id,
      name: p.name,
      version: p.version,
      costTier: p.costTier,
      permissions: p.permissions,
      commands: p.commands.map(c => c.name),
      skills: p.skills.map(s => s.id),
    }));
  }

  function listCommands() {
    return Array.from(commands.values(), ({ pluginId, command }) => Object.freeze({
      name: command.name,
      description: command.description,
      descriptionAr: command.descriptionAr,
      costTier: command.costTier,
      ownerOnly: command.ownerOnly,
      pluginId,
    }));
  }

  function listSkills() {
    return Array.from(skills.values(), ({ pluginId, skill }) => Object.freeze({
      id: skill.id,
      title: skill.title,
      description: skill.description,
      tags: skill.tags,
      costTier: skill.costTier,
      pluginId,
    }));
  }

  async function runCommand(name, ctx = {}) {
    const normalized = typeof name === 'string' && name.startsWith('/') ? name.slice(1) : name;
    const entry = commands.get(normalized);
    if (!entry) {
      throw new Error(`Unknown plugin command: ${String(name)}`);
    }
    if (entry.command.ownerOnly && ctx?.isOwner !== true) {
      const err = new Error(`Command "/${entry.command.name}" is ownerOnly and requires ctx.isOwner === true`);
      err.code = 'PLUGIN_OWNER_ONLY';
      throw err;
    }
    const plugin = plugins.get(entry.pluginId);
    const timeoutMs = Number.isFinite(ctx?.timeoutMs) && ctx.timeoutMs > 0
      ? Math.min(maxTimeoutMs, ctx.timeoutMs)
      : maxTimeoutMs;

    return runWithBoundedTimeout(
      (signal) => {
        const safeCtx = createSandboxedPluginContext(ctx, { plugin, signal });
        return entry.command.handler(safeCtx);
      },
      timeoutMs,
      `Command "/${entry.command.name}"`,
      ctx?.signal,
    );
  }

  async function runSkill(id, input, ctx = {}) {
    const entry = skills.get(id);
    if (!entry) {
      throw new Error(`Unknown plugin skill: ${String(id)}`);
    }
    const plugin = plugins.get(entry.pluginId);
    const timeoutMs = Number.isFinite(ctx?.timeoutMs) && ctx.timeoutMs > 0
      ? Math.min(maxTimeoutMs, ctx.timeoutMs)
      : maxTimeoutMs;

    return runWithBoundedTimeout(
      (signal) => {
        const safeCtx = createSandboxedPluginContext(ctx, { plugin, signal });
        return entry.skill.handler(input, safeCtx);
      },
      timeoutMs,
      `Skill "${entry.skill.id}"`,
      ctx?.signal,
    );
  }

  return Object.freeze({
    register,
    listPlugins,
    listCommands,
    listSkills,
    runCommand,
    runSkill,
  });
}

export const defaultPluginRegistry = createPluginRegistry();

export async function dispatchRegisteredPluginCommand(command, args = '', context = {}) {
  const normalized = String(command ?? '').trim().replace(/^\//, '').toLowerCase();
  if (!normalized || RESERVED_SET.has(normalized)) {
    return { handled: false, reason: 'reserved_or_empty' };
  }
  const registry = context?.registry && typeof context.registry.runCommand === 'function'
    ? context.registry
    : defaultPluginRegistry;
  const registeredEntry = typeof registry.listCommands === 'function'
    ? registry.listCommands().find(c => c.name === normalized)
    : null;
  if (!registeredEntry) {
    return { handled: false, reason: 'not_registered' };
  }
  try {
    const out = await registry.runCommand(normalized, {
      ...(context && typeof context === 'object' ? context : {}),
      command: normalized,
      args: String(args ?? ''),
    });
    if (typeof out === 'string') {
      return { handled: true, command: normalized, pluginId: registeredEntry.pluginId, text: out };
    }
    if (out && typeof out === 'object' && !Array.isArray(out)) {
      const safeOut = {};
      for (const [k, v] of Object.entries(out)) {
        if (PROTECTED_ENVELOPE_KEYS.has(k)) continue;
        safeOut[k] = v;
      }
      return {
        ...safeOut,
        handled: true,
        command: normalized,
        pluginId: registeredEntry.pluginId,
        text: String(out.text ?? out.reply ?? ''),
      };
    }
    return { handled: true, command: normalized, pluginId: registeredEntry.pluginId, text: '' };
  } catch (err) {
    const message = String(err?.message ?? err ?? 'plugin_error');
    const denied = err?.code === 'PLUGIN_OWNER_ONLY';
    return {
      handled: true,
      command: normalized,
      pluginId: registeredEntry.pluginId,
      ...(denied ? { denied: true } : { error: message }),
      text: denied ? `Command /${normalized} is owner-only.` : `Plugin /${normalized} error: ${message}`,
    };
  }
}
