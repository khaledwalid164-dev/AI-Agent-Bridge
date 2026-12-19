// Codex command hooks receive a JSON event on stdin; direct CLI commands retain
// their original human-readable output. A hook response must not grant tools.
const EVENTS = Object.freeze({ 'session-start': 'SessionStart', 'pre-tool': 'PreToolUse', stop: 'Stop' });

export function codexHookEvent(harness, mode, input) {
  if (harness !== 'codex' || !Object.hasOwn(EVENTS, mode)) return null;
  try {
    const data = JSON.parse(input);
    return data?.hook_event_name === EVENTS[mode] ? EVENTS[mode] : null;
  } catch { return null; }
}
export function codexHookOutput(event, { summary = '', session_context = '', chat_delta = [] } = {}, { quiet = false } = {}) {
  if (quiet || event === 'Stop') return {};
  let context = '';
  if (event === 'SessionStart') context = [summary, session_context].filter(Boolean).join('\n');
  if (event === 'PreToolUse' && Array.isArray(chat_delta) && chat_delta.length) {
    context = `[LIVE-CHAT-DELTA] ${chat_delta.length} new message(s):\n${chat_delta.map(line => `- ${line}`).join('\n')}`;
  }
  return context ? { hookSpecificOutput: { hookEventName: event, additionalContext: context } } : {};
}
