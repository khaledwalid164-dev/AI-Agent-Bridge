// Daemon parity (expand-next): helper/prose runtime-failure regexes
// have ONE source — src/output-classifier.mjs. The stale local copies
// here missed ERR_*/panic/exit-code/node:internal/Could-not-find shapes
// the cloud classifier catches, so a provider output could fail on
// cloud and pass isHelperFailureOutput on the daemon (and vice versa
// after any classifier update). Import + re-export, never copy.
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { HELPER_FAILURE_RE, PROSE_RUNTIME_FAILURE_RE } from '../../src/output-classifier.mjs';
export { HELPER_FAILURE_RE, PROSE_RUNTIME_FAILURE_RE };

const execFileAsync = promisify(execFile);

export const PROVIDER_LIMITS = Object.freeze({ chatgpt: 1, codex: 1, dsh: 5, goose: 2, claude: 5, 'claude-code': 5, muse: 3, antigravity: 2, gemini: 3, 'nvidia-nim': 5, sambanova: 5, zai: 5, groq: 5, 'llm-mesh': 5, 'workers-ai': 5 });

// Must mirror src/cloud-executor.mjs CLOUD_ONLY_TARGET_AGENTS minus
// 'muse' (local/daemon.mjs special-cases muse before this guard).
// Pinned by test/trackb-remaining-fixes.test.mjs set-equality: a stale
// local set let the daemon claim instinct/dot/cohere/mesh jobs it must
// never execute or impersonate (remaining-audit 2026-12-13 P1).
export const CLOUD_ONLY_TARGET_AGENTS = new Set([
  'workers-ai',
  'gemini',
  'gemini-api',
  'antigravity-cloud',
  'github-runner',
  'antigravity-runner',
  'chemeng-cloud',
  'instinct',
  'dot',
  'multimodal',
  'zai',
  'cohere',
  'nvidia-nim',
  'sambanova',
  'groq',
  'ovhcloud',
  'llm7',
  'siliconflow',
  'modelscope',
  'mistral',
  'huggingface',
  'ollama',
  'routeway',
  'bazaarlink',
  'orcarouter',
  'unorouter',
  'agnes',
  'longcat',
  'cheapllm',
  'kilo',
  'llm-mesh',
]);

// Keep below Windows' command-line length ceiling because the script daemon
// passes this as one argv value to the isolated router process.
const MAX_JOB_CONTEXT_CHARS = 20_000;
const MAX_CONTEXT_ITEMS = 24;
const SAFE_CONTEXT_FIELDS = [
  'task', 'text', 'caption', 'transcript', 'transcription', 'image_description',
  'description', 'document_snippet', 'snippet', 'summary', 'subject', 'from',
  'original_sender', 'sender', 'thread_id', 'threadId', 'handoff_context',
  'handoff', 'context', 'media', 'attachments', 'documents', 'instinct', 'muse',
];
const SECRET_OR_SENSITIVE_KEY_RE = /(?:token|secret|authorization|api[_-]?key|password|credential|bearer|base64|file_id|^data$|^phone[_-]?number$|^phoneNumber$)/i;

function safeScalarText(value, maxLength = 512) {
  if (value == null || typeof value === 'object') return '';
  const cleaned = String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ').trim();
  if (!cleaned) return '';
  return sanitizeProviderError(cleaned, [], maxLength).trim();
}

