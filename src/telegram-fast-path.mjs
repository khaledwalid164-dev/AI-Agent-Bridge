// Tier-0 deterministic Telegram fast-path (Instinct proposal, Khaled-approved).
//
// Scope is deliberately tiny: whole-message exact matches for greeting,
// /help, /agents, status, and time only. Anything else — including a
// complex question that merely contains a greeting/help word — returns
// null and escalates to normal dispatch unchanged. The caller enforces
// the owner-allowlist gate BEFORE calling the reply builder and records
// a `telegram_fast_path` audit event per decision (handled / denied /
// escalated candidates never leak fast-path info to non-owners).
//
// Replies are the bridge speaking as itself: never impersonating
// muse/instinct/dot, never invoking tools/actions, never carrying
// secret names or values. Named-agent gates (/muse|/instinct|/dot,
// exact-'1', default-off, fallback:false) and media/link rules
// (19.5MiB direct, 19.5-100MiB queue, >100MiB refuse) are untouched.
import { commandSuffixAllowed, telegramAgentStatus } from './telegram-agents.mjs';
import { isConsensusModeEnabled, isDualConsensusEnabled } from './dual-consensus.mjs';

export const TELEGRAM_FAST_PATH_INTENTS = Object.freeze(['greeting', 'help', 'agents', 'status', 'time']);

// Normalized whole-message forms (see normalizeFastPathText): Arabic
// hamza/ya/ta-marbuta folded, diacritics/tatweel stripped, trailing
// punctuation stripped, whitespace collapsed, Latin lowercased.
const FAST_PATH_PHRASES = Object.freeze({
  greeting: new Set([
    'hi', 'hello', 'hey', 'hola', 'salam',
    'السلام عليكم', 'سلام', 'اهلا', 'اهلا وسهلا', 'مرحبا',
    'صباح الخير', 'مساء الخير', 'ازيك', 'عامل ايه', 'عامله ايه',
    'اخبارك', 'هاي', 'هلو',
  ]),
  help: new Set(['/help', 'help', 'مساعده', 'المساعده', '/مساعده']),
  agents: new Set(['/agents']),
  status: new Set(['/status', 'status', 'الحاله', 'حاله', 'حاله البريدج', 'ايه الحاله', 'bridge status']),
  time: new Set([
    '/time', 'time', 'الوقت', 'الوقت دلوقتي', 'الساعه', 'الساعه كام',
    'كم الساعه', 'دلوقتي الساعه كام', 'what time is it',
  ]),
});

