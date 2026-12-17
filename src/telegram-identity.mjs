// Expand-2051 A monolith extraction: Telegram identity/welcome helpers
// moved verbatim out of src/ingress.mjs. ingress.mjs re-exports
// TELEGRAM_CHANNEL_INSTRUCTION; behaviour unchanged.
import { TELEGRAM_QUALITY_INSTRUCTION } from './telegram-format.mjs';
import { isArabicTelegramUser } from './telegram-media-prompt.mjs';
import { buildPersonalizationPromptContext } from './personalization.mjs';

export function buildTelegramPersonalizationHint(userContext = {}) {
  return buildPersonalizationPromptContext(userContext);
}

export function maskTelegramHandle(username) {
  if (typeof username !== 'string' || !username) return 'unknown';
  return `user****${username.slice(-2)}`;
}

export function telegramDisplayName(from = {}) {
  const name = [from.first_name, from.last_name].filter(value => typeof value === 'string' && value.trim()).join(' ').trim();
  if (name) return name.slice(0, 160);
  if (typeof from.username === 'string' && from.username.trim()) return `@${from.username.replace(/^@/, '').slice(0, 64)}`;
  return String(from.id ?? 'unknown').slice(0, 128);
}

export function telegramPromptName(from = {}) {
  return [from.first_name, from.last_name].filter(value => typeof value === 'string' && value.trim()).join(' ').trim() || 'the user';
}

export function sharedTelegramPhone(message, chatId, userId) {
  const contact = message.contact;
  if (typeof contact?.phone_number !== 'string' || !contact.phone_number.trim()) return null;
  const sharedWithSender = contact.user_id != null && String(contact.user_id) === userId;
  const sharedInPrivateChat = contact.user_id == null && String(chatId) === userId;
  return sharedWithSender || sharedInPrivateChat ? contact.phone_number.trim().slice(0, 64) : null;
}

// Thin wrapper over the shared sender in reply-delivery.mjs
// (Track C union: ingress logic moved verbatim there). Exported
// signature and boolean return preserved for all callers/tests.

export function telegramWelcomeKeyboard() {
  return { inline_keyboard: [
    [{ text: 'العربية', callback_data: 'lang:ar' }, { text: 'English', callback_data: 'lang:en' }],
    [{ text: '✨ Recommendations', callback_data: 'rec:run' }],
  ] };
}



export function telegramContactSavedReply(from, displayName) {
  const arabic = isArabicTelegramUser(from, displayName);
  return arabic
    ? `شكراً يا ${displayName}! تم حفظ رقمك واسمك بدون أي تسجيل دخول — أرسل رسالتك أو ملفك أو صوتك الآن.`
    : `Thanks, ${displayName}! Your name and number are saved with no login needed — send a message, voice note, photo, or file anytime.`;
}

export function telegramWelcome(from, displayName, { hasRealName = true } = {}) {
  const arabic = isArabicTelegramUser(from, displayName);
  if (arabic) {
    const nameHint = hasRealName ? '' : ' لإضافة اسمك المفضل في ملفك الشخصي، أرسل لي: "اسمي ...".';
    return `أهلاً ${displayName}! لا تحتاج إلى تسجيل دخول — يتم حفظ معرّف تيليجرام واسمك تلقائياً في ملفك الشخصي لتخصيص التوصيات والمهام المجدولة لك.${nameHint} أرسل نصاً أو رسالة صوتية أو صورة أو فيديو أو ملفاً في أي وقت، وسأساعدك.`;
  }
  const nameHint = hasRealName ? '' : ' To set your preferred name, just reply with "my name is ...".';
  return `Welcome, ${displayName}! No login is needed — your Telegram ID/number and name are saved automatically in your personal profile to customize recommendations and scheduled plans.${nameHint} Send me text, a voice note, photo, video, or file anytime, and I’ll help.`;
}

export function telegramFirstUseNotice(from, displayName, { hasRealName = true } = {}) {
  const arabic = isArabicTelegramUser(from, displayName);
  if (arabic) {
    const namePrompt = hasRealName ? '' : ' ويمكنك إخباري باسمك المفضل عبر إرسال "اسمي ...".';
    return `مرحباً ${displayName}! تم إنشاء ملفك الشخصي تلقائياً باستخدام معرّف تيليجرام واسمك بدون تسجيل دخول أو كلمة مرور لتخصيص التوصيات والمهام لك.${namePrompt}`;
  }
  const namePrompt = hasRealName ? '' : ' You can also reply with "my name is ..." anytime to set your preferred name.';
  return `Hi ${displayName}! Your personal profile was created automatically using your Telegram ID/number and name (no login or password needed) to personalize recommendations and tasks.${namePrompt}`;
}

export const TELEGRAM_AGENT_GUARDRAIL = 'Never claim you can enable, disable, or toggle agents or /enable status, and never mention /muse, /instinct, /dot, or /quad enablement unless the user explicitly asks about them.';

export const TELEGRAM_TEXT_CHANNEL_INSTRUCTION = `Telegram channel context: The user is messaging from mobile (Android/iOS) or desktop. Never ask for or mention local PC filesystem paths (C:, E:, /home, or server drives). Fully OS-agnostic. ${TELEGRAM_AGENT_GUARDRAIL} No media is attached to this message: do not ask for, offer to analyze, or reference photos, videos, or files. Keep replies fast, natural, concise, and tailored to the user’s language (Arabic/English) and interests. ${TELEGRAM_QUALITY_INSTRUCTION}`;

export const TELEGRAM_CHANNEL_INSTRUCTION = `Telegram channel context: The user is messaging from mobile (Android/iOS) or desktop. Never ask for or mention local PC filesystem paths (C:, E:, /home, or server drives). Fully OS-agnostic. ${TELEGRAM_AGENT_GUARDRAIL} All media/file/sticker types are accepted up to 19.5MB (the cloud Telegram Bot API download ceiling is 20MB; larger files such as 100MB cannot be downloaded by a cloud bot at all). If attached media is unreadable (media_unreadable marker), a link is unreadable (link_unreadable marker), or a file exceeds 19.5MB (accepted up to 100MiB as a queued reference for the local daemon/named agent, not yet read), tell the user honestly in their language, or ask for a compressed copy/direct HTTPS link for immediate analysis; never invent media or link contents you could not read. Keep replies fast, natural, concise, and tailored to the user’s language (Arabic/English) and interests. ${TELEGRAM_QUALITY_INSTRUCTION}`;
