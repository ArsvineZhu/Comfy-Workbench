from __future__ import annotations

import os
import shutil
import sys
from collections.abc import Callable
from pathlib import Path


def _pnpm_executable() -> str | None:
    return shutil.which("pnpm.cmd" if os.name == "nt" else "pnpm") or shutil.which("pnpm")


def _binary_name(stem: str) -> str:
    return f"{stem}.exe" if os.name == "nt" else stem


def check_e2e_static[T](
    root: Path,
    run_cmd: Callable[[str, list[str], Path], T],
    make_check: Callable[[str, int, float, str], T],
) -> list[T]:
    e2e_dir = root / "e2e"
    if not e2e_dir.is_dir():
        return [make_check("e2e/dir", 1, 0.0, "e2e/ directory not found.")]
    pnpm = _pnpm_executable()
    if pnpm is None:
        return [make_check("e2e/pnpm", 1, 0.0, "Install pnpm to verify the E2E suite.")]
    return [
        run_cmd("e2e/lint", [pnpm, "run", "lint"], e2e_dir),
        run_cmd("e2e/typecheck", [pnpm, "run", "typecheck"], e2e_dir),
    ]


def check_e2e[T](
    root: Path,
    run_cmd: Callable[[str, list[str], Path], T],
    make_check: Callable[[str, int, float, str], T],
    has_failed: Callable[[T], bool],
) -> list[T]:
    results = [
        run_cmd("e2e/sim-lint", [sys.executable, "-m", "ruff", "check", "e2e/sim"], root),
        run_cmd("e2e/sim-format", [sys.executable, "-m", "ruff", "format", "--check", "e2e/sim"], root),
        *check_e2e_static(root, run_cmd, make_check),
    ]
    if any(has_failed(item) for item in results):
        return results

    pnpm = _pnpm_executable()
    if pnpm is None:
        return [*results, make_check("e2e/pnpm", 1, 0.0, "Install pnpm to run E2E tests.")]

    spa_index = root / "apps" / "desktop" / "dist" / "index.html"
    if not spa_index.is_file():
        spa_build = run_cmd("e2e/spa-build", [pnpm, "run", "build"], root / "apps" / "desktop")
        results.append(spa_build)
        if has_failed(spa_build):
            return results

    debug_dir = root / "target" / "debug"
    server_bin = debug_dir / _binary_name("comfy-workbench-server")
    cli_bin = debug_dir / _binary_name("workbench")
    if not (server_bin.is_file() and cli_bin.is_file()):
        cargo = shutil.which("cargo")
        if cargo is None:
            return [*results, make_check("e2e/cargo", 1, 0.0, "Install Rust (cargo) to build E2E test binaries.")]
        rust_build = run_cmd(
            "e2e/rust-build",
            [cargo, "build", "--bin", "comfy-workbench-server", "--bin", "workbench"],
            root,
        )
        results.append(rust_build)
        if has_failed(rust_build):
            return results

    results.append(run_cmd("e2e/playwright", [pnpm, "test"], root / "e2e"))
    return results
