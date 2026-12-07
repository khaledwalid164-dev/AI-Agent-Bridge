// Pin each CLI invocation to the workspace-approved ceiling without editing user config.
export const CODEX_CAP_ARGS = Object.freeze([
  '-c', 'model="gpt-6-luna"',
  '-c', 'model_reasoning_effort="low"',
]);
