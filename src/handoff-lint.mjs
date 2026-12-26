// Zero-dependency, browser- and Node.js-compatible (>= 24) AI handoff & prompt cache linter.
// Uses strictly linear O(n) scanning (no backtracking regexes) to keep CI and browser runs ReDoS-safe.

const TOKEN_INFO_THRESHOLD = 2000;
const TOKEN_WARN_THRESHOLD = 4000;
const TOKEN_ERROR_THRESHOLD = 8000;
const VOLATILE_PREFIX_RATIO = 0.35;
const MAX_FINDINGS_PER_RULE = 3;

const VOLATILE_HEADERS = Object.freeze([
  'current time:',
  'session id:',
  'timestamp:',
  'request id:',
  'run id:',
  'trace id:',
  'date:',
]);

// Construct prefix patterns dynamically so static secret scanners never false-positive on source.
const SECRET_RULES = Object.freeze([
  { id: 'secret-openai-style', label: 'sk-* key', prefix: ['sk', '-'].join(''), minTail: 16, mode: 'token' },
  { id: 'secret-google-api', label: 'AIza* key', prefix: ['AI', 'za'].join(''), minTail: 20, mode: 'token' },
  { id: 'secret-github-pat', label: 'github_pat_* token', prefix: ['github_', 'pat_'].join(''), minTail: 16, mode: 'token' },
  { id: 'secret-github-p', label: 'ghp_* token', prefix: ['gh', 'p_'].join(''), minTail: 16, mode: 'token' },
  { id: 'secret-github-o', label: 'gho_* token', prefix: ['gh', 'o_'].join(''), minTail: 16, mode: 'token' },
  { id: 'secret-github-u', label: 'ghu_* token', prefix: ['gh', 'u_'].join(''), minTail: 16, mode: 'token' },
  { id: 'secret-github-s', label: 'ghs_* token', prefix: ['gh', 's_'].join(''), minTail: 16, mode: 'token' },
  { id: 'secret-github-r', label: 'ghr_* token', prefix: ['gh', 'r_'].join(''), minTail: 16, mode: 'token' },
  { id: 'secret-slack-b', label: 'xoxb-* token', prefix: ['xox', 'b-'].join(''), minTail: 16, mode: 'token' },
  { id: 'secret-slack-p', label: 'xoxp-* token', prefix: ['xox', 'p-'].join(''), minTail: 16, mode: 'token' },
  { id: 'secret-slack-a', label: 'xoxa-* token', prefix: ['xox', 'a-'].join(''), minTail: 16, mode: 'token' },
  { id: 'secret-aws-key', label: 'AKIA* key id', prefix: ['AK', 'IA'].join(''), minTail: 16, mode: 'upperAlnum' },
  { id: 'secret-notion', label: 'ntn_* token', prefix: ['nt', 'n_'].join(''), minTail: 16, mode: 'token' },
  { id: 'secret-groq', label: 'gsk_* key', prefix: ['gs', 'k_'].join(''), minTail: 16, mode: 'token' },
  { id: 'secret-nvidia', label: 'nvapi-* key', prefix: ['nva', 'pi-'].join(''), minTail: 16, mode: 'token' },
]);

const PRIVATE_KEY_BEGIN = ['-----BEGIN', ' '].join('');
const PRIVATE_KEY_END = ['PRIVATE ', 'KEY-----'].join('');

const SCOPE_CUES = Object.freeze([
  'scope',
  'do not',
  "don't",
  'must not',
  'never ',
  'boundary',
  'boundaries',
  'out of scope',
  'only edit',
  'disjoint',
  'constraints',
]);

const STOP_CUES = Object.freeze([
  'stop',
  'blocked',
  'escalat',
  'fail closed',
  'fail-closed',
  'abort',
  'done when',
  'exit condition',
  'timeout',
  'halt',
]);

const VERIFY_CUES = Object.freeze([
  'verify',
  'verification',
  'npm test',
  'node --test',
  'pytest',
  'cargo test',
  'assert',
  'evidence',
  'test suite',
  'check ',
  'lint',
]);

function isDigitCode(c) {
  return c >= 48 && c <= 57;
}

