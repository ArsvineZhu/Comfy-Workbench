"""Run the named repository checks used by both developers and CI."""

from __future__ import annotations

import argparse
import fnmatch
import hashlib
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
from time import perf_counter
from typing import Literal, cast, get_args

import verify_e2e

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / "apps" / "desktop"
TAURI_MANIFEST = DESKTOP / "src-tauri" / "Cargo.toml"
PROTOCOL_PKG = ROOT / "packages" / "protocol"
CLIENT_PKG = ROOT / "packages" / "client"
PY_WORKER = ROOT / "python"
PROMPT_IDE = ROOT / "custom_nodes" / "ComfyUI-Prompt-IDE"
PROMPT_IDE_ENV = ROOT / ".venv-prompt-ide"
LENGTH_CONFIG = ROOT / ".config" / "skills" / "length.toml"
TORCH_INDEX = "https://download.pytorch.org/whl/cpu"
LENGTH_WAIVER = re.compile(r'repo-kit:\s*allow length reason="[^"]+"')
NODE_ENV_UNAVAILABLE = 78
PRIVACY_EXCLUDES = (
    ":(exclude)local.toml",
    ":(exclude)studio_data",
    ":(exclude)legacy-readable-export",
    ":(exclude)user/prompt-ide",
    ":(exclude)custom_nodes/ComfyUI-Prompt-IDE/user",
)
CONTRACT_OUTPUT_DIRS = (
    ROOT / "packages" / "protocol" / "src" / "generated",
    ROOT / "python" / "workbench_worker" / "schemas",
)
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

type Scope = Literal[
    "rust",
    "contracts",
    "dictionary",
    "py-worker",
    "desktop",
    "tauri",
    "prompt-ide",
    "scripts",
    "hygiene",
    "length",
    "e2e",
]
SCOPES = cast("tuple[Scope, ...]", get_args(Scope.__value__))


class Options(argparse.Namespace):
    scopes: list[Scope]
    jobs: int
    json: bool
    verbose: bool
    changed: bool
    update_contracts: bool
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


def python_check(name: str, module: str, *args: str, cwd: Path = ROOT, env: dict[str, str] | None = None) -> Check:
    return check(name, [sys.executable, "-m", module, *args], cwd, env=env)


def python_style(scope: str, *paths: str, cwd: Path = ROOT) -> list[Check]:
    return [
        python_check(f"{scope}/lint", "ruff", "check", *paths, cwd=cwd),
        python_check(f"{scope}/format", "ruff", "format", "--check", *paths, cwd=cwd),
    ]


def check_scripts() -> list[Check]:
    return [
        *python_style("scripts", "scripts", "tests", "e2e/sim"),
        python_check("scripts/types", "basedpyright", "--project", "pyproject.toml"),
        check("scripts/tests", [sys.executable, "-m", "unittest", "discover", "-s", "tests", "--durations", "10"]),
    ]


def _pnpm_executable() -> str | None:
    return shutil.which("pnpm.cmd" if os.name == "nt" else "pnpm") or shutil.which("pnpm")


def _is_ci() -> bool:
    return os.environ.get("CI", "").strip().lower() in {"1", "true", "yes"}


def check_hygiene() -> list[Check]:
    cargo, ci_mode = shutil.which("cargo"), _is_ci()
    c, deny = cargo or "cargo", ("check", "bans", "licenses", "sources")
    tools: list[tuple[str, str, list[str]]] = [
        ("shear", "cargo-shear", [c, "shear"]),
        ("deny", "cargo-deny", [c, "deny", *deny]),
    ]
    if TAURI_MANIFEST.is_file():
        tools += [
            ("shear-tauri", "cargo-shear", [c, "shear", str(TAURI_MANIFEST.parent)]),
            ("deny-tauri", "cargo-deny", [c, "deny", "--manifest-path", str(TAURI_MANIFEST), *deny]),
        ]
    tools.append(("typos", "typos", ["typos"]))
    results: list[Check] = []
    for label, binary, args in tools:
        resolved = shutil.which(binary)
        if resolved is None or (binary.startswith("cargo-") and cargo is None):
            msg = f"Missing required CI hygiene tool: {binary}" if ci_mode else f"skipped ({binary} not installed)"
            results.append(Check(f"hygiene/{label}", int(ci_mode), 0.0, msg))
        else:
            results.append(check(f"hygiene/{label}", [resolved, *args[1:]] if args[0] == binary else args))
    return results


