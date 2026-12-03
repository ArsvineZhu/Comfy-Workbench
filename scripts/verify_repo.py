"""Unified repository-wide verification for comfy-kit, FineKnobs, and ComfyUI-Prompt-IDE."""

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
from typing import cast

ROOT = Path(__file__).resolve().parents[1]
PROMPT_IDE_DIR = ROOT / "custom_nodes" / "ComfyUI-Prompt-IDE"
LENGTH_CONFIG = ROOT / ".config" / "arsvine-skills" / "length.toml"
WAIVER_RE = re.compile(r'repo-kit:\s*allow length reason="[^"]+"')


def _as_dict(value: object) -> dict[str, object]:
    if isinstance(value, dict):
        raw_map = cast("dict[object, object]", value)
        return {str(key): entry for key, entry in raw_map.items()}
    return {}


def _as_list(value: object) -> list[object]:
    return cast("list[object]", value) if isinstance(value, list) else []


def _as_int(value: object, default: int) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) else default


def resolve_comfy_root(explicit: Path | None) -> Path:
    if explicit is not None:
        root = explicit.expanduser().resolve()
    else:
        local_toml = ROOT / "local.toml"
        if not local_toml.is_file():
            raise SystemExit("Missing --comfy-root and local.toml not found.")
        parsed = tomllib.loads(local_toml.read_text(encoding="utf-8"))
        local_cfg = _as_dict(parsed.get("local"))
        raw = local_cfg.get("comfy_root")
        if not isinstance(raw, str) or not raw.strip():
            raise SystemExit("Missing --comfy-root and [local].comfy_root in local.toml.")
        candidate = Path(raw).expanduser()
        root = candidate.resolve() if candidate.is_absolute() else (ROOT / candidate).resolve()
    if not (root / "main.py").is_file():
        raise SystemExit(f"ComfyUI host not found: {root}")
    return root


def resolve_host_python(comfy_root: Path) -> str:
    candidates = [
        comfy_root.parent / "python_embeded" / "python.exe",
        comfy_root / ".venv" / "Scripts" / "python.exe",
        comfy_root / ".venv" / "bin" / "python",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return sys.executable


def _is_excluded(rel_posix: str, patterns: list[str]) -> bool:
    for pattern in patterns:
        trimmed = pattern.removeprefix("**/")
        if fnmatch.fnmatch(rel_posix, pattern) or fnmatch.fnmatch(rel_posix, trimmed):
            return True
    return False


def check_file_lengths() -> tuple[bool, str]:
    cfg = tomllib.loads(LENGTH_CONFIG.read_text(encoding="utf-8"))
    excludes = [str(item) for item in _as_list(cfg.get("exclude"))]
    waived_paths: set[str] = set()
    for waiver in _as_list(cfg.get("waivers")):
        waiver_map = _as_dict(waiver)
        path_value = waiver_map.get("path")
        if isinstance(path_value, str):
            waived_paths.add(path_value.replace("\\", "/"))

    limits = _as_dict(cfg.get("limits"))
    default_cfg = _as_dict(limits.get("default"))
    ext_map = _as_dict(limits.get("extensions"))
    default_warn = _as_int(default_cfg.get("warn"), 400)
    default_block = _as_int(default_cfg.get("block"), 800)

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
        ext_limits = _as_dict(ext_map.get(ext)) if ext else {}
        warn = _as_int(ext_limits.get("warn"), default_warn)
        block = _as_int(ext_limits.get("block"), default_block)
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


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify entire comfy-kit repository.")
    parser.add_argument("--comfy-root", type=Path, default=None, help="ComfyUI host directory containing main.py")
    parser.add_argument("--skip-build", action="store_true", help="Skip vite builds in Prompt IDE and Studio desktop")
    parser.add_argument("--length-only", action="store_true", help="Run only file-length governance check")
    args = parser.parse_args()

    if bool(args.length_only):
        print("==> length_limits")
        ok, msg = check_file_lengths()
        print(msg)
        return 0 if ok else 1

    comfy_root = resolve_comfy_root(args.comfy_root)
    py_venv = sys.executable
    py_host = resolve_host_python(comfy_root)
    pnpm_bin = shutil.which("pnpm") or shutil.which("pnpm.cmd") or "pnpm"

    env = os.environ.copy()
    env["pnpm_config_pm_on_fail"] = "ignore"
    venv_scripts = str(Path(py_venv).parent)
    env["PATH"] = f"{venv_scripts}{os.pathsep}{env.get('PATH', '')}"

    checks: list[tuple[str, list[str], Path]] = [
        ("ruff_check", [py_venv, "-m", "ruff", "check", "src", "tests", "scripts", "custom_nodes/FineKnobs"], ROOT),
        (
            "ruff_format",
            [py_venv, "-m", "ruff", "format", "--check", "src", "tests", "scripts", "custom_nodes/FineKnobs"],
            ROOT,
        ),
        ("basedpyright_core", [py_venv, "-m", "basedpyright", "--project", "pyproject.toml"], ROOT),
        ("basedpyright_verify_repo", [py_venv, "-m", "basedpyright", "scripts/verify_repo.py"], ROOT),
        ("basedpyright_fineknobs", [py_venv, "-m", "basedpyright", "custom_nodes/FineKnobs"], ROOT),
        ("kit_unit_tests", [py_venv, "-m", "unittest", "discover", "-s", "tests", "-v"], ROOT),
        (
            "prompt_ide_verify",
            [
                py_host,
                "scripts/verify.py",
                "--comfy-root",
                str(comfy_root),
                *(["--skip-build"] if bool(args.skip_build) else []),
            ],
            PROMPT_IDE_DIR,
        ),
        ("prompt_ide_deadcode", [pnpm_bin, "--dir", str(PROMPT_IDE_DIR / "frontend"), "run", "deadcode"], ROOT),
        ("studio_desktop_typecheck", [pnpm_bin, "--dir", str(ROOT / "apps" / "desktop"), "run", "typecheck"], ROOT),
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
