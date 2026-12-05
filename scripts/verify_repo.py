"""Unified repository-wide verification for Comfy Workbench (CLI, Studio & Hub, and ComfyUI-Prompt-IDE)."""

from __future__ import annotations

import argparse
import fnmatch
import os
import re
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path

from comfy_kit.manifest import load_kit_config
from comfy_kit.types import as_opt_list, as_opt_table

ROOT = Path(__file__).resolve().parents[1]
PROMPT_IDE_DIR = ROOT / "custom_nodes" / "ComfyUI-Prompt-IDE"
LENGTH_CONFIG = ROOT / ".config" / "arsvine-skills" / "length.toml"
WAIVER_RE = re.compile(r'repo-kit:\s*allow length reason="[^"]+"')
ALL_SCRIPTS = (
    "scripts/verify_repo.py",
    "scripts/build_tag_dictionary.py",
)
_TORCH_CPU_INDEX = "https://download.pytorch.org/whl/cpu"


def _int_or_default(value: object, default: int) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) else default


def _python_has_torch(python_exe: Path) -> bool:
    if not python_exe.is_file():
        return False
    proc = subprocess.run(
        [str(python_exe), "-c", "import torch"],
        capture_output=True,
        check=False,
        timeout=20,
    )
    return proc.returncode == 0


def resolve_prompt_ide_python(explicit: Path | None) -> Path | None:
    if explicit is not None:
        candidate = explicit.expanduser().resolve()
        if not candidate.is_file():
            raise SystemExit(f"Prompt-IDE Python executable not found: {candidate}")
        return candidate

    try:
        cfg = load_kit_config(manifest_path=ROOT / "manifest.toml")
        if _python_has_torch(cfg.local.python_exe):
            return cfg.local.python_exe
    except (OSError, ValueError):
        pass

    current = Path(sys.executable)
    if _python_has_torch(current):
        return current
    return None


def _is_excluded(rel_posix: str, patterns: list[str]) -> bool:
    for pattern in patterns:
        trimmed = pattern.removeprefix("**/")
        if fnmatch.fnmatch(rel_posix, pattern) or fnmatch.fnmatch(rel_posix, trimmed):
            return True
    return False