def check_desktop() -> list[Check]:
    pnpm = _pnpm_executable()
    if pnpm is None:
        return [Check("desktop/pnpm", 1, 0, "Install pnpm to run the desktop checks.")]
    tasks: list[tuple[str, list[str], Path]] = [
        (f"desktop/{task}", [pnpm, "run", task], DESKTOP) for task in ("lint", "typecheck", "test", "deadcode", "build")
    ]
    if (PROTOCOL_PKG / "src" / "generated" / "index.ts").is_file():
        tasks.append(("protocol/typecheck", [pnpm, "run", "typecheck"], PROTOCOL_PKG))
        if (CLIENT_PKG / "package.json").is_file():
            tasks.extend((f"client/{task}", [pnpm, "run", task], CLIENT_PKG) for task in ("lint", "typecheck", "test"))
    return [check(n, a, c) for n, a, c in tasks] + verify_e2e.check_e2e_static(ROOT, check, Check)


def check_tauri() -> list[Check]:
    cargo = shutil.which("cargo")
    if cargo is None:
        return [Check("tauri/cargo", 1, 0, "Install Rust (cargo) to run the tauri scope.")]
    if not TAURI_MANIFEST.is_file():
        return [Check("tauri/manifest", 1, 0, f"Missing {TAURI_MANIFEST.relative_to(ROOT)}")]
    results: list[Check] = []
    if not (DESKTOP / "dist" / "index.html").is_file():
        pnpm = _pnpm_executable()
        if pnpm is None:
            return [Check("tauri/dist", 1, 0, "apps/desktop/dist missing and pnpm not found to build it.")]
        build_dist = check("tauri/dist", [pnpm, "run", "build"], DESKTOP)
        results.append(build_dist)
        if build_dist.exit_code != 0:
            return results
    manifest = str(TAURI_MANIFEST)
    fmt = check("tauri/fmt", [cargo, "fmt", "--manifest-path", manifest, "--", "--check"])
    clippy = check(
        "tauri/clippy", [cargo, "clippy", "--manifest-path", manifest, "--all-targets", "--", "-D", "warnings"]
    )
    return [*results, fmt, clippy]


def check_rust() -> list[Check]:
    cargo = shutil.which("cargo")
    if cargo is None:
        return [Check("rust/cargo", 1, 0, "Install Rust (cargo) to run the rust scope.")]
    if not (ROOT / "Cargo.toml").is_file():
        return [Check("rust/workspace", 1, 0, "Workspace Cargo.toml not found at repository root.")]
    test_args = (
        [cargo, "nextest", "run", "--workspace"] if shutil.which("cargo-nextest") else [cargo, "test", "--workspace"]
    )
    return [
        check("rust/fmt", [cargo, "fmt", "--all", "--", "--check"]),
        check("rust/clippy", [cargo, "clippy", "--workspace", "--all-targets", "--", "-D", "warnings"]),
        check("rust/test", test_args),
    ]


def _snapshot_tree(directories: tuple[Path, ...]) -> dict[str, str]:
    snapshot: dict[str, str] = {}
    for directory in directories:
        if not directory.is_dir():
            continue
        for file in sorted(directory.rglob("*")):
            if file.is_file():
                snapshot[file.relative_to(ROOT).as_posix()] = hashlib.sha256(file.read_bytes()).hexdigest()
    return snapshot