function isHexCode(c) {
  return isDigitCode(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isUpperAlnumCode(c) {
  return isDigitCode(c) || (c >= 65 && c <= 90);
}

function isTokenCharCode(c) {
  return (
    isDigitCode(c) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 || // _
    c === 45 // -
  );
}

function isIdentCharCode(c) {
  return isDigitCode(c) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function matchesIsoTimestampAt(line, i) {
  // YYYY-MM-DDTHH:MM (16 chars)
  if (i + 16 > line.length) return false;
  return (
    isDigitCode(line.charCodeAt(i)) &&
    isDigitCode(line.charCodeAt(i + 1)) &&
    isDigitCode(line.charCodeAt(i + 2)) &&
    isDigitCode(line.charCodeAt(i + 3)) &&
    line.charCodeAt(i + 4) === 45 &&
    isDigitCode(line.charCodeAt(i + 5)) &&
    isDigitCode(line.charCodeAt(i + 6)) &&
    line.charCodeAt(i + 7) === 45 &&
    isDigitCode(line.charCodeAt(i + 8)) &&
    isDigitCode(line.charCodeAt(i + 9)) &&
    (line.charCodeAt(i + 10) === 84 || line.charCodeAt(i + 10) === 116) &&
    isDigitCode(line.charCodeAt(i + 11)) &&
    isDigitCode(line.charCodeAt(i + 12)) &&
    line.charCodeAt(i + 13) === 58 &&
    isDigitCode(line.charCodeAt(i + 14)) &&
    isDigitCode(line.charCodeAt(i + 15))
  );
}

const UUID_SEGMENTS = Object.freeze([8, 4, 4, 4, 12]);

function matchesUuidAt(line, start) {
  // 8-4-4-4-12 (36 chars), bounded on both sides so longer hex blobs do not match.
  if (start + 36 > line.length) return false;
  if (start > 0 && isIdentCharCode(line.charCodeAt(start - 1))) return false;
  if (start + 36 < line.length && isIdentCharCode(line.charCodeAt(start + 36))) return false;
  let pos = start;
  for (let s = 0; s < UUID_SEGMENTS.length; s += 1) {
    const segLen = UUID_SEGMENTS[s];
    for (let k = 0; k < segLen; k += 1) {
      if (!isHexCode(line.charCodeAt(pos + k))) return false;
    }
    pos += segLen;
    if (s < UUID_SEGMENTS.length - 1) {
      if (line.charCodeAt(pos) !== 45) return false;
      pos += 1;
    }
  }
  return true;
}

function stripLeadingMarkdownPrefix(trimmedLower) {
  let i = 0;
  while (i < trimmedLower.length) {
    const ch = trimmedLower.charCodeAt(i);
    if (ch === 35 || ch === 45 || ch === 42 || ch === 62 || ch === 32 || ch === 9) {
      i += 1;
    } else {
      break;
    }
  }
  return trimmedLower.slice(i);
}

function findSecretRuleOnLine(line) {
  const beginIdx = line.indexOf(PRIVATE_KEY_BEGIN);
  if (beginIdx !== -1 && line.indexOf(PRIVATE_KEY_END, beginIdx + PRIVATE_KEY_BEGIN.length) !== -1) {
    return { id: 'secret-private-key', label: 'private key block' };
  }
  for (let r = 0; r < SECRET_RULES.length; r += 1) {
    const rule = SECRET_RULES[r];
    let searchFrom = 0;
    while (searchFrom < line.length) {
      const idx = line.indexOf(rule.prefix, searchFrom);
      if (idx === -1) break;
      if (idx === 0 || !isIdentCharCode(line.charCodeAt(idx - 1))) {
        const tailStart = idx + rule.prefix.length;
        let tailLen = 0;
        if (rule.mode === 'upperAlnum') {
          while (tailStart + tailLen < line.length && isUpperAlnumCode(line.charCodeAt(tailStart + tailLen))) {
            tailLen += 1;
          }
          const endPos = tailStart + tailLen;
          if (tailLen === rule.minTail && (endPos >= line.length || !isIdentCharCode(line.charCodeAt(endPos)))) {
            return rule;
          }
        } else {
          while (tailStart + tailLen < line.length && isTokenCharCode(line.charCodeAt(tailStart + tailLen))) {
            tailLen += 1;
            if (tailLen >= rule.minTail) return rule;
          }
        }
      }
      searchFrom = idx + rule.prefix.length;
    }
  }
  return null;
}

function hasAnyCue(lowerText, cues) {
  for (let i = 0; i < cues.length; i += 1) {
    if (lowerText.includes(cues[i])) return true;
  }
  return false;
}

function computeScore(findings) {
  let score = 100;
  for (let i = 0; i < findings.length; i += 1) {
    const sev = findings[i].severity;
    if (sev === 'error') score -= 25;
    else if (sev === 'warn') score -= 10;
    else score -= 3;
  }
  return Math.max(0, Math.min(100, score));
}

export function lintHandoffPrompt(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  const approxTokens = normalized.length === 0 ? 0 : Math.ceil(normalized.length / 4);
  const findings = [];

  if (normalized.trim().length === 0) {
    findings.push({
      id: 'empty-prompt',
      severity: 'warn',
      line: 1,
      message: 'Prompt is empty; provide static instructions first and volatile context at the tail.',
    });
    const score = computeScore(findings);
    return {
      ok: true,
      score,
      approxTokens: 0,
      findings,
      summary: `OK (score ${score}/100, ~0 tokens, 0 errors, 1 warn, 0 info).`,
    };
  }

  // 1. Token bloat checks
  if (approxTokens > TOKEN_ERROR_THRESHOLD) {
    findings.push({
      id: 'token-bloat-error',
      severity: 'error',
      line: 1,
      message: `Estimated prompt size (~${approxTokens} tokens) exceeds ${TOKEN_ERROR_THRESHOLD} tokens; trim or move reference docs behind targeted file reads.`,
    });
  } else if (approxTokens > TOKEN_WARN_THRESHOLD) {
    findings.push({
      id: 'token-bloat-warn',
      severity: 'warn',
      line: 1,
      message: `Estimated prompt size (~${approxTokens} tokens) exceeds ${TOKEN_WARN_THRESHOLD} tokens; consider compacting static instructions.`,
    });
  } else if (approxTokens > TOKEN_INFO_THRESHOLD) {
    findings.push({
      id: 'token-bloat-info',
      severity: 'info',
      line: 1,
      message: `Estimated prompt size (~${approxTokens} tokens) exceeds ${TOKEN_INFO_THRESHOLD} tokens; monitor prefix cache cost.`,
    });
  }

  const lines = normalized.split('\n');
  const prefixLimit = Math.ceil(normalized.length * VOLATILE_PREFIX_RATIO);
  const ruleCounts = Object.create(null);
  const addCapped = (entry) => {
    const count = ruleCounts[entry.id] || 0;
    if (count >= MAX_FINDINGS_PER_RULE) return;
    ruleCounts[entry.id] = count + 1;
    findings.push(entry);
  };

  let offset = 0;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNum = idx + 1;
    const inPrefix = offset < prefixLimit;

    // 2. Secret-literal hygiene across the entire prompt (never echo the value!)
    const secretHit = findSecretRuleOnLine(line);
    if (secretHit) {
      addCapped({
        id: 'secret-literal-detected',
        severity: 'error',
        line: lineNum,
        message: `Possible secret literal (${secretHit.label}) detected; replace with an environment variable or secret NAME only.`,
      });
    }

    // 3. KV / Prefix cache stability checks in the first 35% of the prompt
    if (inPrefix) {
      const stripped = stripLeadingMarkdownPrefix(line.trim().toLowerCase());
      let headerHit = false;
      for (let h = 0; h < VOLATILE_HEADERS.length; h += 1) {
        if (stripped.startsWith(VOLATILE_HEADERS[h])) {
          headerHit = true;
          addCapped({
            id: 'volatile-prefix-header',
            severity: 'warn',
            line: lineNum,
            message: `Volatile header "${VOLATILE_HEADERS[h]}" appears in the first 35% of the prompt; move volatile metadata to the tail to preserve KV/prefix caching.`,
          });
          break;
        }
      }

      if (!headerHit || (ruleCounts['volatile-prefix-timestamp'] || 0) < MAX_FINDINGS_PER_RULE) {
        const scanEnd = Math.min(line.length, Math.max(0, prefixLimit - offset));
        let foundTs = false;
        let foundUuid = false;
        for (let i = 0; i < scanEnd; i += 1) {
          if (!foundTs && matchesIsoTimestampAt(line, i)) {
            foundTs = true;
            addCapped({
              id: 'volatile-prefix-timestamp',
              severity: 'warn',
              line: lineNum,
              message: 'ISO timestamp (YYYY-MM-DDTHH:MM) found in the first 35% of the prompt; move timestamps to the tail to keep prefix cache hits high.',
            });
          }
          if (!foundUuid && matchesUuidAt(line, i)) {
            foundUuid = true;
            addCapped({
              id: 'volatile-prefix-uuid',
              severity: 'warn',
              line: lineNum,
              message: 'UUID found in the first 35% of the prompt; move per-run IDs to the tail to keep prefix cache hits high.',
            });
          }
          if (foundTs && foundUuid) break;
        }
      }
    }

    offset += line.length + 1;
  }

  // 4. Handoff contract invariants (gentle info hints for AGENTS.md / CLAUDE.md prompts)
  const lowerAll = normalized.toLowerCase();
  if (!hasAnyCue(lowerAll, SCOPE_CUES)) {
    findings.push({
      id: 'missing-scope-boundary',
      severity: 'info',
      line: 1,
      message: 'No scope boundary cue found (e.g., "Scope", "Do NOT", "Only edit").',
    });
  }
  if (!hasAnyCue(lowerAll, STOP_CUES)) {
    findings.push({
      id: 'missing-stop-condition',
      severity: 'info',
      line: 1,
      message: 'No stop condition cue found (e.g., "Stop when", "Blocked", "Fail closed").',
    });
  }
  if (!hasAnyCue(lowerAll, VERIFY_CUES)) {
    findings.push({
      id: 'missing-verification-cue',
      severity: 'info',
      line: 1,
      message: 'No verification command cue found (e.g., "npm test", "node --test", "Verify").',
    });
  }

  let errors = 0;
  let warns = 0;
  let infos = 0;
  for (let i = 0; i < findings.length; i += 1) {
    if (findings[i].severity === 'error') errors += 1;
    else if (findings[i].severity === 'warn') warns += 1;
    else infos += 1;
  }
  const ok = errors === 0;
  const score = computeScore(findings);
  const summary = `${ok ? 'OK' : 'FAIL'} (score ${score}/100, ~${approxTokens} tokens, ${errors} error, ${warns} warn, ${infos} info).`;
  return { ok, score, approxTokens, findings, summary };
}

async function runCli() {
  const [{ readFileSync }, { resolve }, { fileURLToPath }] = await Promise.all([
    import('node:fs'),
    import('node:path'),
    import('node:url'),
  ]);
  const selfPath = fileURLToPath(import.meta.url);
  if (!process.argv[1] || resolve(process.argv[1]) !== resolve(selfPath)) return;

  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const useStdin = args.includes('--stdin');
  const fileArgs = args.filter((a) => !a.startsWith('-'));

  let input;
  let label;
  try {
    if (useStdin) {
      input = readFileSync(0, 'utf8');
      label = '<stdin>';
    } else if (fileArgs.length === 1) {
      label = fileArgs[0];
      input = readFileSync(label, 'utf8');
    } else {
      console.error('Usage: node src/handoff-lint.mjs <file> [--json] | node src/handoff-lint.mjs --stdin [--json]');
      process.exit(1);
      return;
    }
  } catch (err) {
    console.error(`handoff-lint: failed to read input: ${err.message}`);
    process.exit(1);
    return;
  }

  const report = lintHandoffPrompt(input);
  if (asJson) {
    console.log(JSON.stringify({ source: label, ...report }, null, 2));
  } else {
    console.log(`[handoff-lint] ${label}: ${report.summary}`);
    for (const f of report.findings) {
      console.log(`  L${f.line} [${f.severity.toUpperCase()}] ${f.id}: ${f.message}`);
    }
  }
  if (!report.ok) process.exit(1);
}

if (typeof process !== 'undefined' && Array.isArray(process.argv) && process.argv[1]) {
  const isNodeCli = !globalThis.window && !globalThis.document;
  if (isNodeCli) {
    await runCli();
  }
}