def check_file_lengths() -> tuple[bool, str]:
    cfg = tomllib.loads(LENGTH_CONFIG.read_text(encoding="utf-8"))
    excludes = [str(item) for item in (as_opt_list(cfg.get("exclude")) or [])]
    waived_paths: set[str] = set()
    for waiver in as_opt_list(cfg.get("waivers")) or []:
        waiver_map = as_opt_table(waiver) or {}
        path_value = waiver_map.get("path")
        if isinstance(path_value, str):
            waived_paths.add(path_value.replace("\\", "/"))

    limits = as_opt_table(cfg.get("limits")) or {}
    default_cfg = as_opt_table(limits.get("default")) or {}
    ext_map = as_opt_table(limits.get("extensions")) or {}
    default_warn = _int_or_default(default_cfg.get("warn"), 600)
    default_block = _int_or_default(default_cfg.get("block"), 800)

    tracked = subprocess.run(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    violations: list[str] = []
    for raw_rel in tracked.stdout.splitlines():
        rel = raw_rel.strip().replace("\\", "/")
        if not rel or rel in waived_paths or _is_excluded(rel, excludes):
            continue
        file = ROOT / rel
        if not file.is_file():
            continue
        data = file.read_bytes()
        if b"\x00" in data[:1024]:
            continue
        lines = data.decode("utf-8", errors="replace").splitlines()
        if any(WAIVER_RE.search(line) for line in lines[:5]):
            continue
        ext = file.suffix.lstrip(".").lower()
        ext_limits = (as_opt_table(ext_map.get(ext)) or {}) if ext else {}
        warn = _int_or_default(ext_limits.get("warn"), default_warn)
        block = _int_or_default(ext_limits.get("block"), default_block)
        if len(lines) > block:
            violations.append(f"BLOCK {rel}: {len(lines)} > {block}")
        elif len(lines) > warn:
            violations.append(f"WARN {rel}: {len(lines)} > {warn}")
    if violations:
        return False, "\n".join(violations)
    return True, "All non-excluded tracked files are within configured line limits."


def run_cmd(name: str, cmd: list[str], cwd: Path, env: dict[str, str]) -> bool:
    print(f"==> {name}")
    proc = subprocess.run(cmd, cwd=cwd, env=env, check=False)
    return proc.returncode == 0


def _prompt_ide_checks(py_venv: str, torch_py: Path | None) -> list[tuple[str, list[str], Path]]:
    test_runner = (
        "import sys, unittest; sys.path.insert(0, '.'); "
        "suite = unittest.defaultTestLoader.discover('tests'); "
        "res = unittest.TextTestRunner(verbosity=2).run(suite); "
        "sys.exit(0 if res.wasSuccessful() else 1)"
    )
    if torch_py is not None:
        return [
            (
                "basedpyright_prompt_ide",
                [
                    py_venv,
                    "-m",
                    "basedpyright",
                    "--project",
                    str(PROMPT_IDE_DIR / "pyproject.toml"),
                    "--pythonpath",
                    str(torch_py),
                ],
                ROOT,
            ),
            ("prompt_ide_tests", [str(torch_py), "-c", test_runner], PROMPT_IDE_DIR),
        ]

    uv_bin = shutil.which("uv") or "uv"
    return [
        (
            "basedpyright_prompt_ide",
            [
                uv_bin,
                "run",
                "--no-project",
                "--index",
                _TORCH_CPU_INDEX,
                "--with",
                "torch",
                "--with",
                "numpy",
                "--with",
                "basedpyright",
                "basedpyright",
                "--project",
                "pyproject.toml",
            ],
            PROMPT_IDE_DIR,
        ),
        (
            "prompt_ide_tests",
            [
                uv_bin,
                "run",
                "--no-project",
                "--index",
                _TORCH_CPU_INDEX,
                "--with",
                "torch",
                "python",
                "-c",
                test_runner,
            ],
            PROMPT_IDE_DIR,
        ),
    ]


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify entire Comfy Workbench repository.")
    parser.add_argument(
        "--prompt-ide-python",
        type=Path,
        default=None,
        help="Optional Python executable with PyTorch installed for Prompt-IDE typecheck and unit tests",
    )
    parser.add_argument("--skip-build", action="store_true", help="Skip Studio desktop Vite build")
    parser.add_argument("--length-only", action="store_true", help="Run only file-length governance check")
    args = parser.parse_args()

    if bool(args.length_only):
        print("==> length_limits")
        ok, msg = check_file_lengths()
        print(msg)
        return 0 if ok else 1

    py_venv = sys.executable
    torch_py = resolve_prompt_ide_python(args.prompt_ide_python)
    pnpm_bin = shutil.which("pnpm") or shutil.which("pnpm.cmd") or "pnpm"

    env = os.environ.copy()
    env["pnpm_config_pm_on_fail"] = "ignore"
    venv_scripts = str(Path(py_venv).parent)
    env["PATH"] = f"{venv_scripts}{os.pathsep}{env.get('PATH', '')}"

    checks: list[tuple[str, list[str], Path]] = [
        (
            "ruff_check",
            [py_venv, "-m", "ruff", "check", "src", "tests", "scripts", "custom_nodes/ComfyUI-Prompt-IDE"],
            ROOT,
        ),
        (
            "ruff_format",
            [py_venv, "-m", "ruff", "format", "--check", "src", "tests", "scripts", "custom_nodes/ComfyUI-Prompt-IDE"],
            ROOT,
        ),
        ("basedpyright_core", [py_venv, "-m", "basedpyright", "--project", "pyproject.toml"], ROOT),
        ("basedpyright_scripts", [py_venv, "-m", "basedpyright", *ALL_SCRIPTS], ROOT),
        ("tag_dictionary_check", [py_venv, "scripts/build_tag_dictionary.py", "--check"], ROOT),
        ("kit_unit_tests", [py_venv, "-m", "unittest", "discover", "-s", "tests", "-v"], ROOT),
        *_prompt_ide_checks(py_venv, torch_py),
        ("studio_desktop_typecheck", [pnpm_bin, "--dir", str(ROOT / "apps" / "desktop"), "run", "typecheck"], ROOT),
        ("studio_desktop_test", [pnpm_bin, "--dir", str(ROOT / "apps" / "desktop"), "run", "test"], ROOT),
        ("studio_desktop_deadcode", [pnpm_bin, "--dir", str(ROOT / "apps" / "desktop"), "run", "deadcode"], ROOT),
    ]
    if not bool(args.skip_build):
        checks.append(
            ("studio_desktop_build", [pnpm_bin, "--dir", str(ROOT / "apps" / "desktop"), "run", "build"], ROOT)
        )

    for name, cmd, cwd in checks:
        if not run_cmd(name, cmd, cwd, env):
            print(f"FAILED at step: {name}", file=sys.stderr)
            return 1

    print("==> length_limits")
    ok, msg = check_file_lengths()
    print(msg)
    if not ok:
        return 1
    print("\nALL REPOSITORY CHECKS PASSED.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