def check_contracts(options: Options) -> list[Check]:
    cargo = shutil.which("cargo")
    if cargo is None:
        return [Check("contracts/cargo", 1, 0, "Install Rust (cargo) to export and verify contracts.")]
    before = _snapshot_tree(CONTRACT_OUTPUT_DIRS)
    export = check("contracts/export", [cargo, "run", "-q", "-p", "workbench-contracts", "--bin", "export-contracts"])
    if export.exit_code != 0:
        return [export]
    started = perf_counter()
    after = _snapshot_tree(CONTRACT_OUTPUT_DIRS)
    index_ts = PROTOCOL_PKG / "src" / "generated" / "index.ts"
    if not index_ts.is_file():
        return [export, Check("contracts/drift", 1, perf_counter() - started, f"Missing {index_ts.relative_to(ROOT)}")]
    if options.update_contracts:
        return [export]
    drifted = [
        *(f"ADDED {path}" for path in sorted(after.keys() - before.keys())),
        *(f"REMOVED {path}" for path in sorted(before.keys() - after.keys())),
        *(f"MODIFIED {path}" for path in sorted(before.keys() & after.keys()) if before[path] != after[path]),
    ]
    if drifted:
        detail = "Generated contract files differ from crates/contracts. Run export-contracts:\n" + "\n".join(drifted)
        return [export, Check("contracts/drift", 1, perf_counter() - started, detail)]
    return [export, Check("contracts/drift", 0, perf_counter() - started)]


def check_dictionary() -> list[Check]:
    cargo = shutil.which("cargo")
    if cargo is None:
        return [Check("dictionary/cargo", 1, 0, "Install Rust (cargo) to verify the dictionary snapshot.")]
    return [
        check(
            "dictionary/snapshot",
            [cargo, "run", "-q", "-p", "workbench-dictionary", "--bin", "build-dictionary", "--", "--check"],
        )
    ]


def check_py_worker() -> list[Check]:
    pyproject = PY_WORKER / "pyproject.toml"
    if not pyproject.is_file():
        return [Check("py-worker/package", 1, 0, "python/pyproject.toml not found.")]
    return [
        *python_style("py-worker", "python"),
        python_check("py-worker/types", "basedpyright", "--project", str(pyproject)),
        check(
            "py-worker/tests",
            [sys.executable, "-m", "unittest", "discover", "-s", "tests"],
            cwd=PY_WORKER,
            env={"PYTHONPATH": str(PY_WORKER)},
        ),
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
    args = [uv, "--quiet", "--no-python-downloads", *([] if install else ["--offline"])]
    setup = (
        ["venv", "--allow-existing", "--python", sys.executable, str(PROMPT_IDE_ENV)],
        ["pip", "install", "--index", TORCH_INDEX, "--python", str(python), "torch", "numpy"],
    )
    for step in setup:
        result = command([*args, *step], PROMPT_IDE)
        if result.returncode:
            raise ValueError(
                "Prompt IDE requires Python with PyTorch and NumPy. Pass --prompt-ide-python PATH "
                f"or allow uv to download a CPU environment with --install-torch.\n{result.stdout.strip()}"
            )
    return python


def run_node_tests(python: Path, *, isolate: bool = False) -> Check:
    args = [str(python), "-I", "-X", "utf8"] if isolate else [str(python)]
    return check("prompt-ide/tests", [*args, "-c", NODE_TEST_RUNNER, "discover", "-s", "tests"], PROMPT_IDE)


def check_prompt_ide(options: Options) -> list[Check]:
    results = python_style("prompt-ide", "__init__.py", "prompt_ide", "tests", cwd=PROMPT_IDE)
    started = perf_counter()
    try:
        node_python = existing_node_python(options)
        tests = run_node_tests(node_python) if node_python is not None else None
        if tests is None or (tests.exit_code == NODE_ENV_UNAVAILABLE and options.prompt_ide_python is None):
            node_python = cpu_node_python(install=options.install_torch)
            tests = run_node_tests(node_python, isolate=True)
    except (OSError, ValueError) as error:
        return [*results, Check("prompt-ide/python", 1, perf_counter() - started, str(error))]
    setup_seconds = max(0.0, perf_counter() - started - tests.seconds)
    if tests.exit_code == NODE_ENV_UNAVAILABLE:
        return [*results, Check("prompt-ide/python", 1, setup_seconds, tests.output)]
    types = python_check(
        "prompt-ide/types",
        "basedpyright",
        "--project",
        "pyproject.toml",
        "--pythonpath",
        str(node_python),
        cwd=PROMPT_IDE,
    )
    return [*results, Check("prompt-ide/python", 0, setup_seconds, str(node_python)), types, tests]


def _as_opt_list(value: object) -> list[object] | None:
    return cast("list[object]", value) if isinstance(value, list) else None


def _as_opt_table(value: object) -> dict[str, object] | None:
    return cast("dict[str, object]", value) if isinstance(value, dict) else None


def length_limit(value: object, default: int) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) else default