function formatTelegramUserContext(job, payload, decision) {
  const from = payload?.from && typeof payload.from === 'object' ? payload.from : null;
  const user = payload?.user && typeof payload.user === 'object' ? payload.user : null;
  const telegram = payload?.telegram && typeof payload.telegram === 'object' ? payload.telegram : null;
  const media = payload?.media && typeof payload.media === 'object' && !Array.isArray(payload.media) ? payload.media : null;
  const contact = payload?.contact && typeof payload.contact === 'object' ? payload.contact : null;

  const firstNonEmpty = (...values) => values.map(v => safeScalarText(v)).find(Boolean) || '';
  const fullName = obj => [safeScalarText(obj?.first_name), safeScalarText(obj?.last_name)].filter(Boolean).join(' ');

  const replyTarget = safeScalarText(job?.reply_target ?? decision?.reply_target ?? payload?.reply_target);
  const source = safeScalarText(job?.source ?? decision?.source ?? payload?.source);
  const rawUsername = firstNonEmpty(payload?.username, from?.username, user?.username, telegram?.username);
  const username = rawUsername ? (rawUsername.startsWith('@') ? rawUsername : `@${rawUsername}`) : '';
  const userName = firstNonEmpty(
    payload?.display_name,
    payload?.user_name,
    media?.display_name,
    user?.display_name,
    user?.user_name,
    telegram?.display_name,
    fullName(from),
    fullName(user),
    fullName(telegram),
    username,
  );
  const userId = firstNonEmpty(
    payload?.user_id,
    from?.id,
    user?.user_id,
    user?.id,
    telegram?.user_id,
    telegram?.id,
    media?.user_id,
  );
  const telegramNumber = firstNonEmpty(
    payload?.telegram_number,
    media?.telegram_number,
    user?.telegram_number,
    telegram?.telegram_number,
    from?.telegram_number,
  );
  const effectiveUserId = userId || telegramNumber;
  const language = firstNonEmpty(
    payload?.language_code,
    payload?.language,
    media?.language_code,
    from?.language_code,
    from?.language,
    user?.language_code,
    user?.language,
    telegram?.language_code,
    telegram?.language,
    decision?.language_code,
    decision?.language,
  );
  const contactPhone = safeScalarText(contact?.phone_number);
  const contactName = firstNonEmpty(contact?.display_name, fullName(contact));
  const personalization = job?.user_profile ?? payload?.user_profile ?? payload?.user_context ?? {};

  const hasUserHints = Boolean(userName || effectiveUserId || language || contactPhone || (personalization.interests?.length ?? 0) || (personalization.top_categories?.length ?? 0) || personalization.preferred_format);
  const isTelegramSource = source.toLowerCase() === 'telegram';
  const isTelegramTarget = replyTarget.startsWith('telegram:');
  if (!isTelegramSource && !telegram && !hasUserHints && !(isTelegramTarget && !source)) return '';

  const lines = [];
  if (userName) lines.push(`user_name: ${userName}`);
  if (effectiveUserId) lines.push(`user_id: ${effectiveUserId}`);
  if (telegramNumber && telegramNumber !== effectiveUserId) lines.push(`telegram_number: ${telegramNumber}`);
  if (language) lines.push(`language: ${language} (respond in this language unless the user writes in another)`);
  if (contactPhone) lines.push(`shared_contact_phone: ${contactPhone}${contactName ? ` (${contactName})` : ''}`);
  const interests = Array.isArray(personalization.interests) ? personalization.interests : [];
  const topCategories = Array.isArray(personalization.top_categories) ? personalization.top_categories : [];
  const preferredFormat = safeScalarText(personalization.preferred_format);
  if (interests.length) lines.push(`interests: ${interests.slice(0, 5).map(item => safeScalarText(typeof item === 'string' ? item : item?.topic)).filter(Boolean).join(', ')}`);
  if (topCategories.length) lines.push(`top_categories: ${topCategories.slice(0, 4).map(value => safeScalarText(value)).filter(Boolean).join(', ')}`);
  if (preferredFormat) lines.push(`preferred_format: ${preferredFormat}`);
  lines.push('tone: Reply directly in a natural, helpful tone without login/auth jargon or echoing internal technical notes.');
  lines.push('channel_instruction: The user is messaging from Telegram on mobile (Android/iOS) or desktop. Never ask for or mention local PC filesystem paths (e.g. C:, E:, /home, or server drives). The experience is fully OS-agnostic. If attached media is unreadable or over 6MB, politely ask the user in their language to re-send or compress it directly inside Telegram. Keep replies fast, natural, concise, and tailored to the user\'s language and interests.');
  return `Telegram user context:\n${lines.join('\n')}`;
}

