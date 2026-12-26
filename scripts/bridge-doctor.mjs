#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { access, copyFile, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MAX_SKILL_DESCRIPTION_CHARS = 600;
export const MAX_SKILL_BODY_LINES = 200;
// Skills bloat caps (expand-next): the lint previously read ONLY
// SKILL.md, so references/scripts/assets could grow unbounded and a
// symlinked skill dir was invisible (Dirent.isDirectory() is false
// for symlinks) while doctor/self-heal reported ok; the CI budget
// test was the only guard and it does not run on the owner's laptop
// self-heal path. Caps mirror .agents/skills/INDEX.md budget
// ceilings (total/per-skill) plus per-file and SKILL.md byte caps
// (a single giant line evaded the 200-line body warning).
export const MAX_SKILL_BYTES = 450_000;
export const MAX_SKILL_FILES = 100;
export const MAX_SKILL_FILE_BYTES = 65_536;
export const MAX_SKILL_MD_BYTES = 32_768;
export const MAX_SKILLS_TOTAL_BYTES = 1_750_000;
export const MAX_SKILLS_TOTAL_FILES = 220;

function resolvePortableWorkspaceRoot(env = process.env, platform = process.platform, exists = existsSync) {
  const configured = String(env?.AI_BRIDGE_WORKSPACE || env?.BRIDGE_WORKSPACE_ROOT || '').trim();
  if (configured) return path.resolve(configured);
  if (platform === 'win32') {
    return exists('E:\\AI-Workspace')
      ? 'E:\\AI-Workspace'
      : path.join(env?.LOCALAPPDATA || os.homedir(), 'AI-Bridge-Workspace');
  }
  return path.join(os.homedir(), 'ai-workspace');
}

const base = String(process.env.BRIDGE_WORKER_URL || process.env.BRIDGE_URL || '').trim().replace(/\/+$/, '');
const workspaceRoot = resolvePortableWorkspaceRoot();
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
  const normalized = String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'); // expand-2225 BOM frontmatter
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
 * Lint `.agents/skills/<name>/SKILL.md` files for valid frontmatter, concise
 * descriptions, body length telemetry, and recursive bloat caps (bytes/files
 * per skill + totals, no symlinks, no SKILL.md-less dirs).
 */
