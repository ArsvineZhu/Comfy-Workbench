"""Run the named repository checks used by both developers and CI."""

from __future__ import annotations

import argparse
import fnmatch
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tomllib
from concurrent.futures import Future, ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter
from typing import Literal, cast, get_args

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / "apps" / "desktop"
PROMPT_IDE = ROOT / "custom_nodes" / "ComfyUI-Prompt-IDE"
PROMPT_IDE_ENV = ROOT / ".venv-prompt-ide"
LENGTH_CONFIG = ROOT / ".config" / "arsvine-skills" / "length.toml"
TORCH_INDEX = "https://download.pytorch.org/whl/cpu"
LENGTH_WAIVER = re.compile(r'repo-kit:\s*allow length reason="[^"]+"')
NODE_ENV_UNAVAILABLE = 78
NODE_TEST_RUNNER = f"""\
import runpy, sys
try:
    import numpy, torch
except (ImportError, OSError, RuntimeError) as error:
    print(f'PyTorch or NumPy could not load: {{error}}', file=sys.stderr)
    raise SystemExit({NODE_ENV_UNAVAILABLE}) from error
sys.path.insert(0, '.')
runpy.run_module('unittest', run_name='__main__')
"""

type Scope = Literal["core", "desktop", "prompt-ide", "length"]
SCOPES = cast("tuple[Scope, ...]", get_args(Scope.__value__))


class Options(argparse.Namespace):
    scopes: list[Scope]
    jobs: int
    json: bool
    verbose: bool
    prompt_ide_python: Path | None
    install_torch: bool


@dataclass(frozen=True)
class Check:
    name: str
    exit_code: int
    seconds: float
    output: str = ""

    def report(self, *, verbose: bool) -> dict[str, object]:
        result: dict[str, object] = {"name": self.name, "exit_code": self.exit_code, "seconds": round(self.seconds, 3)}
        if self.output and (verbose or self.exit_code or self.name == "length/files"):
            result["output"] = self.output
        return result