def check_file_lengths() -> tuple[int, str]:
    cfg = tomllib.loads(LENGTH_CONFIG.read_text(encoding="utf-8"))
    excludes = [str(item).removeprefix("**/") for item in (_as_opt_list(cfg.get("exclude")) or [])]
    waived = {
        waiver["path"]
        for item in _as_opt_list(cfg.get("waivers")) or []
        if (waiver := _as_opt_table(item)) and isinstance(waiver.get("path"), str)
    }
    limits = _as_opt_table(cfg.get("limits")) or {}
    defaults = _as_opt_table(limits.get("default")) or {}
    extensions = _as_opt_table(limits.get("extensions")) or {}
    default_warn = length_limit(defaults.get("warn"), 600)
    default_block = length_limit(defaults.get("block"), 800)
    tracked = subprocess.run(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ".", *PRIVACY_EXCLUDES],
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
        ext = _as_opt_table(extensions.get(file.suffix.lstrip(".").lower())) or {}
        warn = length_limit(ext.get("warn"), default_warn)
        block = length_limit(ext.get("block"), default_block)
        if len(lines) > block:
            blocked = True
            violations.append(f"BLOCK {rel}: {len(lines)} > {block}")
        elif len(lines) > warn:
            violations.append(f"WARN {rel}: {len(lines)} > {warn}")
    return int(blocked), "\n".join(violations)


def _changed_files() -> list[str]:
    paths: list[str] = []
    for git_args in (
        ["git", "diff", "--name-only", "HEAD", "--", ".", *PRIVACY_EXCLUDES],
        ["git", "ls-files", "--others", "--exclude-standard", "--", ".", *PRIVACY_EXCLUDES],
    ):
        result = subprocess.run(git_args, cwd=ROOT, capture_output=True, encoding="utf-8", check=True)
        paths.extend(line.strip() for line in result.stdout.splitlines() if line.strip())
    return list(dict.fromkeys(paths))


def detect_changed_scopes() -> list[Scope]:
    selected: list[Scope] = []
    hygiene_roots = {
        "Cargo.toml",
        "Cargo.lock",
        "deny.toml",
        "_typos.toml",
        ".config/nextest.toml",
        "justfile",
        ".oxlintrc.json",
    }
    hygiene_dirs = ("crates/", "apps/", "packages/", "scripts/", "tests/", "python/", "custom_nodes/", "e2e/")

    def add(*items: Scope) -> None:
        for item in items:
            if item not in selected:
                selected.append(item)

    for rel in _changed_files():
        if rel in hygiene_roots or rel.startswith(hygiene_dirs):
            add("hygiene")
        if rel.startswith(("crates/dictionary/", "data/tags/")):
            add("rust", "dictionary")
        elif rel.startswith(("crates/", "apps/server/", "apps/cli/", ".cargo/")) or rel in {
            "Cargo.toml",
            "Cargo.lock",
            "rust-toolchain.toml",
        }:
            add("rust", "contracts")
        elif rel.startswith("apps/desktop/src-tauri/"):
            add("tauri")
        elif rel.startswith("python/"):
            add("py-worker")
            if rel.startswith("python/workbench_worker/schemas/"):
                add("contracts")
        elif rel.startswith(("packages/", "apps/desktop/")) or rel in {
            "pnpm-workspace.yaml",
            "pnpm-lock.yaml",
            "config/settings.json",
            ".oxlintrc.json",
        }:
            add("desktop")
            if rel.startswith("packages/protocol/src/generated/"):
                add("contracts")
        elif rel.startswith(("scripts/", "tests/")) or rel in {"manifest.toml", "pyproject.toml", "uv.lock"}:
            add("scripts")
        elif rel.startswith("e2e/"):
            add("desktop", "scripts")
        elif rel.startswith("custom_nodes/"):
            add("prompt-ide")
            if rel.endswith(("workflow_modes.json", "workflow_modes.py")):
                add("scripts")

    add("length")
    return selected


def default_scopes() -> list[Scope]:
    return [scope for scope in SCOPES if scope != "e2e"]


