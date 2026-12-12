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
    ("approved_false_regex", "provider says {\"approved\":false} but continues"),
    ("ok_false_string_regex", "provider says {\"ok\":\"false\"} but continues"),
    ("exit_code_regex", "runner says {\"exit_code\": 7} and then continues"),
    ("review_rejected_regex", "reviewer: VERDICT: REJECTED after analysis"),
    ("json_null", "null"),
    ("empty_array", "[]"),
    ("empty_object", "{}"),
    ("json_approved_false_like", '{"approved":" false "}'),
    ("json_ok_false_like", '{"ok":" false "}'),
    ("json_nonzero_fractional_exit", '{"exit_code":0.5}'),
    ("json_provider_error", '{"error":"request failed"}'),
    ("json_provider_error_numeric", '{"error": 500}'),
    ("json_provider_error_boolean", '{"error": true}'),
    ("json_failed_verdict", '{"status":"failed"}'),
    ("explicit_error_indicator", "CRITICAL_FAILURE: provider refused execution"),
]

MUTATIONS = [
    ("empty_output", "if (!visible) return { invalid: true, reason: 'empty_output' };", "if (!visible) return { invalid: false, reason: 'empty_output' };"),
    ("helper_failure", "if (HELPER_FAILURE_RE.test(text)) return { invalid: true, reason: 'helper_failure' };", "if (false) return { invalid: true, reason: 'helper_failure' };"),
    ("runtime_failure", "if (PROSE_RUNTIME_FAILURE_RE.test(text)) return { invalid: true, reason: 'runtime_error_in_output' };", "if (false) return { invalid: true, reason: 'runtime_error_in_output' };"),
    ("explicit_error_indicator", "if (explicitErrorIndicatorInProse(text)) return { invalid: true, reason: 'explicit_error_indicator' };", "if (false) return { invalid: true, reason: 'explicit_error_indicator' };"),
    ("refusal", "return { invalid: true, reason: 'model_refusal' };", "return { invalid: false, reason: 'model_refusal' };"),
    ("approved_false_regex", "if (/\"(?:approved|ok)\"\\s*:\\s*false\\b/i.test(text) || /\"(?:approved|ok)\"\\s*:\\s*\"false\"/i.test(text)) {", "if (false) {"),
    ("ok_false_string_regex", "if (/\"(?:approved|ok)\"\\s*:\\s*false\\b/i.test(text) || /\"(?:approved|ok)\"\\s*:\\s*\"false\"/i.test(text)) {", "if (/\"(?:approved|ok)\"\\s*:\\s*false\\b/i.test(text)) {"),
    ("exit_code_regex", "if (/\"exit_code\"\\s*:\\s*(?!0\\b)-?\\d+\\b/i.test(text)) {", "if (false) {"),
    ("review_rejected_regex", "if (/\\b(?:VERDICT|STATUS)\\s*:\\s*REJECTED\\b/i.test(text)) {", "if (false) {"),
    ("json_null", "if (parsed === null || parsed === '') return { invalid: true, reason: 'empty_json_output' };", "if (parsed === null || parsed === '') return { invalid: false, reason: 'empty_json_output' };"),
    ("empty_array", "if (parsed.length === 0) return { invalid: true, reason: 'empty_json_output' };", "if (parsed.length === 0) return { invalid: false, reason: 'empty_json_output' };"),
    ("empty_object", "if (entries.length === 0) return { invalid: true, reason: 'empty_json_output' };", "if (entries.length === 0) return { invalid: false, reason: 'empty_json_output' };"),
    ("json_approved_false_like", "if (isFalseLikeFlag(ci.approved) || isFalseLikeFlag(ci.ok)) return { invalid: true, reason: 'rejected_or_not_ok' };", "if (isFalseLikeFlag(ci.ok)) return { invalid: true, reason: 'rejected_or_not_ok' };"),
    ("json_ok_false_like", "if (isFalseLikeFlag(ci.approved) || isFalseLikeFlag(ci.ok)) return { invalid: true, reason: 'rejected_or_not_ok' };", "if (isFalseLikeFlag(ci.approved)) return { invalid: true, reason: 'rejected_or_not_ok' };"),
    ("json_nonzero_fractional_exit", "if (typeof ci.exit_code === 'number' && ci.exit_code !== 0) return { invalid: true, reason: 'nonzero_exit_code' };", "if (typeof ci.exit_code === 'number' && ci.exit_code === 0) return { invalid: true, reason: 'nonzero_exit_code' };"),
    ("json_provider_error", "if (ci.error != null && ci.error !== false && String(ci.error).trim() !== '') return { invalid: true, reason: 'provider_error' };", "if (false) return { invalid: true, reason: 'provider_error' };"),
    ("json_failed_verdict", "if (['rejected', 'failed', 'failure', 'error', 'errored', 'cancelled', 'canceled'].includes(verdict)) {", "if (['rejected', 'error'].includes(verdict)) {"),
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
        source_path = cloned_src / "cloud-executor.mjs"
        baseline = run_probe(NODE, probe, cases_file, source_path)
        if baseline != 0:
            print("FAIL: baseline classifier did not reject its invariant corpus")
            return 1

        killed = 0
        survivors: list[str] = []
        original = source_path.read_text(encoding="utf-8")
        for name, needle, replacement in MUTATIONS:
            if needle not in original:
                print(f"FAIL: mutation anchor missing: {name}")
                return 2
            source_path.write_text(original.replace(needle, replacement, 1), encoding="utf-8")
            if run_probe(NODE, probe, cases_file, source_path) != 0:
                killed += 1
            else:
                survivors.append(name)
        print(json.dumps({"mutants": len(MUTATIONS), "killed": killed, "survivors": survivors}, separators=(",", ":")))
        return 0 if killed == len(MUTATIONS) else 1


if __name__ == "__main__":
    raise SystemExit(main())