def command(
    args: list[str], cwd: Path = ROOT, *, env: dict[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        args,
        cwd=cwd,
        env={**os.environ, "PYTHONUTF8": "1", **(env or {})},
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        encoding="utf-8",
        errors="replace",
        check=False,
    )


def check(name: str, args: list[str], cwd: Path = ROOT, *, env: dict[str, str] | None = None) -> Check:
    started = perf_counter()
    try:
        result = command(args, cwd, env=env)
    except OSError as error:
        return Check(name, 1, perf_counter() - started, str(error))
    return Check(name, result.returncode, perf_counter() - started, result.stdout.strip())


def python_check(name: str, module: str, *args: str, cwd: Path = ROOT) -> Check:
    return check(name, [sys.executable, "-m", module, *args], cwd)


def python_style(scope: str, *paths: str, cwd: Path = ROOT) -> list[Check]:
    return [
        python_check(f"{scope}/lint", "ruff", "check", *paths, cwd=cwd),
        python_check(f"{scope}/format", "ruff", "format", "--check", *paths, cwd=cwd),
    ]


def check_core() -> list[Check]:
    results = [
        *python_style("core", "src", "tests", "scripts"),
        python_check("core/types", "basedpyright", "--project", "pyproject.toml"),
        check("core/dictionary", [sys.executable, "scripts/build_tag_dictionary.py", "--check"]),
    ]
    with TemporaryDirectory(prefix="comfy-check-") as directory:
        root = Path(directory)
        config = root / "fixture.toml"
        config.write_text(f"[local]\nruntime_dir = {json.dumps((root / 'runtime').as_posix())}\n", encoding="utf-8")
        results.append(
            check(
                "core/tests",
                [sys.executable, "-m", "unittest", "discover", "-s", "tests", "--durations", "10"],
                env={
                    "COMFY_KIT_HOME": str(ROOT),
                    "COMFY_KIT_LOCAL": str(config),
                    "COMFY_STUDIO_DATA_DIR": str(root / "data"),
                },
            )
        )
    return results


def check_desktop() -> list[Check]:
    pnpm = shutil.which("pnpm.cmd" if os.name == "nt" else "pnpm") or shutil.which("pnpm")
    if pnpm is None:
        return [Check("desktop/pnpm", 1, 0, "Install pnpm to run the desktop checks.")]
    return [
        check(f"desktop/{task}", [pnpm, "run", task], DESKTOP) for task in ("typecheck", "test", "deadcode", "build")
    ]


def existing_node_python(options: Options) -> Path | None:
    if options.prompt_ide_python is not None:
        candidate = options.prompt_ide_python.expanduser().absolute()
        if not candidate.is_file():
            raise ValueError(f"Prompt IDE Python executable not found: {candidate}")
        return candidate
    if importlib.util.find_spec("torch") is not None and importlib.util.find_spec("numpy") is not None:
        return Path(sys.executable)
    return None


def cpu_node_python(*, install: bool) -> Path:
    python = PROMPT_IDE_ENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if python.is_file():
        probe = command(
            [
                str(python),
                "-I",
                "-c",
                "from importlib.util import find_spec; "
                "raise SystemExit(not (find_spec('torch') and find_spec('numpy')))",
            ]
        )
        if probe.returncode == 0:
            return python

    uv = shutil.which("uv")
    if uv is None:
        raise ValueError("Prompt IDE requires uv or --prompt-ide-python PATH with PyTorch and NumPy.")
    args = [uv, "--quiet", "--no-python-downloads"]
    if not install:
        args.append("--offline")
    setup = [
        ["venv", "--allow-existing", "--python", sys.executable, str(PROMPT_IDE_ENV)],
        ["pip", "install", "--index", TORCH_INDEX, "--python", str(python), "torch", "numpy"],
    ]
    for step in setup:
        result = command([*args, *step], PROMPT_IDE)
        if result.returncode:
            raise ValueError(
                "Prompt IDE requires Python with PyTorch and NumPy. Pass --prompt-ide-python PATH "
                f"or allow uv to download a CPU environment with --install-torch.\n{result.stdout.strip()}"
            )
    return python


def run_prompt_ide_tests(options: Options) -> tuple[Path, Check]:
    node_python = existing_node_python(options)
    if node_python is not None:
        tests = run_node_tests(node_python)
        if tests.exit_code != NODE_ENV_UNAVAILABLE or options.prompt_ide_python is not None:
            return node_python, tests
    node_python = cpu_node_python(install=options.install_torch)
    return node_python, run_node_tests(node_python, isolate=True)


def check_prompt_ide(options: Options) -> list[Check]:
    results = python_style("prompt-ide", "__init__.py", "prompt_ide", "tests", cwd=PROMPT_IDE)
    started = perf_counter()
    try:
        node_python, tests = run_prompt_ide_tests(options)
    except (OSError, ValueError) as error:
        results.append(Check("prompt-ide/python", 1, perf_counter() - started, str(error)))
        return results
    setup_seconds = max(0.0, perf_counter() - started - tests.seconds)
    if tests.exit_code == NODE_ENV_UNAVAILABLE:
        results.append(Check("prompt-ide/python", 1, setup_seconds, tests.output))
        return results
    results.append(Check("prompt-ide/python", 0, setup_seconds, str(node_python)))
    results.append(
        python_check(
            "prompt-ide/types",
            "basedpyright",
            "--project",
            "pyproject.toml",
            "--pythonpath",
            str(node_python),
            cwd=PROMPT_IDE,
        )
    )
    results.append(tests)
    return results


def run_node_tests(python: Path, *, isolate: bool = False) -> Check:
    args = [str(python), "-I", "-X", "utf8"] if isolate else [str(python)]
    return check("prompt-ide/tests", [*args, "-c", NODE_TEST_RUNNER, "discover", "-s", "tests"], PROMPT_IDE)


def length_limit(value: object, default: int) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) else default


