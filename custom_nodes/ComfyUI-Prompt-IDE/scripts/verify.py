"""Single-command repository verification for humans and agents."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import TypedDict

ROOT = Path(__file__).resolve().parents[1]
FRONTEND = ROOT / "frontend"
WEB = ROOT / "web"


@dataclass(frozen=True)
class StepResult:
    name: str
    command: str
    ok: bool
    returncode: int
    seconds: float
    stdout: str
    stderr: str


class StepSummaryJson(TypedDict, total=False):
    name: str
    ok: bool
    seconds: float
    error: str


class VerificationReportJson(TypedDict):
    ok: bool
    steps: list[StepSummaryJson]


def run_step(name: str, cmd: list[str], cwd: Path) -> StepResult:
    started = time.perf_counter()
    env = os.environ.copy()
    env["PYTHONPATH"] = str(ROOT) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    proc = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace")
    elapsed = round(time.perf_counter() - started, 2)
    return StepResult(
        name=name,
        command=" ".join(cmd),
        ok=proc.returncode == 0,
        returncode=proc.returncode,
        seconds=elapsed,
        stdout=proc.stdout.strip(),
        stderr=proc.stderr.strip(),
    )


def check_web_invariants() -> StepResult:
    started = time.perf_counter()
    errors: list[str] = []
    if not WEB.is_dir():
        errors.append("Missing web/ directory")
    else:
        js_files = [p.relative_to(WEB).as_posix() for p in WEB.rglob("*.js")]
        if js_files != ["prompt-ide.js"]:
            errors.append(f"Expected only ['prompt-ide.js'] in web/*.js, got {js_files}")
        if (WEB / "index.html").exists():
            errors.append("Dev index.html leaked into web/ build output")
        if not list((WEB / "assets").glob("*.mjs")):
            errors.append("Missing web/assets/*.mjs modules")
        if not list((WEB / "assets").glob("*.css")):
            errors.append("Missing web/assets/*.css stylesheets")
    return StepResult(
        name="web_bundle_invariants",
        command="check web/prompt-ide.js & web/assets/*",
        ok=not errors,
        returncode=0 if not errors else 1,
        seconds=round(time.perf_counter() - started, 4),
        stdout="Verified single JS entry (web/prompt-ide.js) and asset modules" if not errors else "",
        stderr="; ".join(errors),
    )


def check_python_types(pyright: str, python: str, comfy_root: Path) -> StepResult:
    with tempfile.TemporaryDirectory(prefix="prompt-ide-typecheck-") as folder:
        config = Path(folder) / "pyrightconfig.json"
        config.write_text(
            json.dumps({"extends": str(ROOT / "pyproject.toml"), "extraPaths": [str(ROOT), str(comfy_root)]}),
            encoding="utf-8",
        )
        return run_step("python_typecheck", [pyright, "--project", str(config), "--pythonpath", python], ROOT)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Verify ComfyUI-Prompt-IDE backend, lint, types, tests, build, and bundle invariants.",
    )
    _ = parser.add_argument("--json", action="store_true", help="Print compact JSON report")
    _ = parser.add_argument("--skip-build", action="store_true", help="Skip vite build and web/ invariant checks")
    _ = parser.add_argument("--comfy-root", required=True, type=Path, help="Path to the ComfyUI host containing main.py")
    parsed = parser.parse_args()
    comfy_root = Path(str(parsed.comfy_root)).resolve()
    if not (comfy_root / "main.py").is_file():
        parser.error(f"ComfyUI host not found: {comfy_root}")
    json_mode = bool(getattr(parsed, "json", False))
    skip_build = bool(getattr(parsed, "skip_build", False))

    py = sys.executable
    ruff_bin = shutil.which("ruff") or "ruff"
    pyright_bin = shutil.which("basedpyright") or "basedpyright"
    pnpm_bin = shutil.which("pnpm") or shutil.which("pnpm.cmd") or "pnpm"

    steps: list[StepResult] = [
        run_step("python_lint", [ruff_bin, "check", "__init__.py", "prompt_ide", "services/semantic", "scripts", "tests"], ROOT),
        check_python_types(pyright_bin, py, comfy_root),
        run_step(
            "python_tests",
            [
                py,
                "-c",
                (
                    "import sys, unittest; sys.path.insert(0, '.'); "
                    "s1 = unittest.defaultTestLoader.discover('tests'); "
                    "s2 = unittest.defaultTestLoader.discover('tests/integrations'); "
                    "res = unittest.TextTestRunner(verbosity=2).run(unittest.TestSuite([s1, s2])); "
                    "sys.exit(0 if res.wasSuccessful() else 1)"
                ),
            ],
            ROOT,
        ),
        run_step("tag_dictionary_check", [py, "scripts/build_tag_dictionary.py", "--check"], ROOT),
        run_step("frontend_typecheck", [pnpm_bin, "--dir", str(FRONTEND), "run", "typecheck"], ROOT),
        run_step("frontend_tests", [pnpm_bin, "--dir", str(FRONTEND), "run", "test"], ROOT),
    ]

    if not skip_build:
        steps.append(run_step("frontend_build", [pnpm_bin, "--dir", str(FRONTEND), "run", "build"], ROOT))
        steps.append(check_web_invariants())

    passed = all(step.ok for step in steps)
    if json_mode:
        report_steps: list[StepSummaryJson] = []
        for step in steps:
            entry: StepSummaryJson = {"name": step.name, "ok": step.ok, "seconds": step.seconds}
            if not step.ok:
                entry["error"] = step.stderr or step.stdout
            report_steps.append(entry)
        summary: VerificationReportJson = {"ok": passed, "steps": report_steps}
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    else:
        for step in steps:
            mark = "PASS" if step.ok else "FAIL"
            print(f"[{mark}] {step.name} ({step.seconds}s)")
            if not step.ok:
                if step.stdout:
                    print(step.stdout)
                if step.stderr:
                    print(step.stderr, file=sys.stderr)
        print(f"\nResult: {'ALL PASSED' if passed else 'FAILED'}")

    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
