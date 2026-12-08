#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")/.."
: "${CODEX_HOME:?Set CODEX_HOME to an isolated directory provisioned by official ChatGPT sign-in}"
case "$(env -u OPENAI_API_KEY -u CODEX_API_KEY codex login status 2>&1)" in
  *"Logged in using ChatGPT"*) ;;
  *) echo 'BRIDGE-005 requires an authenticated ChatGPT subscription session.' >&2; exit 1 ;;
esac

evidence_dir="$(mktemp -d)"
trap 'rm -rf -- "$evidence_dir"' EXIT
if ! env -u OPENAI_API_KEY -u CODEX_API_KEY timeout 240s codex --ask-for-approval never exec \
  -m gpt-6-luna -c model_reasoning_effort="low" \
  --sandbox read-only --ephemeral --json \
  --output-schema fixtures/bridge-005.schema.json \
  --output-last-message "$evidence_dir/result.json" \
  'Read only fixtures/bridge-005.txt and return the value written in the file as the JSON value field.' \
  >"$evidence_dir/events.jsonl" 2>"$evidence_dir/stderr"; then
  echo 'BRIDGE-005 Codex invocation failed. Check subscription authentication and runner connectivity.' >&2
  exit 1
fi

node --input-type=module - "$evidence_dir/result.json" <<'JS'
import { readFileSync } from 'node:fs';
const result = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (result.value !== 'BRIDGE-005-OK') throw new Error('BRIDGE-005 returned an unexpected result');
console.log(JSON.stringify({ test: 'BRIDGE-005', result: result.value, verifiedAt: new Date().toISOString() }));
JS