def check_file_lengths() -> tuple[int, str]:
    from comfy_kit.types import as_opt_list, as_opt_table

    cfg = tomllib.loads(LENGTH_CONFIG.read_text(encoding="utf-8"))
    excludes = [str(item).removeprefix("**/") for item in (as_opt_list(cfg.get("exclude")) or [])]
    waived = {
        waiver["path"]
        for item in as_opt_list(cfg.get("waivers")) or []
        if (waiver := as_opt_table(item)) and isinstance(waiver.get("path"), str)
    }
    limits = as_opt_table(cfg.get("limits")) or {}
    defaults = as_opt_table(limits.get("default")) or {}
    extensions = as_opt_table(limits.get("extensions")) or {}
    default_warn = length_limit(defaults.get("warn"), 600)
    default_block = length_limit(defaults.get("block"), 800)
    tracked = subprocess.run(
        [
            "git",
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            ".",
            ":(exclude)local.toml",
            ":(exclude)studio_data",
            ":(exclude)legacy-readable-export",
            ":(exclude)user/prompt-ide",
            ":(exclude)custom_nodes/ComfyUI-Prompt-IDE/user",
        ],
        cwd=ROOT,
        capture_output=True,
        encoding="utf-8",
        check=True,
    )
    violations: list[str] = []
    blocked = False
    for rel in tracked.stdout.rstrip("\0").split("\0"):
        if (
            not rel
            or rel in waived
            or any(
                fnmatch.fnmatchcase(rel, pattern) or fnmatch.fnmatchcase(rel, f"*/{pattern}") for pattern in excludes
            )
        ):
            continue
        file = ROOT / rel
        if file.is_symlink() or not file.is_file():
            continue
        with file.open("rb") as stream:
            sample = stream.read(1024)
            if b"\x00" in sample:
                continue
            lines = (sample + stream.read()).decode("utf-8", errors="replace").splitlines()
        if any(LENGTH_WAIVER.search(line) for line in lines[:5]):
            continue
        ext = as_opt_table(extensions.get(file.suffix.lstrip(".").lower())) or {}
        warn = length_limit(ext.get("warn"), default_warn)
        block = length_limit(ext.get("block"), default_block)
        if len(lines) > block:
            blocked = True
            violations.append(f"BLOCK {rel}: {len(lines)} > {block}")
        elif len(lines) > warn:
            violations.append(f"WARN {rel}: {len(lines)} > {warn}")
    return int(blocked), "\n".join(violations)


def run_scope(scope: Scope, options: Options) -> list[Check]:
    match scope:
        case "core":
            return check_core()
        case "desktop":
            return check_desktop()
        case "prompt-ide":
            return check_prompt_ide(options)
        case "length":
            started = perf_counter()
            try:
                status, findings = check_file_lengths()
            except (ImportError, OSError, ValueError, subprocess.CalledProcessError) as error:
                status, findings = 1, str(error)
            return [Check("length/files", status, perf_counter() - started, findings)]


def show_result(result: Check, *, verbose: bool) -> None:
    status = "FAIL" if result.exit_code else "PASS"
    print(f"{status} {result.name} {result.seconds:.2f}s")
    if result.output and (result.exit_code or verbose or result.name == "length/files"):
        print(result.output)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scopes", nargs="*", metavar="SCOPE", help=f"{', '.join(SCOPES)} (default: all)")
    parser.add_argument("--jobs", type=int, default=3, help="Maximum number of independent scopes to run together")
    parser.add_argument("--json", action="store_true", help="Emit one JSON object with status and timings")
    parser.add_argument("--verbose", action="store_true", help="Include full output from passing checks")
    torch_options = parser.add_mutually_exclusive_group()
    torch_options.add_argument("--prompt-ide-python", type=Path, help="Existing Python with PyTorch and NumPy")
    torch_options.add_argument(
        "--install-torch", action="store_true", help="Allow uv to download a CPU test environment"
    )
    options = Options()
    parser.parse_intermixed_args(namespace=options)
    unknown = [scope for scope in options.scopes if scope not in SCOPES]
    if unknown:
        parser.error(f"unknown scope: {', '.join(unknown)}")
    if options.jobs < 1:
        parser.error("--jobs must be at least 1")

    scopes: list[Scope] = list(dict.fromkeys(options.scopes)) or list(SCOPES)
    started = perf_counter()
    if not options.json:
        print(f"Checking {', '.join(scopes)} ...", flush=True)
    by_scope: dict[Scope, list[Check]] = {}
    with ThreadPoolExecutor(max_workers=min(options.jobs, len(scopes))) as executor:
        pending: dict[Future[list[Check]], Scope] = {
            executor.submit(run_scope, scope, options): scope for scope in scopes
        }
        for future in as_completed(pending):
            results = future.result()
            by_scope[pending[future]] = results
            if not options.json:
                for result in results:
                    show_result(result, verbose=options.verbose)
    results = [result for scope in scopes for result in by_scope[scope]]
    ok = all(result.exit_code == 0 for result in results)
    elapsed = round(perf_counter() - started, 3)
    if options.json:
        payload = [result.report(verbose=options.verbose) for result in results]
        print(json.dumps({"ok": ok, "seconds": elapsed, "checks": payload}, ensure_ascii=True))
    else:
        print(f"{'All checks passed' if ok else 'Verification failed'} in {elapsed:.2f}s.")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
