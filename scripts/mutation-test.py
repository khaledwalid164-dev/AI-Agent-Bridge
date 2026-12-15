#!/usr/bin/env python3
"""Small deterministic mutation check for false-success output classification."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TMP_BASE = Path(os.environ.get("BRIDGE_MUTATION_TMP", r"E:\AI-Workspace\tmp" if os.name == "nt" else str(Path(tempfile.gettempdir()) / "bridge-mutation")))
NODE = shutil.which("node") or shutil.which("node.exe")

CASES = [
    ("empty_output", ""),
    ("helper_failure", "app runtime provisioning service is unavailable"),
    ("runtime_failure", "task launch failed: command not found"),
    ("refusal", "I'm sorry, I cannot complete that request."),
    ("refusal_wont", "I won't complete that task."),
    ("approved_false", 'provider says {"approved":false} but continues'),
    ("ok_false_string", 'provider says {"ok":"false"} but continues'),
    ("exit_code", 'runner says {"exit_code": 7} and then continues'),
    ("exit_code_camel", '{"exitCode": 1}'),
    ("review_rejected", "reviewer: VERDICT: REJECTED after analysis"),
    ("verdict_denied", "VERDICT: DENIED"),
    ("status_fail", '{"status": "fail"}'),
    ("success_zero", '{"success": 0}'),
    ("single_quote_success", "{'success': false, 'error': 'boom'}"),
    ("markdown_error_code", "**ERROR_CODE:** BOOM"),
    ("errtrigger_long_prose", "errtrigger: boom " + "prose " * 150),
    ("json_null", "null"),
    ("bare_false", "false"),
    ("empty_array", "[]"),
    ("empty_object", "{}"),
    ("json_approved_false_like", '{"approved":" false "}'),
    ("json_nonzero_fractional_exit", '{"exit_code":0.5}'),
    ("json_provider_error", '{"error":"request failed"}'),
    ("json_provider_error_numeric", '{"error": 500}'),
    ("json_provider_error_array", '{"error": ["boom"]}'),
    ("json_provider_error_boolean", '{"error": true}'),
    ("json_failed_verdict", '{"status":"failed"}'),
    ("explicit_error_indicator", "CRITICAL_FAILURE: provider refused execution"),
    ("explicit_error_indicator_space", "CRITICAL FAILURE: provider refused execution"),
    ("explicit_error_indicator_hyphen", "CRITICAL-FAILURE: provider refused execution"),
    ("module_not_found_error", "ModuleNotFoundError: No module named requests"),
    ("npm_err", "npm ERR! code ELIFECYCLE"),
    ("panic", "panic: runtime error: index out of range"),
    ("tap_not_ok", "TAP version 13\n1..1\nnot ok 1 - boom"),
    ("pytest_failed", "1 failed, 2 passed in 0.12s"),
    ("structured_verdict_failed", '{"verdict_version":1,"status":"failed","error":{"code":"X"}}'),
    ("terminal_predicate", "Widget frobnicate failed."),
    ("multiword_verdict", "result: did not succeed"),
    ("structured_verdict_no_evidence", '{"verdict_version":1,"status":"succeeded"}'),
]

# Anchors live in src/output-classifier.mjs unless a fourth tuple item
# names another src module (markdown normalization moved to
# output-normalize.mjs). Each mutant must make at least one CASE escape.
MUTATIONS = [
    ("empty_output", "if (!visible) return { invalid: true, reason: 'empty_output' };", "if (!visible) return { invalid: false, reason: 'empty_output' };"),
    ("helper_failure", "if (HELPER_FAILURE_RE.test(text)) return { invalid: true, reason: 'helper_failure' };", "if (false) return { invalid: true, reason: 'helper_failure' };"),
    ("runtime_failure", "if (PROSE_RUNTIME_FAILURE_RE.test(text)) return { invalid: true, reason: 'runtime_error_in_output' };", "if (false) return { invalid: true, reason: 'runtime_error_in_output' };"),
    ("explicit_error_indicator", "if (EXPLICIT_ERROR_INDICATOR_RE.test(prose) || /(?:^|\\s)(?:CRITICAL[_ -]+FAILURE|ERROR_CODE)\\s*[:=]\\s*\\S/.test(prose)) return { invalid: true, reason: 'explicit_error_indicator' };", "if (false) return { invalid: true, reason: 'explicit_error_indicator' };"),
    ("errtrigger", "if (ERROR_TRIGGER_RE.test(prose) || blocks.some(b => ERROR_TRIGGER_RE.test(b))) {", "if (false) {"),
    ("refusal", "return { invalid: true, reason: 'model_refusal' };", "return { invalid: false, reason: 'model_refusal' };"),
    ("flag_false_bool", "if (value.kind === 'bool' && value.parsed === false) return 'rejected_or_not_ok';", "if (value.kind === 'bool' && value.parsed === true) return 'rejected_or_not_ok';"),
    ("flag_false_string", "export const FLAG_FALSE = new Set(['false', '0',", "export const FLAG_FALSE = new Set(['0',", "classifier-tables.mjs"),
    ("flag_zero", "if (value.kind === 'number' && value.parsed === 0) return 'rejected_or_not_ok';", "if (false) return 'rejected_or_not_ok';"),
    ("verdict_fail_set", "export const VERDICT_FAIL = new Set(['fail', 'failed', 'failure', 'denied', 'reject', 'rejected',", "export const VERDICT_FAIL = new Set(['error',", "classifier-tables.mjs"),
    ("error_string", "if (value.kind === 'string' && value.raw.trim() !== '') return 'provider_error';", "if (false) return 'provider_error';"),
    ("error_numeric", "if (value.kind === 'number' && value.parsed !== 0) return 'provider_error';", "if (false) return 'provider_error';"),
    ("error_array", "if (value.kind === 'array' && value.raw.replace(/[\\[\\]\\s,'\"]/g, '') !== '') return 'provider_error';", "if (false) return 'provider_error';"),
    ("exit_code", "if (n !== null && n !== 0) return 'nonzero_exit_code';", "if (n !== null && n === 0) return 'nonzero_exit_code';"),
    ("bare_false", "if (parsed === null || parsed === '' || parsed === false) {", "if (parsed === null || parsed === '') {"),
    ("markdown_strip", "s = s.replace(/\\*\\*([^*]+)\\*\\*/g, '$1').replace(/__([^_]+)__/g, '$1');", "s = s.replace(/\\*\\*([^*]+)\\*\\*/g, '**$1**').replace(/__([^_]+)__/g, '__$1__');", "output-normalize.mjs"),
    ("pair_scan", "const pairReason = scanPairs(normalized);", "const pairReason = null;"),
    ("tap_failure", "if (tapFailure(normalized, text)) return { invalid: true, reason: 'verdict_failed' };", "if (false) return { invalid: true, reason: 'verdict_failed' };"),
    ("test_report_failure", "if (testReportFailure(normalized, text)) return { invalid: true, reason: 'verdict_failed' };", "if (false) return { invalid: true, reason: 'verdict_failed' };"),
    ("terminal_predicate_grammar", "(?:failed|failing|failure|errors?|crashed|crash|down|", "(?:zzz_no_match|"),
    ("structured_verdict_gate", "if (structuredGate && structuredGate !== 'structured_ok') {", "if (false) {"),
]

PROBE = """import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const cases = JSON.parse(await readFile(process.argv[2], 'utf8'));
const { detectFalseSuccessOutput } = await import(pathToFileURL(process.argv[3]));
let failures = 0;
for (const [label, output] of cases) {
  if (!detectFalseSuccessOutput(output).invalid) failures += 1;
}
process.exitCode = failures ? 1 : 0;
"""


def run_probe(node: str, probe: Path, case_file: Path, module: Path) -> int:
    result = subprocess.run([node, str(probe), str(case_file), str(module)], shell=False, capture_output=True, text=True, timeout=20)
    return result.returncode


def main() -> int:
    if not NODE:
        print("FAIL: node executable was not found", file=sys.stderr)
        return 2
    TMP_BASE.mkdir(parents=True, exist_ok=True)
    if os.name == "nt" and not str(TMP_BASE.resolve()).lower().startswith("e:\\ai-workspace\\"):
        print("FAIL: mutation temp directory must stay under E:\\AI-Workspace", file=sys.stderr)
        return 2
    with tempfile.TemporaryDirectory(prefix="bridge-mutation-", dir=TMP_BASE) as temp:
        temp_root = Path(temp)
        cloned_src = temp_root / "src"
        shutil.copytree(ROOT / "src", cloned_src, ignore=shutil.ignore_patterns("*.test.mjs"))
        probe = temp_root / "probe.mjs"
        cases_file = temp_root / "cases.json"
        probe.write_text(PROBE, encoding="utf-8")
        cases_file.write_text(json.dumps(CASES), encoding="utf-8")
        source_path = cloned_src / "output-classifier.mjs"
        baseline = run_probe(NODE, probe, cases_file, source_path)
        if baseline != 0:
            print("FAIL: baseline classifier did not reject its invariant corpus")
            return 1

        killed = 0
        survivors: list[str] = []
        originals = {
            name: (cloned_src / name).read_text(encoding="utf-8")
            for name in {m[3] if len(m) > 3 else "output-classifier.mjs" for m in MUTATIONS}
        }
        missing = [
            m[0] for m in MUTATIONS
            if m[1] not in originals[m[3] if len(m) > 3 else "output-classifier.mjs"]
        ]
        if missing:
            for name in missing:
                print(f"FAIL: mutation anchor missing: {name}")
            return 2
        for mutation in MUTATIONS:
            name, needle, replacement = mutation[:3]
            target = cloned_src / (mutation[3] if len(mutation) > 3 else "output-classifier.mjs")
            target.write_text(originals[target.name].replace(needle, replacement, 1), encoding="utf-8")
            try:
                if run_probe(NODE, probe, cases_file, source_path) != 0:
                    killed += 1
                else:
                    survivors.append(name)
            finally:
                target.write_text(originals[target.name], encoding="utf-8")
        print(json.dumps({"mutants": len(MUTATIONS), "killed": killed, "survivors": survivors}, separators=(",", ":")))
        return 0 if killed == len(MUTATIONS) else 1


if __name__ == "__main__":
    raise SystemExit(main())