export function normalizeFastPathText(text) {
  return String(text ?? '')
    .replace(/[​-‏‪-‮⁦-⁩﻿]/g, '')
    .replace(/[ً-ٰٟ]/g, '')
    .replace(/ـ/g, '')
    .replace(/[إأآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .trim()
    .replace(/^／/, '/')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[!?.؟،,;:~]+$/u, '')
    .trim();
}

// Returns { intent } for an exact Tier-0 whole-message match, else null
// (escalate). Slash commands may carry an @BotName suffix but no args:
// '/help me deploy' is a task, not Tier-0.
export function classifyTelegramFastPath(text, expectedBotUsername) {
  let normalized = normalizeFastPathText(text);
  if (!normalized || normalized.length > 64) return null;
  const slash = normalized.match(/^\/(help|agents|status|time)(?:@([a-z0-9_]+))?$/);
  if (slash) {
    if (!commandSuffixAllowed(slash[2], expectedBotUsername)) return null;
    normalized = `/${slash[1]}`;
  }
  for (const intent of TELEGRAM_FAST_PATH_INTENTS) {
    if (FAST_PATH_PHRASES[intent].has(normalized)) return { intent };
  }
  return null;
}

function agentLines(env) {
  return telegramAgentStatus(env).map(a => `${a.command} ${a.display_name}: ${a.enabled ? 'enabled' : 'disabled'}`);
}

// Deterministic reply builder. `now` is injectable for proof tests.
// Owner-only by caller contract; contains no secret names/values, no
// tool/action claims, and identifies as the bridge fast-path itself.
export function buildTelegramFastPathReply(intent, { env = {}, now = Date.now(), arabic = false } = {}) {
  switch (intent) {
    case 'greeting':
      return arabic
        ? 'أهلاً بيك! أنا الـ bridge نفسه (رد Tier-0 سريع — مش Muse ولا Instinct ولا dot). ابعت /help للأوامر، أو اكتب مهمتك على طول وهتتوجّه للمسار العادي.'
        : 'Hello! This is the bridge itself (Tier-0 fast-path reply — not Muse, Instinct, or dot). Send /help for commands, or just write your task and it routes through normal dispatch.';
    case 'help':
      return arabic
        ? [
          'أوامر الـ bridge (Tier-0، للمالك بس):',
          '/help — المساعدة دي',
          '/agents — حالة Muse / Instinct / dot (مفعّل/معطّل)',
          '/status — حالة بوابات الوكلاء',
          '/time — الوقت الحالي (القاهرة + UTC)',
          '/muse <مهمة> · /instinct <مهمة> · /dot <مهمة> — توجيه مباشر لوكيل مسمّى (لازم يكون مفعّل، وبدون بديل)',
          '/both <سؤال> — إجماع Muse+Instinct (لازم يكون مفعّل)',
          'أي حاجة تانية بتروح للمسار العادي زي ما هي. الميديا: لحد 19.5MiB قراءة مباشرة، 19.5-100MiB بتتخزن كمرجع queued_unread، وأكبر من 100MiB بتترفض صراحة.',
        ].join('\n')
        : [
          'Bridge commands (Tier-0, owner-only):',
          '/help — this help',
          '/agents — Muse / Instinct / dot gate state (enabled/disabled)',
          '/status — agent gate status',
          '/time — current time (Cairo + UTC)',
          '/muse <task> · /instinct <task> · /dot <task> — direct routing to a named agent (must be enabled, no substitute)',
          '/both <question> — Muse+Instinct consensus (must be enabled)',
          '/trio <question> — Muse+Instinct+dot consensus · /quad <question> — +ChatGPT (must be enabled)',
          'Anything else goes through normal dispatch unchanged. Media: up to 19.5MiB read directly, 19.5-100MiB queued as a queued_unread reference, over 100MiB refused explicitly.',
        ].join('\n');
    case 'agents': {
      const lines = agentLines(env);
      lines.push(`/both Muse+Instinct consensus: ${isDualConsensusEnabled(env) ? 'enabled' : 'disabled'}`);
      lines.push(`/trio Muse+Instinct+dot consensus: ${isConsensusModeEnabled('trio', env) ? 'enabled' : 'disabled'}`);
      lines.push(`/quad Muse+Instinct+dot+ChatGPT consensus: ${isConsensusModeEnabled('quad', env) ? 'enabled' : 'disabled'}`);
      return `Bridge agents:\n${lines.join('\n')}`;
    }
    case 'status':
      return arabic
        ? `حالة بوابات الوكلاء (Tier-0):\n${agentLines(env).join('\n')}\nأي مهمة حقيقية بتروح للمسار العادي؛ الرد ده من الـ bridge نفسه ومش بيستخدم أي أدوات.`
        : `Agent gate status (Tier-0):\n${agentLines(env).join('\n')}\nReal tasks go through normal dispatch; this reply is the bridge itself and uses no tools.`;
    case 'time': {
      const date = new Date(now);
      const cairo = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Africa/Cairo', dateStyle: 'full', timeStyle: 'medium', hour12: false,
      }).format(date);
      return arabic
        ? `الوقت دلوقتي — القاهرة: ${cairo} (Africa/Cairo) · UTC: ${date.toISOString()}`
        : `Current time — Cairo: ${cairo} (Africa/Cairo) · UTC: ${date.toISOString()}`;
    }
    default:
      return null;
  }
}
