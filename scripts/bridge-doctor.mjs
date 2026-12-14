#!/usr/bin/env node
import { access, copyFile, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MAX_SKILL_DESCRIPTION_CHARS = 600;
export const MAX_SKILL_BODY_LINES = 200;

const base = 'https://ai-agent-bridge.khaledwalid164.workers.dev';
const workspaceRoot = process.env.AI_BRIDGE_WORKSPACE ?? (process.platform === 'win32' ? 'E:\\AI-Workspace' : path.join(os.tmpdir(), 'ai-agent-bridge'));
const gooseExecutable = process.platform === 'win32' ? 'goose.exe' : 'goose';
const requiredDirs = ['logs', 'state', 'tmp', 'worktrees', 'backups', 'models', 'chemeng-runs', 'outputs']
  .map(dir => path.join(workspaceRoot, dir));

function stripYamlQuotes(value) {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).replace(/\\(["'])/g, '$1').trim();
  }
  return trimmed;
}

/**
 * Parse YAML frontmatter fields (`name`, `description`) and markdown body from a SKILL.md document.
 */
export function parseSkillFrontmatter(raw) {
  const normalized = String(raw ?? '').replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
  if (!match) {
    return { hasFrontmatter: false, name: '', description: '', body: normalized };
  }

  const lines = match[1].split('\n');
  const fields = {};
  for (let i = 0; i < lines.length; i += 1) {
    const keyMatch = lines[i].match(/^([A-Za-z0-9_-]+):(.*)$/);
    if (!keyMatch) continue;
    const key = keyMatch[1];
    const rawVal = keyMatch[2].trim();

    if (/^[>|][-+]?$/.test(rawVal)) {
      const literal = rawVal.startsWith('|');
      const blockLines = [];
      while (i + 1 < lines.length && (lines[i + 1].trim() === '' || /^\s+/.test(lines[i + 1]))) {
        i += 1;
        blockLines.push(lines[i]);
      }
      const indents = blockLines.filter(l => l.trim() !== '').map(l => l.match(/^(\s*)/)[1].length);
      const minIndent = indents.length ? Math.min(...indents) : 0;
      const stripped = blockLines.map(l => (l.trim() === '' ? '' : l.slice(minIndent)));
      fields[key] = (literal ? stripped.join('\n') : stripped.map(l => l.trim()).join(' ').replace(/\s+/g, ' ')).trim();
      continue;
    }

    if (rawVal === '') {
      const contLines = [];
      let j = i;
      while (j + 1 < lines.length && /^\s+/.test(lines[j + 1])) {
        const nextLine = lines[j + 1].trim();
        if (!nextLine || nextLine.startsWith('-') || /^[A-Za-z0-9_-]+:/.test(nextLine)) break;
        j += 1;
        contLines.push(nextLine);
      }
      i = j;
      fields[key] = contLines.join(' ').trim();
      continue;
    }

    const contLines = [stripYamlQuotes(rawVal)];
    if (!rawVal.startsWith('"') && !rawVal.startsWith("'")) {
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        const nextLine = lines[i + 1].trim();
        if (!nextLine || nextLine.startsWith('-') || /^[A-Za-z0-9_-]+:/.test(nextLine)) break;
        i += 1;
        contLines.push(nextLine);
      }
    }
    fields[key] = contLines.join(' ').trim();
  }

  return {
    hasFrontmatter: true,
    name: String(fields.name ?? '').trim(),
    description: String(fields.description ?? '').trim(),
    body: match[2],
  };
}

/**
 * Lint `.agents/skills/<name>/SKILL.md` files for valid frontmatter, concise descriptions, and body length telemetry.
 */
export async function lintSkillsDirectory(
  skillsDir = path.join(repoRoot, '.agents', 'skills'),
  { maxDescriptionChars = MAX_SKILL_DESCRIPTION_CHARS, maxBodyLines = MAX_SKILL_BODY_LINES } = {},
) {
  const dirStat = await stat(skillsDir).catch(() => null);
  if (!dirStat || !dirStat.isDirectory()) {
    return { dir: skillsDir, exists: false, total: 0, passed: 0, warnings: 0, errors: 0, ok: true, items: [] };
  }

  const entries = (await readdir(skillsDir, { withFileTypes: true }))
    .filter(entry => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  const items = [];
  for (const entry of entries) {
    const skillPath = path.join(skillsDir, entry.name, 'SKILL.md');
    const exists = await access(skillPath).then(() => true).catch(() => false);
    if (!exists) continue;

    const raw = await readFile(skillPath, 'utf8');
    const parsed = parseSkillFrontmatter(raw);
    const bodyTrimmed = parsed.body.replace(/\r\n/g, '\n').replace(/\n$/, '');
    const bodyLines = bodyTrimmed.length === 0 ? 0 : bodyTrimmed.split('\n').length;
    const itemErrors = [];
    const itemWarnings = [];

    if (!parsed.hasFrontmatter) {
      itemErrors.push('missing_frontmatter');
    } else {
      if (!parsed.name) itemErrors.push('missing_name');
      // Skill name must match its directory or hosts cannot resolve
      // it by the INDEX name (root0919: security-audit vs -skill dir).
      else if (parsed.name !== entry.name) itemErrors.push(`name_dir_mismatch (${parsed.name} != ${entry.name})`);
      // Stale relative refs in the SKILL.md entrypoint (vendored
      // reference docs are out of scope). Repo-root-relative refs
      // (e.g. scripts/...) resolve against the repo root too.
      for (const match of parsed.body.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
        const ref = match[1];
        if (/^(?:https?:|mailto:|#|\/)/.test(ref) || /[{<>*]/.test(ref)) continue;
        const inSkill = await access(path.join(skillsDir, entry.name, ref)).then(() => true).catch(() => false);
        const inRepo = inSkill || await access(path.join(repoRoot, ref)).then(() => true).catch(() => false);
        if (!inRepo) itemErrors.push(`stale_ref (${ref})`);
      }
      if (!parsed.description) itemErrors.push('missing_description');
      else if (parsed.description.length > maxDescriptionChars) {
        itemErrors.push(`description_too_long (${parsed.description.length} > ${maxDescriptionChars})`);
      }
    }
    if (bodyLines > maxBodyLines) {
      itemWarnings.push(`body_exceeds_max_lines (${bodyLines} > ${maxBodyLines})`);
    }

    items.push({
      skill: entry.name,
      path: skillPath,
      name: parsed.name || null,
      hasFrontmatter: parsed.hasFrontmatter,
      descriptionLength: parsed.description.length,
      bodyLines,
      status: itemErrors.length > 0 ? 'error' : (itemWarnings.length > 0 ? 'warn' : 'ok'),
      errors: itemErrors,
      warnings: itemWarnings,
    });
  }

  const errors = items.filter(item => item.errors.length > 0).length;
  const warnings = items.filter(item => item.warnings.length > 0).length;
  const passed = items.length - errors;
  return { dir: skillsDir, exists: true, total: items.length, passed, warnings, errors, ok: errors === 0, items };
}

async function http(pathname) {
  try {
    const r = await fetch(base + pathname, { signal: AbortSignal.timeout(10000) });
    return { ok: r.ok, status: r.status };
  } catch {
    return { ok: false, status: 'offline' };
  }
}

function command(name, cmdArgs = ['--version']) {
  const r = spawnSync(name, cmdArgs, { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return r.status === 0 ? (r.stdout || r.stderr).trim().split(/\r?\n/)[0] : 'missing';
}

function gooseCommand() {
  const candidates = [
    process.env.GOOSE_EXE,
    process.env.GOOSE_BIN_DIR ? path.join(process.env.GOOSE_BIN_DIR, gooseExecutable) : null,
    process.platform === 'win32' ? path.join('E:\\Downloads\\Goose\\resources\\bin', gooseExecutable) : null,
    path.join(process.env.USERPROFILE ?? os.homedir(), '.local', 'bin', gooseExecutable),
  ].filter(Boolean);
  for (const candidate of candidates) {
    const r = spawnSync(candidate, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    if (r.status === 0) return (r.stdout || r.stderr).trim().split(/\r?\n/)[0];
  }
  return command('goose');
}

async function backupAndFixWrangler() {
  const wranglerPath = path.join(repoRoot, 'wrangler.jsonc');
  const content = await readFile(wranglerPath, 'utf8');
  const backupDir = path.join(workspaceRoot, 'backups', 'doctor-bak');
  await mkdir(backupDir, { recursive: true });
  await copyFile(wranglerPath, path.join(backupDir, `wrangler.jsonc.${Date.now()}.bak`));
  return { backedUp: true, bytes: content.length };
}

function formatSkillsSummary(skillsReport) {
  if (!skillsReport.exists) {
    return `bridge-doctor --skills: directory not found (${skillsReport.dir}); total=0 ok=0 warnings=0 errors=0`;
  }
  const header = `bridge-doctor --skills: total=${skillsReport.total} passed=${skillsReport.passed} warnings=${skillsReport.warnings} errors=${skillsReport.errors}`;
  const lines = skillsReport.items.map(item => {
    const notes = [...item.errors, ...item.warnings];
    const suffix = notes.length ? ` (${notes.join('; ')})` : '';
    return `  [${item.status}] ${item.skill}: descChars=${item.descriptionLength} bodyLines=${item.bodyLines}${suffix}`;
  });
  return [header, ...lines].join('\n');
}

export async function runBridgeDoctor(argv = process.argv.slice(2)) {
  const args = new Set(argv);
  const lintMode = args.has('--lint');
  const skillsMode = args.has('--skills');
  const jsonMode = args.has('--json');
  const fixMode = args.has('--fix');
  const liveMode = args.has('--live') || (!lintMode && !skillsMode && !args.has('--offline'));

  const wranglerRaw = await readFile(path.join(repoRoot, 'wrangler.jsonc'), 'utf8').catch(() => '');
  const manifestRaw = await readFile(path.join(repoRoot, 'local/slack/manifest.json'), 'utf8').catch(() => '');
  const checks = {
    mode: skillsMode && !lintMode ? 'skills' : (lintMode ? 'lint' : (fixMode ? 'fix' : (liveMode ? 'live' : 'offline'))),
    wranglerTracesDisabled: /"traces"\s*:\s*\{[^}]*"enabled"\s*:\s*false/.test(wranglerRaw),
    slackSocketModeDisabled: /"socket_mode_enabled"\s*:\s*false/.test(manifestRaw),
    workspaceDirs: {},
  };

  if (!skillsMode || lintMode || fixMode) {
    for (const dir of requiredDirs) {
      let exists = Boolean(await stat(dir).catch(() => null));
      if (!exists && fixMode) {
        await mkdir(dir, { recursive: true });
        exists = true;
      }
      checks.workspaceDirs[dir] = exists ? 'available' : 'missing';
    }
  }

  if (fixMode) {
    checks.wranglerBackup = await backupAndFixWrangler();
  }

  if (liveMode) {
    checks.health = await http('/health');
    checks.status = await http('/status');
    checks.agentCard = await http('/.well-known/agent-card.json');
  }

  if (skillsMode) {
    checks.skills = await lintSkillsDirectory(path.join(repoRoot, '.agents', 'skills'));
  }

  if (!lintMode && !skillsMode) {
    checks.goose = gooseCommand();
    checks.ccConnect = command('cc-connect');
    checks.a2abridge = command('a2abridge');
    for (const skill of ['graphify', 'llm-council']) {
      checks[`skill_${skill}`] = await access(path.join(os.homedir(), '.agents', 'skills', skill, 'SKILL.md')).then(() => true).catch(() => false);
    }
  }

  if (jsonMode || (!lintMode && !skillsMode)) {
    console.log(JSON.stringify(checks, null, 2));
  } else if (skillsMode && !lintMode) {
    console.log(formatSkillsSummary(checks.skills));
  } else {
    const baseLine = `bridge-doctor --lint: tracesDisabled=${checks.wranglerTracesDisabled} slackEventsOnly=${checks.slackSocketModeDisabled}`;
    console.log(skillsMode ? `${baseLine}\n${formatSkillsSummary(checks.skills)}` : baseLine);
  }

  const enforceLint = !skillsMode || lintMode || liveMode || fixMode;
  const lintFailed = enforceLint && (!checks.wranglerTracesDisabled || !checks.slackSocketModeDisabled);
  const liveFailed = liveMode && (!checks.health?.ok || !checks.agentCard?.ok);
  const skillsFailed = skillsMode && !checks.skills?.ok;
  return { checks, exitCode: (lintFailed || liveFailed || skillsFailed) ? 1 : 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { exitCode } = await runBridgeDoctor(process.argv.slice(2));
  if (exitCode !== 0) process.exitCode = exitCode;
}