def _check_length_scope() -> list[Check]:
    started = perf_counter()
    try:
        status, findings = check_file_lengths()
    except (ImportError, OSError, ValueError, subprocess.CalledProcessError) as error:
        status, findings = 1, str(error)
    return [Check("length/files", status, perf_counter() - started, findings)]


def run_scope(scope: Scope, options: Options) -> list[Check]:
    dispatch = {
        "rust": check_rust,
        "contracts": lambda: check_contracts(options),
        "dictionary": check_dictionary,
        "py-worker": check_py_worker,
        "desktop": check_desktop,
        "tauri": check_tauri,
        "prompt-ide": lambda: check_prompt_ide(options),
        "scripts": check_scripts,
        "hygiene": check_hygiene,
        "length": _check_length_scope,
        "e2e": lambda: verify_e2e.check_e2e(ROOT, check, Check, lambda item: item.exit_code != 0),
    }
    return dispatch[scope]()


def show_result(result: Check, *, verbose: bool) -> None:
    print(f"{'FAIL' if result.exit_code else 'PASS'} {result.name} {result.seconds:.2f}s")
    if result.output and (result.exit_code or verbose or result.name == "length/files"):
        print(result.output)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scopes", nargs="*", metavar="SCOPE", help=f"{', '.join(SCOPES)} (default: all active)")
    parser.add_argument("--jobs", type=int, default=3, help="Maximum number of independent scopes to run together")
    parser.add_argument("--json", action="store_true", help="Emit one JSON object with status and timings")
    parser.add_argument("--verbose", action="store_true", help="Include full output from passing checks")
    parser.add_argument("--changed", action="store_true", help="Run only scopes impacted by uncommitted changes")
    parser.add_argument("--update-contracts", action="store_true", help="Allow contracts scope to refresh files")
    torch_options = parser.add_mutually_exclusive_group()
    torch_options.add_argument("--prompt-ide-python", type=Path, help="Existing Python with PyTorch and NumPy")
    torch_options.add_argument(
        "--install-torch", action="store_true", help="Allow uv to download a CPU test environment"
    )
    options = Options()
    parser.parse_intermixed_args(namespace=options)
    if unknown := [scope for scope in options.scopes if scope not in SCOPES]:
        parser.error(f"unknown scope: {', '.join(unknown)}")
    if options.jobs < 1:
        parser.error("--jobs must be at least 1")

    scopes: list[Scope] = (
        list(dict.fromkeys(options.scopes))
        if options.scopes
        else (detect_changed_scopes() if options.changed else default_scopes())
    )
    started = perf_counter()
    if not options.json:
        print(f"Checking {', '.join(scopes)} ...", flush=True)

    deferred_tauri = "desktop" in scopes and "tauri" in scopes
    first_wave: list[Scope] = [scope for scope in scopes if not (deferred_tauri and scope == "tauri")]
    by_scope: dict[Scope, list[Check]] = {}
    with ThreadPoolExecutor(max_workers=min(options.jobs, len(first_wave))) as executor:
        pending: dict[Future[list[Check]], Scope] = {executor.submit(run_scope, s, options): s for s in first_wave}
        for future in as_completed(pending):
            results = future.result()
            by_scope[pending[future]] = results
            if not options.json:
                for result in results:
                    show_result(result, verbose=options.verbose)
    if deferred_tauri:
        by_scope["tauri"] = run_scope("tauri", options)
        if not options.json:
            for result in by_scope["tauri"]:
                show_result(result, verbose=options.verbose)

    results = [result for scope in scopes for result in by_scope[scope]]
    ok = all(result.exit_code == 0 for result in results)
    elapsed = round(perf_counter() - started, 3)
    if options.json:
        failed = [
            {"name": r.name, "exit_code": r.exit_code, "tail": "\n".join(r.output.splitlines()[-40:])}
            for r in results
            if r.exit_code != 0
        ]
        summary = {
            "ok": ok,
            "seconds": elapsed,
            "scopes": scopes,
            "failed": failed,
            "checks": [r.report(verbose=options.verbose) for r in results],
        }
        print(json.dumps(summary, ensure_ascii=True))
    else:
        print(f"{'All checks passed' if ok else 'Verification failed'} in {elapsed:.2f}s.")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