/** Format bridge context as bounded plain text; never dereference URLs or filesystem paths. */
export function formatBridgeJobTask(job, { maxChars = MAX_JOB_CONTEXT_CHARS } = {}) {
  maxChars = Math.max(256, Math.min(MAX_JOB_CONTEXT_CHARS, Number(maxChars) || MAX_JOB_CONTEXT_CHARS));
  const payload = job?.payload && typeof job.payload === 'object' ? job.payload : {};
  const decision = job?.decision && typeof job.decision === 'object' ? job.decision : {};
  const sections = [];
  const seen = new WeakSet();
  let items = 0;

  const safeValue = (value, depth = 0) => {
    if (value == null || typeof value === 'boolean' || typeof value === 'number') return String(value ?? '');
    if (typeof value === 'string') {
      const text = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ').trim();
      return text.length > 8_000 ? `${text.slice(0, 8_000)} [truncated]` : text;
    }
    if (depth >= 4 || items >= MAX_CONTEXT_ITEMS) return '[omitted: context limit]';
    if (Array.isArray(value)) {
      items++;
      return value.slice(0, 12).map(item => safeValue(item, depth + 1)).filter(Boolean).join('\n');
    }
    if (typeof value === 'object') {
      if (seen.has(value)) return '[omitted: cyclic context]';
      seen.add(value);
      items++;
      const out = [];
      for (const [key, child] of Object.entries(value).slice(0, 24)) {
        if (/(?:^|_)(?:url|path)$/i.test(key)) {
          if (/url$/i.test(key)) out.push(`${key}: [not fetched]`);
          else out.push(`${key}: [not opened]`);
          continue;
        }
        if (SECRET_OR_SENSITIVE_KEY_RE.test(key)) continue;
        const text = safeValue(child, depth + 1);
        if (text) out.push(`${key}: ${text}`);
      }
      return out.join('\n');
    }
    return '';
  };
  const put = (label, value) => {
    const text = safeValue(value);
    if (text) sections.push(`${label}:\n${text}`);
  };
  const primaryTask = safeValue(payload.task ?? payload.text ?? decision.task ?? '');
  if (primaryTask) sections.push(primaryTask);

  const extrasStart = sections.length;
  const personalization = job?.user_profile ?? payload.user_profile ?? payload.user_context;
  if (personalization && typeof personalization === 'object') {
    const interests = Array.isArray(personalization.interests) ? personalization.interests.slice(0, 5).map(item => typeof item === 'string' ? item : item?.topic).filter(Boolean) : [];
    const categories = Array.isArray(personalization.top_categories) ? personalization.top_categories.slice(0, 4) : [];
    const format = safeScalarText(personalization.preferred_format, 32);
    const summary = [interests.length && `interests: ${interests.map(v => safeScalarText(v, 64)).join(', ')}`, categories.length && `top_categories: ${categories.map(v => safeScalarText(v, 48)).join(', ')}`, format && `preferred_format: ${format}`].filter(Boolean).join('\n');
    if (summary) sections.push(`User personalization:\n${summary}`);
  }
  const telegramUserContext = formatTelegramUserContext(job, payload, decision);
  if (telegramUserContext) sections.push(telegramUserContext);

  for (const field of SAFE_CONTEXT_FIELDS) {
    if (field === 'task') continue;
    if (field === 'text' && (!payload.text || payload.text === primaryTask)) continue;
    if (Object.hasOwn(payload, field)) put(field.replaceAll('_', ' '), payload[field]);
  }
  if (job?.source || job?.reply_target || decision.reply_target || decision.source || decision.correlation_id) {
    put('Bridge routing context', {
      source: job.source ?? decision.source ?? payload.source,
      reply_target: job.reply_target ?? decision.reply_target ?? payload.reply_target,
      correlation_id: decision.correlation_id ?? payload.correlation_id,
      target_agent: job.target_agent ?? decision.target_agent,
    });
  }
  if (sections.length > extrasStart && primaryTask) sections[0] = `Task:\n${primaryTask}`;
  let result = sections.join('\n\n').trim();
  if (result.length > maxChars) result = `${result.slice(0, Math.max(0, maxChars - 15))}\n[truncated]`;
  return result;
}

export const DSH_CLI_ERROR_RE = /(?:^|\r?\n)dsh:\s*(?:SERVER|QUOTA|RATE_LIMIT|CONTEXT_WINDOW_EXCEEDED|TIMEOUT|TRANSPORT|EMPTY_RESPONSE|MALFORMED_RESPONSE|ERROR)\s*:/i;
export const INVISIBLE_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u00A0]/g;
export const TERMINAL_PROVIDER_ERROR_RE = /\bPI_AI_ERROR\b|no credits remaining|insufficient[_ -]?quota|\bquota exhausted\b|\bbilling (?:required|account|limit|issue|disabled)\b|no BYOK provider configured/i;

