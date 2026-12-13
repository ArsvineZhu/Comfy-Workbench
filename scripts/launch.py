"""Unified cross-platform launcher for bootstrap, local ComfyUI start, and studio."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HELP_FLAGS = {"-h", "--help", "-help"}
CARGO_HINT = "Rust toolchain (cargo) is required. Install from https://rustup.rs."

USAGE: dict[str, str] = {
    "root": "Comfy Workbench v2 Launcher\n\nUsage:\n  python scripts/launch.py <bootstrap|start|studio> [args...]\n",
    "bootstrap": (
        "Comfy Workbench v2 Bootstrap\n\nUsage:\n"
        "  bootstrap.cmd | ./bootstrap.sh [--build] [args...]  Sync uv/pnpm/Cargo, optionally build, forward CLI args\n"
    ),
    "start": (
        "Comfy Workbench Local ComfyUI Starter\n\nUsage:\n"
        "  start.cmd | ./start.sh [args...]  Run workbench compute local-start\n"
    ),
    "studio": (
        "Comfy Workbench v2 Studio Launcher\n\nUsage:\n"
        "  studio.cmd | ./studio.sh [--dev | --web [args...] | <cli-args...>]\n"
    ),
}


@dataclass(frozen=True)
class LaunchRuntime:
    root: Path
    is_windows: bool
    env: Mapping[str, str]
    home: Path
    which: Callable[[str], str | None]
    run: Callable[[Sequence[str], Path, Mapping[str, str] | None], int]
    spawn_detached: Callable[[Sequence[str], Path], None]


def default_runtime() -> LaunchRuntime:
    def _run(args: Sequence[str], cwd: Path, cmd_env: Mapping[str, str] | None) -> int:
        env = dict(cmd_env) if cmd_env is not None else None
        return subprocess.run(list(args), cwd=cwd, env=env, check=False).returncode

    def _spawn(args: Sequence[str], cwd: Path) -> None:
        _ = subprocess.Popen(list(args), cwd=cwd)

    return LaunchRuntime(ROOT, os.name == "nt", os.environ, Path.home(), shutil.which, _run, _spawn)


def _exe(name: str, is_windows: bool) -> str:
    return f"{name}.exe" if is_windows else name


def find_cargo_bin(name: str, *, root: LaunchRuntime | Path) -> Path | None:
    is_windows = root.is_windows if isinstance(root, LaunchRuntime) else os.name == "nt"
    base = root.root if isinstance(root, LaunchRuntime) else root
    for profile in ("release", "debug"):
        candidate = base / "target" / profile / _exe(name, is_windows)
        if candidate.is_file():
            return candidate
    return None


def _require_cmd(rt: LaunchRuntime, name: str, hint: str) -> str:
    found = (rt.which(f"{name}.cmd") if rt.is_windows and name == "pnpm" else None) or rt.which(name)
    if not found:
        raise RuntimeError(hint)
    return found


def _run_cargo_pkg(rt: LaunchRuntime, bin_name: str, pkg: str, args: Sequence[str], hint: str = CARGO_HINT) -> int:
    if binary := find_cargo_bin(bin_name, root=rt):
        return rt.run([str(binary), *args], rt.root, None)
    cargo = _require_cmd(rt, "cargo", hint)
    manifest = str(rt.root / "Cargo.toml")
    return rt.run([cargo, "run", "--manifest-path", manifest, "-p", pkg, "--", *args], rt.root, None)


def _ensure_uv(rt: LaunchRuntime) -> str:
    if found := rt.which("uv"):
        return found
    uv_dir_raw = rt.env.get("UV_INSTALL_DIR") or rt.env.get("XDG_BIN_HOME")
    uv_dir = Path(uv_dir_raw) if uv_dir_raw else rt.home / ".local" / "bin"
    candidate = uv_dir / _exe("uv", rt.is_windows)
    if candidate.is_file():
        return str(candidate)
    with tempfile.TemporaryDirectory(prefix="cw-uv-") as tmp:
        if rt.is_windows:
            installer = Path(tmp) / "install-uv.ps1"
            _ = urllib.request.urlretrieve("https://astral.sh/uv/install.ps1", installer)
            ps = ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(installer)]
            code = rt.run(ps, rt.root, None)
        else:
            curl = _require_cmd(rt, "curl", "Install uv (https://docs.astral.sh/uv/) before running bootstrap.")
            installer = Path(tmp) / "install-uv.sh"
            if rt.run([curl, "-fsSL", "https://astral.sh/uv/install.sh", "-o", str(installer)], rt.root, None) != 0:
                raise RuntimeError("Failed to download uv installer.")
            code = rt.run(["sh", str(installer)], rt.root, None)
        if code != 0 or not candidate.is_file():
            raise RuntimeError("uv installation failed.")
    return str(candidate)


def parse_bootstrap_args(args: Sequence[str]) -> tuple[bool, bool, list[str]]:
    should_help = should_build = seen_subcommand = False
    forward: list[str] = []
    for arg in args:
        lower = arg.lower()
        if not seen_subcommand and lower in HELP_FLAGS:
            should_help = True
            continue
        if not seen_subcommand and lower in {"--build", "-build"}:
            should_build = True
            continue
        if not arg.startswith("-"):
            seen_subcommand = True
        forward.append(arg)
    return should_help, should_build, forward


def _run_bootstrap(rt: LaunchRuntime, args: Sequence[str]) -> int:
    should_help, should_build, forward = parse_bootstrap_args(args)
    if should_help:
        print(USAGE["bootstrap"], end="")
        return 0
    uv_bin = _ensure_uv(rt)
    pnpm = _require_cmd(rt, "pnpm", "pnpm is required. Install pnpm (https://pnpm.io/installation) and re-run.")
    cargo = _require_cmd(rt, "cargo", CARGO_HINT)
    steps: list[tuple[str, list[str]]] = [
        (
            "[1/3] Syncing Python worker environment...",
            [uv_bin, "sync", "--locked", "--project", str(rt.root / "python"), "--extra", "colab"],
        ),
        (
            "[2/3] Installing desktop workspace dependencies...",
            [pnpm, "--dir", str(rt.root), "install", "--frozen-lockfile"],
        ),
        ("[3/3] Checking Rust toolchain...", [cargo, "--version"]),
    ]
    if should_build:
        build_args = [
            cargo,
            "build",
            "--locked",
            "--manifest-path",
            str(rt.root / "Cargo.toml"),
            "-p",
            "comfy-workbench-server",
            "-p",
            "workbench-cli",
        ]
        steps.append(("Building comfy-workbench-server and workbench CLI...", build_args))
    for msg, cmd in steps:
        print(msg)
        if (code := rt.run(cmd, rt.root, None)) != 0:
            return code
    if forward:
        return _run_cargo_pkg(rt, "workbench", "workbench-cli", forward)
    if find_cargo_bin("workbench", root=rt):
        return _run_cargo_pkg(rt, "workbench", "workbench-cli", ["--help"])
    hint_cmd = "studio.cmd --dev" if rt.is_windows else "./studio.sh --dev"
    print(f"Bootstrap complete. Run '{hint_cmd}' to launch or pass '--build' to compile Rust binaries.")
    return 0


def _run_start(rt: LaunchRuntime, args: Sequence[str]) -> int:
    if args and args[0].lower() in HELP_FLAGS:
        print(USAGE["start"], end="")
        return 0
    hint = "Neither workbench binary nor cargo found. Run bootstrap --build or install Rust from https://rustup.rs."
    code = _run_cargo_pkg(rt, "workbench", "workbench-cli", ["compute", "local-start", *args], hint)
    if code != 0:
        studio_hint = "studio.cmd --web" if rt.is_windows else "./studio.sh --web"
        print(f"Hint: Ensure Comfy Workbench server is running (e.g. '{studio_hint}').", file=sys.stderr)
    return code


def _run_desktop_dev(rt: LaunchRuntime) -> int:
    dev_env = dict(rt.env)
    if rt.is_windows and "CARGO_HTTP_MULTIPLEXING" not in dev_env:
        dev_env["CARGO_HTTP_MULTIPLEXING"] = "false"
    cargo = _require_cmd(rt, "cargo", CARGO_HINT)
    pnpm = _require_cmd(rt, "pnpm", "pnpm is required to launch the desktop shell in dev mode.")
    manifest = str(rt.root / "Cargo.toml")
    if (
        code := rt.run([cargo, "build", "--manifest-path", manifest, "-p", "comfy-workbench-server"], rt.root, dev_env)
    ) != 0:
        return code
    return rt.run([pnpm, "--dir", str(rt.root / "apps" / "desktop"), "tauri", "dev"], rt.root, dev_env)


def _run_studio(rt: LaunchRuntime, args: Sequence[str]) -> int:
    first = args[0].lower() if args else ""
    if first in HELP_FLAGS:
        print(USAGE["studio"], end="")
        return 0
    if first in {"--dev", "-dev"}:
        return _run_desktop_dev(rt)
    if first in {"--web", "-web"}:
        spa = str(rt.root / "apps" / "desktop" / "dist")
        return _run_cargo_pkg(
            rt, "comfy-workbench-server", "comfy-workbench-server", ["--web", "--spa-dir", spa, *args[1:]]
        )
    if not args:
        release_app = (
            rt.root / "apps" / "desktop" / "src-tauri" / "target" / "release" / _exe("comfy-workbench", rt.is_windows)
        )
        if release_app.is_file():
            if rt.is_windows:
                rt.spawn_detached([str(release_app)], rt.root)
                return 0
            return rt.run([str(release_app)], rt.root, None)
        return _run_desktop_dev(rt)
    return _run_cargo_pkg(rt, "workbench", "workbench-cli", args)


def main(argv: Sequence[str], runtime: LaunchRuntime | None = None) -> int:
    if not argv or argv[0].lower() in HELP_FLAGS:
        print(USAGE["root"], end="")
        return 0
    mode, rest = argv[0], argv[1:]
    handlers = {"bootstrap": _run_bootstrap, "start": _run_start, "studio": _run_studio}
    if (handler := handlers.get(mode)) is None:
        print(f"Unknown launcher mode: {mode}", file=sys.stderr)
        return 2
    try:
        return handler(runtime or default_runtime(), rest)
    except RuntimeError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
