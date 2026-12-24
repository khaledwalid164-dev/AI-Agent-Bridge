import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const WORKFLOWS_DIR = path.join(ROOT, '.github', 'workflows');
const ACTIONLINT_EXE = 'E:\\AI-Workspace\\surgical-audit\\bin\\actionlint\\actionlint.exe';
const ZIZMOR_EXE = 'E:\\AI-Workspace\\surgical-audit\\bin\\zizmor\\zizmor.exe';
const SURGICAL_PYTOOLS = 'E:\\AI-Workspace\\surgical-audit\\pytools';

test('W12-D-01: GitHub workflow hygiene (SHA-pinned actions, persist-credentials: false, permissions, timeouts)', () => {
  const workflowFiles = readdirSync(WORKFLOWS_DIR)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
  assert.ok(workflowFiles.length >= 5, `Expected >= 5 workflow files, found ${workflowFiles.length}`);

  const pyInspect = [
    'import json, pathlib, re, sys, yaml',
    'issues = []',
    'sha_re = re.compile(r"^[^@\\s]+@[0-9a-f]{40}$")',
    'for fp in sys.argv[1:]:',
    '    doc = yaml.safe_load(pathlib.Path(fp).read_text(encoding="utf-8"))',
    '    name = pathlib.Path(fp).name',
    '    if not isinstance(doc, dict):',
    '        issues.append(f"{name}: workflow root is not a mapping")',
    '        continue',
    '    if "permissions" not in doc:',
    '        issues.append(f"{name}: missing top-level permissions")',
    '    jobs = doc.get("jobs") or {}',
    '    for job_id, job in jobs.items():',
    '        if not isinstance(job, dict):',
    '            continue',
    '        if "timeout-minutes" not in job:',
    '            issues.append(f"{name}:{job_id}: missing timeout-minutes")',
    '        for idx, step in enumerate(job.get("steps") or []):',
    '            if not isinstance(step, dict):',
    '                continue',
    '            uses = step.get("uses")',
    '            if isinstance(uses, str) and not uses.startswith("./"):',
    '                if not sha_re.match(uses):',
    '                    issues.append(f"{name}:{job_id} step {idx}: unpinned action {uses}")',
    '                if uses.startswith("actions/checkout@"):',
    '                    with_cfg = step.get("with") or {}',
    '                    if with_cfg.get("persist-credentials") is not False:',
    '                        issues.append(f"{name}:{job_id} step {idx}: checkout missing persist-credentials: false")',
    'print(json.dumps(issues))',
  ].join('\n');

  const yamlRes = execFileSync(
    'python',
    ['-c', pyInspect, ...workflowFiles.map((f) => path.join(WORKFLOWS_DIR, f))],
    { cwd: ROOT, encoding: 'utf8' },
  );
  const issues = JSON.parse(yamlRes.trim());
  assert.deepEqual(issues, [], `Workflow hygiene issues: ${yamlRes}`);

  if (process.platform === 'win32' && existsSync(ACTIONLINT_EXE)) {
    const args = workflowFiles.map((f) => path.join(WORKFLOWS_DIR, f));
    const al = spawnSync(ACTIONLINT_EXE, args, { cwd: ROOT, encoding: 'utf8' });
    assert.equal(al.status, 0, `actionlint failed:\n${al.stdout}\n${al.stderr}`);
  }

  if (process.platform === 'win32' && existsSync(ZIZMOR_EXE)) {
    const zz = spawnSync(ZIZMOR_EXE, ['--offline', '--format', 'json', '.github/workflows'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(zz.status, 0, `zizmor failed:\n${zz.stdout}\n${zz.stderr}`);
    const findings = JSON.parse(zz.stdout || '[]');
    assert.equal(findings.length, 0, `Expected 0 zizmor findings, got ${findings.length}`);
  }
});

test('W12-D-02: Python production files have zero Bandit High/Med issues and no assert or bare try-except-pass', () => {
  const pyFiles = [
    'plugins/chemeng-core-mcp/chemeng_physics_grader.py',
    'plugins/chemeng-core-mcp/server.py',
    'local/lib/pillow-clip.py',
  ];

  const astCheckScript = [
    'import ast, json, pathlib, sys',
    'violations = []',
    'for rel in sys.argv[1:]:',
    '    tree = ast.parse(pathlib.Path(rel).read_text(encoding="utf-8"), filename=rel)',
    '    for node in ast.walk(tree):',
    '        if isinstance(node, ast.Assert):',
    '            violations.append({"file": rel, "line": node.lineno, "kind": "assert"})',
    '        elif isinstance(node, ast.ExceptHandler):',
    '            if len(node.body) == 1 and isinstance(node.body[0], ast.Pass):',
    '                violations.append({"file": rel, "line": node.lineno, "kind": "try_except_pass"})',
    'print(json.dumps(violations))',
  ].join('\n');

  const astRes = execFileSync('python', ['-c', astCheckScript, ...pyFiles], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const astViolations = JSON.parse(astRes.trim());
  assert.deepEqual(astViolations, [], `Unexpected AST violations: ${astRes}`);

  if (existsSync(path.join(SURGICAL_PYTOOLS, 'bandit'))) {
    const existingPyPath = process.env.PYTHONPATH
      ? `${SURGICAL_PYTOOLS}${path.delimiter}${process.env.PYTHONPATH}`
      : SURGICAL_PYTOOLS;
    const bd = spawnSync(
      'python',
      ['-m', 'bandit', '-r', 'plugins/chemeng-core-mcp', 'local/lib/pillow-clip.py', '-x', 'tests', '-f', 'json'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, PYTHONPATH: existingPyPath },
      },
    );
    assert.equal(bd.status, 0, `bandit exited ${bd.status}:\n${bd.stdout}\n${bd.stderr}`);
    const parsed = JSON.parse(bd.stdout);
    const highMed = (parsed.results || []).filter(
      (r) => r.issue_severity === 'HIGH' || r.issue_severity === 'MEDIUM',
    );
    assert.equal(highMed.length, 0, `Expected 0 Bandit HIGH/MEDIUM issues, found: ${JSON.stringify(highMed)}`);
  }
});

test('W12-D-03: All scripts/*.ps1 pass PowerShell AST Parser::ParseFile with zero syntax errors', { skip: process.platform !== 'win32' }, () => {
  const psCommand = [
    "$ErrorActionPreference = 'Stop'",
    '$results = @()',
    "Get-ChildItem -Path 'scripts\\*.ps1' | Sort-Object Name | ForEach-Object {",
    '  $tokens = $null',
    '  $errors = $null',
    '  [void][System.Management.Automation.Language.Parser]::ParseFile($_.FullName, [ref]$tokens, [ref]$errors)',
    '  $results += [PSCustomObject]@{ file = $_.Name; errorCount = $errors.Count; errors = @($errors | ForEach-Object { "$($_.Extent.StartLineNumber): $($_.Message)" }) }',
    '}',
    '$results | ConvertTo-Json -Depth 4 -Compress',
  ].join('\n');

  const raw = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCommand], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(raw.trim());
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  assert.ok(entries.length >= 18, `Expected >= 18 PowerShell scripts, found ${entries.length}`);
  const failed = entries.filter((entry) => entry.errorCount > 0);
  assert.deepEqual(failed, [], `PowerShell syntax errors detected: ${JSON.stringify(failed)}`);
});