export async function lintSkillsDirectory(
  skillsDir = path.join(repoRoot, '.agents', 'skills'),
  { maxDescriptionChars = MAX_SKILL_DESCRIPTION_CHARS, maxBodyLines = MAX_SKILL_BODY_LINES,
    maxSkillBytes = MAX_SKILL_BYTES, maxSkillFiles = MAX_SKILL_FILES,
    maxSkillFileBytes = MAX_SKILL_FILE_BYTES, maxSkillMdBytes = MAX_SKILL_MD_BYTES,
    maxTotalBytes = MAX_SKILLS_TOTAL_BYTES, maxTotalFiles = MAX_SKILLS_TOTAL_FILES,
    repoRoot: effectiveRepoRoot = repoRoot } = {},
) {
  const dirStat = await stat(skillsDir).catch(() => null);
  if (!dirStat || !dirStat.isDirectory()) {
    return { dir: skillsDir, exists: false, total: 0, passed: 0, warnings: 0, errors: 0, ok: true, items: [], totalBytes: 0, totalFiles: 0, budgetErrors: [] };
  }

  const entries = (await readdir(skillsDir, { withFileTypes: true }))
    .sort((a, b) => a.name.localeCompare(b.name));

  // Recursive byte/file accounting without following symlinks: a
  // symlink can point outside the repo and hide arbitrary bloat (or
  // content) from every size guard, so it is an error, never counted
  // as its target.
  async function measureSkill(dir) {
    let bytes = 0;
    let files = 0;
    let largestFileBytes = 0;
    const symlinks = [];
    const walk = async current => {
      for (const entry of await readdir(current, { withFileTypes: true })) {
        const child = path.join(current, entry.name);
        if (entry.isSymbolicLink()) { symlinks.push(path.relative(dir, child)); continue; }
        if (entry.isDirectory()) { await walk(child); continue; }
        if (!entry.isFile()) continue;
        const size = (await stat(child)).size;
        files += 1;
        bytes += size;
        if (size > largestFileBytes) largestFileBytes = size;
      }
    };
    await walk(dir);
    return { bytes, files, largestFileBytes, symlinks };
  }

  const items = [];
  const topLevelFiles = [];
  const topLevelErrors = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      items.push({
        skill: entry.name, path: path.join(skillsDir, entry.name), name: null,
        hasFrontmatter: false, descriptionLength: 0, bodyLines: 0,
        bytes: 0, files: 0, largestFileBytes: 0, skillMdBytes: 0,
        status: 'error', errors: ['symlink_skill_dir_not_allowed'], warnings: [],
      });
      continue;
    }
    if (!entry.isDirectory()) {
      // Expand-2203: top-level files were invisible to every total —
      // bloat could hide beside the skill dirs. INDEX.md is the one
      // allowed top-level file and is counted; anything else errors.
      if (entry.isFile()) {
        const size = (await stat(path.join(skillsDir, entry.name))).size;
        topLevelFiles.push({ name: entry.name, bytes: size });
        if (entry.name !== 'INDEX.md') topLevelErrors.push(`top_level_skill_file_not_allowed (${entry.name})`);
        else if (size > maxSkillFileBytes) topLevelErrors.push(`top_level_index_bytes_exceeds_cap (${size} > ${maxSkillFileBytes})`); // expand-2225 INDEX bloat
      }
      continue;
    }
    const skillDir = path.join(skillsDir, entry.name);
    const skillPath = path.join(skillDir, 'SKILL.md');
    const exists = await access(skillPath).then(() => true).catch(() => false);
    const measured = await measureSkill(skillDir).catch((e) => ({ bytes: 0, files: 0, largestFileBytes: 0, symlinks: [], measureError: String(e?.code || e?.message || e) }));
    const itemErrors = [];
    const itemWarnings = [];
    for (const link of measured.symlinks) itemErrors.push(`symlink_not_allowed (${link})`);
    if (measured.measureError) itemErrors.push(`skill_measure_failed (${measured.measureError})`);
    if (measured.bytes > maxSkillBytes) itemErrors.push(`skill_bytes_exceeds_cap (${measured.bytes} > ${maxSkillBytes})`);
    if (measured.files > maxSkillFiles) itemErrors.push(`skill_files_exceeds_cap (${measured.files} > ${maxSkillFiles})`);
    if (measured.largestFileBytes > maxSkillFileBytes) itemErrors.push(`skill_file_bytes_exceeds_cap (${measured.largestFileBytes} > ${maxSkillFileBytes})`);
    if (!exists) {
      // Previously skipped silently: a dir without SKILL.md was
      // invisible to total/passed and to every bloat guard.
      itemErrors.push('missing_skill_md');
      items.push({
        skill: entry.name, path: skillPath, name: null, hasFrontmatter: false,
        descriptionLength: 0, bodyLines: 0, bytes: measured.bytes, files: measured.files,
        largestFileBytes: measured.largestFileBytes, skillMdBytes: 0,
        status: 'error', errors: itemErrors, warnings: itemWarnings,
      });
      continue;
    }

    const raw = await readFile(skillPath, 'utf8').catch((e) => { itemErrors.push(`skill_md_unreadable (${String(e?.code || e?.message || e)})`); return ''; });
    const skillMdBytes = Buffer.byteLength(raw, 'utf8');
    if (skillMdBytes > maxSkillMdBytes) itemErrors.push(`skill_md_bytes_exceeds_cap (${skillMdBytes} > ${maxSkillMdBytes})`);
    const parsed = parseSkillFrontmatter(raw);
    const bodyTrimmed = parsed.body.replace(/\r\n/g, '\n').replace(/\n$/, '');
    const bodyLines = bodyTrimmed.length === 0 ? 0 : bodyTrimmed.split('\n').length;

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
        const inRepo = inSkill || await access(path.join(effectiveRepoRoot, ref)).then(() => true).catch(() => false);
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
      bytes: measured.bytes,
      files: measured.files,
      largestFileBytes: measured.largestFileBytes,
      skillMdBytes,
      status: itemErrors.length > 0 ? 'error' : (itemWarnings.length > 0 ? 'warn' : 'ok'),
      errors: itemErrors,
      warnings: itemWarnings,
    });
  }

  // Expand-2225: case-insensitive duplicate skill dirs collide on
  // Windows/macOS filesystems and in host resolution.
  const seenLower = new Map();
  for (const item of items) {
    const lower = item.skill.toLowerCase();
    if (seenLower.has(lower)) item.errors.push(`duplicate_skill_dir_case_insensitive (${item.skill} vs ${seenLower.get(lower)})`);
    else seenLower.set(lower, item.skill);
    if (item.errors.length && item.status !== 'error') item.status = 'error';
  }
  const totalBytes = items.reduce((sum, item) => sum + item.bytes, 0)
    + topLevelFiles.reduce((sum, f) => sum + f.bytes, 0);
  const totalFiles = items.reduce((sum, item) => sum + item.files, 0) + topLevelFiles.length;
  const budgetErrors = [...topLevelErrors];
  if (totalBytes > maxTotalBytes) budgetErrors.push(`skills_total_bytes_exceeds_cap (${totalBytes} > ${maxTotalBytes})`);
  if (totalFiles > maxTotalFiles) budgetErrors.push(`skills_total_files_exceeds_cap (${totalFiles} > ${maxTotalFiles})`);
  const errors = items.filter(item => item.errors.length > 0).length + budgetErrors.length;
  const warnings = items.filter(item => item.warnings.length > 0).length;
  const passed = items.length - items.filter(item => item.errors.length > 0).length;
  return { dir: skillsDir, exists: true, total: items.length, passed, warnings, errors, ok: errors === 0, items, totalBytes, totalFiles, budgetErrors, topLevelFiles };
}