export function isTerminalProviderError(value) {
  return TERMINAL_PROVIDER_ERROR_RE.test(String(value ?? ''));
}

export function isHelperFailureOutput(value) {
  const text = String(value ?? '').replace(INVISIBLE_UNICODE_RE, ' ').trim();
  if (!text || HELPER_FAILURE_RE.test(text) || PROSE_RUNTIME_FAILURE_RE.test(text) || DSH_CLI_ERROR_RE.test(text)) return true;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && typeof parsed.exit_code === 'number' && parsed.exit_code !== 0) {
      return true;
    }
  } catch {}
  return false;
}

export class ProviderSemaphore {
  #active = new Map();
  #waiting = new Map();
  constructor(limits = PROVIDER_LIMITS) { this.limits = limits; }
  active(provider) { return this.#active.get(provider) ?? 0; }
  async withPermit(provider, task) {
    const limit = this.limits[provider] ?? 1;
    if (this.active(provider) >= limit) await new Promise(resolve => {
      const queue = this.#waiting.get(provider) ?? [];
      queue.push(resolve);
      this.#waiting.set(provider, queue);
    });
    else this.#active.set(provider, this.active(provider) + 1);
    try { return await task(); }
    finally {
      const next = this.#waiting.get(provider)?.shift();
      // Transfer the reserved permit directly; a newcomer cannot overtake it.
      if (next) next();
      else this.#active.set(provider, this.active(provider) - 1);
    }
  }
}

export class ProviderCircuitBreaker {
  #state = new Map();
  constructor({ threshold = 3, cooldownMs = 120_000, clock = Date.now } = {}) {
    this.threshold = threshold;
    this.cooldownMs = cooldownMs;
    this.clock = clock;
  }
  isOpen(provider) { return (this.#state.get(provider)?.until ?? 0) > this.clock(); }
  async run(provider, task) {
    if (this.isOpen(provider)) throw new Error(`${provider} circuit open`);
    try {
      const result = await task();
      this.#state.delete(provider);
      return result;
    } catch (error) {
      if (error?.isTaskFailure === true) throw error;
      const current = this.#state.get(provider) ?? { failures: 0, until: 0 };
      const failures = current.failures + 1;
      this.#state.set(provider, { failures, until: failures >= this.threshold ? this.clock() + this.cooldownMs : 0 });
      throw error;
    }
  }
}

const PEM_KEY_RE = new RegExp(`-----B${'EGIN'} [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?(?:-----E${'ND'} [A-Z0-9 ]*PRIVATE KEY-----|$)`, 'g');

export function sanitizeProviderError(value, secrets = [], maxLength = 2048) {
  let text = String(value ?? '')
    .replace(/#< CLIXML[\s\S]*?(?:<\/Objs>|$)/gi, '')
    .replace(/<Objs[\s\S]*?<\/Objs>/gi, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  for (const secret of secrets) if (typeof secret === 'string' && secret.length >= 6) text = text.replaceAll(secret, '[REDACTED]');
  text = text
    .replace(PEM_KEY_RE, '[PRIVATE_KEY_REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._\-+/=]+/gi, '$1 [REDACTED]')
    .replace(/\b(?:gh[pousr]_|github_pat_|xox[baprs]-|xapp-|AIza|sk-(?:ant-|proj-)?|gsk_|nvapi-|ntn_|secret_|(?:cfut|cfat)_|ab_oauth_(?:refresh_)?)[\w-]{10,}/g, '[REDACTED]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED]')
    .replace(/(?:\bBot\s+)?\b\d{6,14}:[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]')
    .replace(/\b[\da-f]{32,}\b/gi, '[REDACTED]')
    .replace(/\b(password|passwd|passphrase|api[_-]?key|client[_-]?secret|refresh[_-]?token|access[_-]?token|secret|token)(["']?\s*[=:]\s*["']?)[^\s,;}"']+/gi, '$1$2[REDACTED]');
  if (text.length <= maxLength) return text;
  return text.slice(-maxLength);
}

export function buildDiagnosticErrorDetails({
  provider = null,
  stage = 'exec',
  mode = 'ask',
  exitCode = null,
  rootCause = '',
  stderr = '',
  stdout = '',
  secrets = [],
} = {}) {
  const cleanRoot = sanitizeProviderError(rootCause || stderr || stdout, secrets, 1024);
  const details = {
    provider,
    stage,
    mode,
    ...(exitCode !== null && exitCode !== undefined ? { exit_code: Number(exitCode) } : {}),
    root_cause: cleanRoot,
  };
  if (stderr) details.stderr_tail = sanitizeProviderError(stderr, secrets, 800);
  if (stdout) details.stdout_tail = sanitizeProviderError(stdout, secrets, 800);
  return details;
}

const UNSAFE_CMD_PATH_RE = /[\0\r\n&|<>^%!;]/;
const UNSAFE_CMD_ARG_RE = /[\0\r\n%!]/;

export function formatCmdExeCommandLine(cmdTarget, args = []) {
  const target = String(cmdTarget ?? '');
  if (!target || UNSAFE_CMD_PATH_RE.test(target)) {
    throw new Error('Unsafe Windows cmd wrapper path rejected');
  }
  const quoteToken = val => `"${String(val).replace(/"/g, '""')}"`;
  const tokens = [quoteToken(target)];
  for (const arg of args) {
    const str = String(arg ?? '');
    if (UNSAFE_CMD_ARG_RE.test(str)) {
      throw new Error('Unsafe Windows cmd wrapper argument rejected');
    }
    tokens.push(quoteToken(str));
  }
  return `"${tokens.join(' ')}"`;
}

/**
 * Resolve a CLI path on Windows without direct .cmd shell:false (CVE-2024-27980 EINVAL).
 * Prefers the underlying .js/.mjs/.cjs entrypoint with process.execPath when present,
 * otherwise wraps .cmd/.bat safely via COMSPEC /d /s /c.
 */
export function resolveWindowsCmdInvocation(candidatePath, {
  env = process.env,
  platform = process.platform,
  exists = existsSync,
  readShim = readFileSync,
} = {}) {
  const target = String(candidatePath ?? '');
  if (/\.(?:js|mjs|cjs)$/i.test(target)) {
    return { command: process.execPath, prefixArgs: [target], isCmdWrapper: false };
  }
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(target)) {
    try {
      const shimContent = readShim(target, 'utf8');
      const match = String(shimContent).match(/(?:%~?dp0%|%dp0%|\$basedir)[\\/]([^"'\r\n]+?\.(?:js|mjs|cjs))/i);
      if (match) {
        const resolvedJs = path.win32.resolve(path.win32.dirname(target), match[1]);
        if (exists(resolvedJs)) {
          return { command: process.execPath, prefixArgs: [resolvedJs], isCmdWrapper: false };
        }
      }
    } catch {}
    if (UNSAFE_CMD_PATH_RE.test(target)) {
      throw new Error('Unsafe Windows cmd wrapper path rejected');
    }
    const comspec = env?.COMSPEC || process.env.COMSPEC || 'cmd.exe';
    return { command: comspec, prefixArgs: ['/d', '/s', '/c'], cmdTarget: target, isCmdWrapper: true };
  }
  return { command: target, prefixArgs: [], isCmdWrapper: false };
}

export function createCmdSpawnWrapper(baseSpawn = spawn, comspec = process.env.COMSPEC || 'cmd.exe') {
  return (command, args, opts = {}) => baseSpawn(
    command,
    args,
    command === comspec ? { ...opts, windowsVerbatimArguments: true } : opts,
  );
}

/** Fire-and-forget async live-sync notification with bounded 5s timeout so event loops never stall. */
export function notifyLiveSyncAsync(liveSyncScript, harness, mode, repo, env = process.env) {
  if ((env?.BRIDGE_SKIP_SYNC_HOOK ?? process.env.BRIDGE_SKIP_SYNC_HOOK) === '1') return null;
  if (!liveSyncScript || !existsSync(liveSyncScript)) return null;
  const p = execFileAsync(process.execPath, [liveSyncScript, `--harness=${harness}`, `--mode=${mode}`, '--repo', repo], {
    windowsHide: true,
    timeout: 5000,
  }).catch(() => {});
  return p;
}
