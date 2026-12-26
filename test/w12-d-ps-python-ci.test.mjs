import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const WORKFLOWS_DIR = path.join(ROOT, '.github', 'workflows');
const REQUIRE_SCANNERS = process.env.BRIDGE_REQUIRE_SCANNERS === '1';

function resolveScannerBin(envName, commandName, extraCandidates = []) {
  const fromEnv = String(process.env[envName] || '').trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const pathProbe = spawnSync(commandName, ['--version'], { encoding: 'utf8', windowsHide: true });
  if (pathProbe.status === 0) return commandName;
  for (const candidate of extraCandidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function resolvePythonBin() {
  const candidates = [process.env.PYTHON_BIN, 'python3', 'python'].filter(Boolean);
  for (const bin of candidates) {
    const res = spawnSync(bin, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (res.status === 0) return bin;
  }
  return null;
}

function resolveActionlintBin() {
  return resolveScannerBin('ACTIONLINT_BIN', 'actionlint', [
    process.platform !== 'win32' ? '/tmp/actionlint' : null,
    process.platform === 'win32' ? 'E:\\AI-Workspace\\surgical-audit\\bin\\actionlint\\actionlint.exe' : null,
  ]);
}

function resolveZizmorBin() {
  return resolveScannerBin('ZIZMOR_BIN', 'zizmor', [
    process.platform === 'win32' ? 'E:\\AI-Workspace\\surgical-audit\\bin\\zizmor\\zizmor.exe' : null,
  ]);
}

function resolveBanditEnv(pythonBin) {
  const direct = spawnSync(pythonBin, ['-m', 'bandit', '--version'], { encoding: 'utf8', windowsHide: true });
  if (direct.status === 0) return process.env;
  const pytoolsCandidates = [
    process.env.SURGICAL_PYTOOLS,
    process.platform === 'win32' ? 'E:\\AI-Workspace\\surgical-audit\\pytools' : null,
  ].filter(Boolean);
  for (const dir of pytoolsCandidates) {
    if (existsSync(path.join(dir, 'bandit'))) {
      const existing = process.env.PYTHONPATH
        ? `${dir}${path.delimiter}${process.env.PYTHONPATH}`
        : dir;
      return { ...process.env, PYTHONPATH: existing };
    }
  }
  return null;
}

test('W12-D-01: GitHub workflow hygiene (SHA-pinned actions, persist-credentials: false, permissions, timeouts)', async (t) => {
  const workflowFiles = readdirSync(WORKFLOWS_DIR)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
  assert.ok(workflowFiles.length >= 5, `Expected >= 5 workflow files, found ${workflowFiles.length}`);

  const shaRe = /^[^@\s]+@[0-9a-f]{40}$/;
  const stripYamlValue = (raw) => {
    const val = raw.trim();
    if (!val) return '';
    if (val[0] === '"' || val[0] === "'") {
      const q = val[0];
      const end = val.indexOf(q, 1);
      return end > 0 ? val.slice(1, end).trim() : val.slice(1).trim();
    }
    const hashIdx = val.indexOf(' #');
    return (hashIdx >= 0 ? val.slice(0, hashIdx) : val).trim();
  };

  const issues = [];
  for (const name of workflowFiles) {
    const content = readFileSync(path.join(WORKFLOWS_DIR, name), 'utf8').replace(/\r\n/g, '\n');
    const lines = content.split('\n');
    let hasTopPermissions = false;
    let inJobs = false;
    let currentJob = null;
    let currentJobHasTimeout = false;
    let inSteps = false;
    let currentStep = null;
    let blockScalarIndent = null;

    const finalizeStep = () => {
      if (currentStep && currentStep.isCheckout && !currentStep.hasPersistFalse) {
        issues.push(`${name}:${currentStep.job} step ${currentStep.idx}: checkout missing persist-credentials: false`);
      }
      currentStep = null;
    };

    const finalizeJob = () => {
      finalizeStep();
      if (currentJob && !currentJobHasTimeout) {
        issues.push(`${name}:${currentJob}: missing timeout-minutes`);
      }
      currentJob = null;
      currentJobHasTimeout = false;
      inSteps = false;
    };

    let stepIdx = -1;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = line.length - line.trimStart().length;

      if (blockScalarIndent !== null) {
        if (indent > blockScalarIndent) continue;
        blockScalarIndent = null;
      }

      if (indent === 0) {
        finalizeJob();
        if (/^permissions:/.test(line)) hasTopPermissions = true;
        inJobs = /^jobs:\s*(?:#.*)?$/.test(line);
      } else if (inJobs) {
        const jobMatch = /^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(line);
        if (jobMatch) {
          finalizeJob();
          currentJob = jobMatch[1];
          currentJobHasTimeout = false;
          inSteps = false;
          stepIdx = -1;
        } else if (currentJob) {
          if (/^    timeout-minutes:\s*\d+/.test(line)) {
            currentJobHasTimeout = true;
          } else if (/^    steps:\s*(?:#.*)?$/.test(line)) {
            inSteps = true;
          } else if (indent === 4 && /^[A-Za-z0-9_-]+:/.test(trimmed)) {
            finalizeStep();
            inSteps = false;
          } else if (inSteps) {
            if (/^      -\s/.test(line)) {
              finalizeStep();
              stepIdx += 1;
              currentStep = { job: currentJob, idx: stepIdx, isCheckout: false, hasPersistFalse: false };
            }
            const usesMatch = /^      (?:-\s+|\s{2})uses:\s*(.+)$/.exec(line);
            if (usesMatch && currentStep) {
              const uses = stripYamlValue(usesMatch[1]);
              if (uses && !uses.startsWith('./')) {
                if (!shaRe.test(uses)) {
                  issues.push(`${name}:${currentJob} step ${stepIdx}: unpinned action ${uses}`);
                }
                if (uses.startsWith('actions/checkout@')) {
                  currentStep.isCheckout = true;
                }
              }
            } else if (currentStep && currentStep.isCheckout && /^          persist-credentials:\s*false(?:\s*(?:#.*)?)?$/.test(line)) {
              currentStep.hasPersistFalse = true;
            }
          }
        }
      }

      // Track block scalar headers so embedded lines (e.g. `run: |` bodies) are skipped.
      if (/:\s*[|>][+-]?\s*(?:#.*)?$/.test(line)) {
        blockScalarIndent = indent;
      }
    }

    finalizeJob();
    if (!hasTopPermissions) {
      issues.push(`${name}: missing top-level permissions`);
    }
  }

  assert.deepEqual(issues, [], `Workflow hygiene issues: ${JSON.stringify(issues)}`);

  const actionlintBin = resolveActionlintBin();
  await t.test('actionlint static workflow validation', (sub) => {
    if (!actionlintBin) {
      if (REQUIRE_SCANNERS) assert.fail('actionlint binary missing while BRIDGE_REQUIRE_SCANNERS=1');
      sub.skip('actionlint binary unavailable');
      return;
    }
    const args = workflowFiles.map((f) => path.join(WORKFLOWS_DIR, f));
    const al = spawnSync(actionlintBin, args, { cwd: ROOT, encoding: 'utf8', windowsHide: true });
    assert.equal(al.status, 0, `actionlint failed:\n${al.stdout}\n${al.stderr}`);
  });

  const zizmorBin = resolveZizmorBin();
  await t.test('zizmor workflow security validation', (sub) => {
    if (!zizmorBin) {
      if (REQUIRE_SCANNERS) assert.fail('zizmor binary missing while BRIDGE_REQUIRE_SCANNERS=1');
      sub.skip('zizmor binary unavailable');
      return;
    }
    const zz = spawnSync(zizmorBin, ['--offline', '--format', 'json', '.github/workflows'], {
      cwd: ROOT,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(zz.status, 0, `zizmor failed:\n${zz.stdout}\n${zz.stderr}`);
    const findings = JSON.parse(zz.stdout || '[]');
    assert.equal(findings.length, 0, `Expected 0 zizmor findings, got ${findings.length}`);
  });
});

test('W12-D-02: Python production files have zero Bandit High/Med issues and no assert or bare try-except-pass', async (t) => {
  const pythonBin = resolvePythonBin();
  assert.ok(pythonBin, 'Python interpreter (python3 or python) must be available');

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

  const astRes = execFileSync(pythonBin, ['-c', astCheckScript, ...pyFiles], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const astViolations = JSON.parse(astRes.trim());
  assert.deepEqual(astViolations, [], `Unexpected AST violations: ${astRes}`);

  const banditEnv = resolveBanditEnv(pythonBin);
  await t.test('bandit static security scan', (sub) => {
    if (!banditEnv) {
      if (REQUIRE_SCANNERS) assert.fail('bandit missing while BRIDGE_REQUIRE_SCANNERS=1');
      sub.skip('bandit unavailable');
      return;
    }
    const bd = spawnSync(
      pythonBin,
      ['-m', 'bandit', '-r', 'plugins/chemeng-core-mcp', 'local/lib/pillow-clip.py', '-x', 'tests', '-f', 'json'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        env: banditEnv,
        windowsHide: true,
      },
    );
    assert.equal(bd.status, 0, `bandit exited ${bd.status}:\n${bd.stdout}\n${bd.stderr}`);
    const parsed = JSON.parse(bd.stdout);
    const highMed = (parsed.results || []).filter(
      (r) => r.issue_severity === 'HIGH' || r.issue_severity === 'MEDIUM',
    );
    assert.equal(highMed.length, 0, `Expected 0 Bandit HIGH/MEDIUM issues, found: ${JSON.stringify(highMed)}`);
  });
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