async function http(pathname, { baseUrl = base, requireZeroBudget = false, fetchImpl = fetch } = {}) {
  if (!baseUrl) {
    return { ok: false, status: 'missing_bridge_url', error: 'BRIDGE_WORKER_URL or BRIDGE_URL is required' };
  }
  let r;
  try {
    r = await fetchImpl(baseUrl + pathname, {
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!requireZeroBudget) {
      await r.body?.cancel?.().catch(() => {});
      return { ok: r.ok, status: r.status };
    }
    const body = r.ok ? await r.json().catch(() => null) : null;
    if (!r.ok) {
      await r.body?.cancel?.().catch(() => {});
      return { ok: false, status: r.status };
    }
    const budgetOk = body?.budget === '$0';
    return {
      ok: Boolean(r.ok && budgetOk),
      status: r.status,
      budget: body?.budget ?? null,
      ...(budgetOk ? {} : { error: 'budget_not_zero' }),
    };
  } catch (err) {
    await r?.body?.cancel?.().catch(() => {});
    return { ok: false, status: 'offline', error: String(err?.message ?? err) };
  }
}

function command(name, cmdArgs = ['--version']) {
  const r = spawnSync(name, cmdArgs, { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return r.status === 0 ? (r.stdout || r.stderr).trim().split(/\r?\n/)[0] : 'missing';
}

function gooseCommand() {
  const optionalDownloadsGoose = process.platform === 'win32'
    ? path.join('E:\\Downloads\\Goose\\resources\\bin', gooseExecutable)
    : null;
  const candidates = [
    process.env.GOOSE_EXE,
    process.env.GOOSE_BIN_DIR ? path.join(process.env.GOOSE_BIN_DIR, gooseExecutable) : null,
    optionalDownloadsGoose && existsSync(optionalDownloadsGoose) ? optionalDownloadsGoose : null,
    path.join(process.env.USERPROFILE ?? os.homedir(), '.local', 'bin', gooseExecutable),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate) && !existsSync(candidate)) continue;
    const r = spawnSync(candidate, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    if (r.status === 0) return (r.stdout || r.stderr).trim().split(/\r?\n/)[0];
  }
  return command('goose');
}

async function resolveWranglerPath(doctorRoot = repoRoot) {
  const localWrangler = path.join(doctorRoot, 'wrangler.local.jsonc');
  if (await access(localWrangler).then(() => true).catch(() => false)) {
    return localWrangler;
  }
  return path.join(doctorRoot, 'wrangler.jsonc');
}

async function backupAndFixWrangler(doctorRoot = repoRoot) {
  const wranglerPath = await resolveWranglerPath(doctorRoot);
  const content = await readFile(wranglerPath, 'utf8');
  const backupDir = path.join(workspaceRoot, 'backups', 'doctor-bak');
  await mkdir(backupDir, { recursive: true });
  await copyFile(wranglerPath, path.join(backupDir, `${path.basename(wranglerPath)}.${Date.now()}.bak`));
  return { backedUp: true, file: path.basename(wranglerPath), bytes: content.length };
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

export function parseJsonc(raw) {
  let out = '';
  let inString = false;
  let escaped = false;
  let lastNonWs = '';
  const peekNextCodeChar = (startIdx) => {
    for (let j = startIdx; j < raw.length; j += 1) {
      const c = raw[j];
      const n = raw[j + 1];
      if (c === '/' && n === '/') {
        while (j < raw.length && raw[j] !== '\n') j += 1;
        continue;
      }
      if (c === '/' && n === '*') {
        j += 2;
        while (j < raw.length && !(raw[j] === '*' && raw[j + 1] === '/')) j += 1;
        j += 1;
        continue;
      }
      if (/\s/.test(c)) continue;
      return c;
    }
    return '';
  };
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        inString = false;
        lastNonWs = '"';
      }
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    if (ch === ',') {
      const nextToken = peekNextCodeChar(i + 1);
      if ((nextToken === '}' || nextToken === ']') && lastNonWs !== ',' && lastNonWs !== '{' && lastNonWs !== '[' && lastNonWs !== '') {
        continue;
      }
    }
    out += ch;
    if (!/\s/.test(ch)) lastNonWs = ch;
  }
  return JSON.parse(out);
}

export function checkWranglerZeroCostGuardrails(wrangler) {
  if (!wrangler || typeof wrangler !== 'object') {
    return { ok: false, tracesDisabled: false, invocationLogsDisabled: false, noKvNamespaces: false };
  }
  const scopes = [wrangler, ...Object.values(wrangler.env ?? {}).filter(v => v && typeof v === 'object')];
  const tracesDisabled = scopes.every(s => !s.observability || (s.observability?.traces?.enabled === false && s.observability?.traces?.persist === false))
    && wrangler.observability?.traces?.enabled === false
    && wrangler.observability?.traces?.persist === false;
  const invocationLogsDisabled = scopes.every(s => !s.observability || s.observability?.logs?.invocation_logs === false)
    && wrangler.observability?.logs?.invocation_logs === false;
  const noKvNamespaces = scopes.every(s => !Array.isArray(s.kv_namespaces) || s.kv_namespaces.length === 0);
  return {
    ok: tracesDisabled && invocationLogsDisabled && noKvNamespaces,
    tracesDisabled,
    invocationLogsDisabled,
    noKvNamespaces,
  };
}

export async function runBridgeDoctor(argv = process.argv.slice(2), options = {}) {
  const doctorRoot = options.repoRoot ? path.resolve(options.repoRoot) : repoRoot;
  const args = new Set(argv);
  const demoMode = args.has('--demo');
  const lintMode = args.has('--lint');
  const skillsMode = args.has('--skills');
  const jsonMode = args.has('--json');
  const fixMode = args.has('--fix');
  const publicReachMode = args.has('--public-reach');
  const liveMode = !demoMode && (args.has('--live') || (!lintMode && !skillsMode && !publicReachMode && !args.has('--offline')));

  const wranglerPath = await resolveWranglerPath(doctorRoot);
  const wranglerRaw = await readFile(wranglerPath, 'utf8').catch(() => '');
  const manifestRaw = await readFile(path.join(doctorRoot, 'local/slack/manifest.json'), 'utf8').catch(() => '');
  let wranglerGuard = { ok: false, tracesDisabled: false, invocationLogsDisabled: false, noKvNamespaces: false };
  let wranglerParseError = null;
  if (!wranglerRaw.trim()) {
    wranglerParseError = `Missing or empty ${path.basename(wranglerPath)}`;
  } else {
    try {
      wranglerGuard = checkWranglerZeroCostGuardrails(parseJsonc(wranglerRaw));
    } catch (err) {
      wranglerParseError = String(err?.message ?? err);
    }
  }
  let slackSocketModeDisabled = false;
  let slackManifestParseError = null;
  if (!manifestRaw.trim()) {
    slackManifestParseError = 'Missing or empty local/slack/manifest.json';
  } else {
    try {
      slackSocketModeDisabled = JSON.parse(manifestRaw)?.settings?.socket_mode_enabled === false;
    } catch (err) {
      slackManifestParseError = String(err?.message ?? err);
    }
  }
  const checks = {
    mode: demoMode ? 'demo' : (publicReachMode ? 'public-reach' : (skillsMode && !lintMode ? 'skills' : (lintMode ? 'lint' : (fixMode ? 'fix' : (liveMode ? 'live' : 'offline'))))),
    wranglerConfig: path.basename(wranglerPath),
    wranglerTracesDisabled: wranglerGuard.tracesDisabled,
    wranglerInvocationLogsDisabled: wranglerGuard.invocationLogsDisabled,
    wranglerNoKvNamespaces: wranglerGuard.noKvNamespaces,
    wranglerZeroCostGuardrails: wranglerGuard.ok,
    ...(wranglerParseError ? { wranglerParseError } : {}),
    slackSocketModeDisabled,
    ...(slackManifestParseError ? { slackManifestParseError } : {}),
    workspaceDirs: {},
    ...(demoMode ? { demo: { ok: true, workspaceRoot, keysRequired: false, liveProbesSkipped: true } } : {}),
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
    checks.wranglerBackup = await backupAndFixWrangler(doctorRoot);
  }

  if (liveMode) {
    const liveBase = String(options.baseUrl ?? base).trim().replace(/\/+$/, '');
    const fetchImpl = options.fetchImpl ?? fetch;
    checks.health = await http('/health', { baseUrl: liveBase, requireZeroBudget: true, fetchImpl });
    checks.status = await http('/status', { baseUrl: liveBase, requireZeroBudget: true, fetchImpl });
    checks.agentCard = await http('/.well-known/agent-card.json', { baseUrl: liveBase, fetchImpl });
  }

  if (skillsMode) {
    checks.skills = await lintSkillsDirectory(path.join(doctorRoot, '.agents', 'skills'), { repoRoot: doctorRoot });
  }

  if (publicReachMode) {
    // Gate off (default): reports all 4 channels disabled, no network.
    // Gate on (PUBLIC_REACH_ENABLED=1): probes web/github/rss/youtube
    // once each; web/rss probes still need allowlisted hosts.
    // Lazy import: bridge-doctor must stay runnable as a standalone
    // copy for its other modes (goose/skills/lint discovery tests).
    const { publicReachDoctor } = await import('../src/public-reach.mjs');
    checks.publicReach = await publicReachDoctor({ env: process.env });
  }

  if (!lintMode && !skillsMode && !publicReachMode && !demoMode) {
    checks.goose = gooseCommand();
    checks.ccConnect = command('cc-connect');
    checks.a2abridge = command('a2abridge');
    for (const skill of ['graphify', 'llm-council']) {
      checks[`skill_${skill}`] = await access(path.join(os.homedir(), '.agents', 'skills', skill, 'SKILL.md')).then(() => true).catch(() => false);
    }
  }

  if (jsonMode || publicReachMode || demoMode || (!lintMode && !skillsMode)) {
    console.log(JSON.stringify(checks, null, 2));
  } else if (skillsMode && !lintMode) {
    console.log(formatSkillsSummary(checks.skills));
  } else {
    const baseLine = `bridge-doctor --lint: tracesDisabled=${checks.wranglerTracesDisabled} slackEventsOnly=${checks.slackSocketModeDisabled}`;
    console.log(skillsMode ? `${baseLine}\n${formatSkillsSummary(checks.skills)}` : baseLine);
  }

  const enforceLint = !demoMode && (!skillsMode || lintMode || liveMode || fixMode);
  const lintFailed = enforceLint && (!checks.wranglerZeroCostGuardrails || !checks.slackSocketModeDisabled);
  const demoFailed = demoMode && (!checks.wranglerZeroCostGuardrails || !checks.slackSocketModeDisabled);
  const liveFailed = liveMode && (!checks.health?.ok || !checks.agentCard?.ok);
  const skillsFailed = skillsMode && !checks.skills?.ok;
  // Disabled is the honest default state, not a doctor failure;
  // enabled-but-unhealthy is.
  const publicReachFailed = publicReachMode && checks.publicReach?.enabled && !checks.publicReach?.healthy;
  return { checks, exitCode: (lintFailed || demoFailed || liveFailed || skillsFailed || publicReachFailed) ? 1 : 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { exitCode } = await runBridgeDoctor(process.argv.slice(2));
  if (exitCode !== 0) process.exitCode = exitCode;
}
