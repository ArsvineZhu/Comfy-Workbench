"""Unified cross-platform Go + Wails v3 + pnpm + uv launcher for Comfy Workbench."""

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
HELP_FLAGS = frozenset({"-h", "--help", "-help"})
GO_HINT = "Go toolchain (go >= 1.26) is required. Install from https://go.dev/dl/."
DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"
USAGE: dict[str, str] = {
    "root": "Comfy Workbench Launcher\nUsage: python scripts/launch.py <bootstrap|start|studio> [args...]\n",
    "bootstrap": "Comfy Workbench Bootstrap\nUsage: bootstrap.cmd | ./bootstrap.sh [--build] [cli-args...]\n",
    "start": "Comfy Workbench Starter\nUsage: start.cmd | ./start.sh [args...]\n",
    "studio": "Comfy Workbench Studio\nUsage: studio.cmd | ./studio.sh [--dev | --background | <args>]\n",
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

    return LaunchRuntime(
        ROOT,
        os.name == "nt",
        os.environ,
        Path.home(),
        shutil.which,
        _run,
        lambda args, cwd: (subprocess.Popen(list(args), cwd=cwd), None)[1],
    )


def _exe(name: str, is_windows: bool) -> str:
    return f"{name}.exe" if is_windows else name


def find_built_bin(name: str, rt: LaunchRuntime) -> Path | None:
    exe_name = _exe(name, rt.is_windows)
    return next((c for c in (rt.root / exe_name, rt.root / "bin" / exe_name) if c.is_file()), None)


def _require_cmd(rt: LaunchRuntime, name: str, hint: str) -> str:
    found = (rt.which(f"{name}.cmd") if rt.is_windows and name == "pnpm" else None) or rt.which(name)
    if not found:
        raise RuntimeError(hint)
    return found


def _run_workbench_cli(rt: LaunchRuntime, args: Sequence[str]) -> int:
    if binary := find_built_bin("workbench", rt):
        return rt.run([str(binary), *args], rt.root, None)
    return rt.run([_require_cmd(rt, "go", GO_HINT), "run", "./cmd/workbench", *args], rt.root, None)


def _ensure_uv(rt: LaunchRuntime) -> str:
    if found := rt.which("uv"):
        return found
    uv_dir_raw = rt.env.get("UV_INSTALL_DIR") or rt.env.get("XDG_BIN_HOME")
    candidate = (Path(uv_dir_raw) if uv_dir_raw else rt.home / ".local" / "bin") / _exe("uv", rt.is_windows)
    if candidate.is_file():
        return str(candidate)
    url = "https://astral.sh/uv/install.ps1" if rt.is_windows else "https://astral.sh/uv/install.sh"
    with tempfile.TemporaryDirectory(prefix="cw-uv-") as tmp:
        installer = Path(tmp) / ("install-uv.ps1" if rt.is_windows else "install-uv.sh")
        req = urllib.request.Request(url, headers={"User-Agent": DEFAULT_USER_AGENT})
        with urllib.request.urlopen(req, timeout=30.0) as resp:
            installer.write_bytes(resp.read())
        shell_cmd = (
            ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(installer)]
            if rt.is_windows
            else ["sh", str(installer)]
        )
        if rt.run(shell_cmd, rt.root, None) != 0 or not candidate.is_file():
            raise RuntimeError("uv installation failed.")
    return str(candidate)


def parse_bootstrap_args(args: Sequence[str]) -> tuple[bool, bool, list[str]]:
    should_help = should_build = seen_sub = False
    forward: list[str] = []
    for arg in args:
        low = arg.lower()
        if not seen_sub and low in HELP_FLAGS:
            should_help = True
        elif not seen_sub and low in {"--build", "-build"}:
            should_build = True
        else:
            seen_sub = seen_sub or not arg.startswith("-")
            forward.append(arg)
    return should_help, should_build, forward


def _run_bootstrap(rt: LaunchRuntime, args: Sequence[str]) -> int:
    should_help, should_build, forward = parse_bootstrap_args(args)
    if should_help:
        print(USAGE["bootstrap"], end="")
        return 0
    uv_bin = _ensure_uv(rt)
    pnpm = _require_cmd(rt, "pnpm", "pnpm is required. Install pnpm (https://pnpm.io/installation).")
    go_bin = _require_cmd(rt, "go", GO_HINT)
    cmds: list[list[str]] = [
        [uv_bin, "sync", "--locked", "--project", str(rt.root / "python"), "--extra", "colab"],
        [pnpm, "--dir", str(rt.root), "install", "--frozen-lockfile"],
        [go_bin, "env", "GOVERSION"],
    ]
    if should_build:
        bin_dir = rt.root / "bin"
        bin_dir.mkdir(exist_ok=True)
        cmds.append([go_bin, "build", "-o", str(bin_dir / _exe("workbench", rt.is_windows)), "./cmd/workbench"])
        if (rt.root / "cmd" / "desktop").is_dir():
            cmds.append([go_bin, "build", "-o", str(bin_dir / _exe("comfy-workbench", rt.is_windows)), "./cmd/desktop"])
    for cmd in cmds:
        if (code := rt.run(cmd, rt.root, None)) != 0:
            return code
    return _run_workbench_cli(rt, forward) if forward else 0


def _run_desktop_dev(rt: LaunchRuntime) -> int:
    pnpm = _require_cmd(rt, "pnpm", "pnpm is required to launch the desktop frontend in dev mode.")
    desktop_dir = str(rt.root / "apps" / "desktop")
    if (rt.root / "cmd" / "desktop").is_dir() and rt.which("go"):
        if (code := rt.run([pnpm, "--dir", desktop_dir, "run", "build"], rt.root, None)) != 0:
            return code
        return rt.run([_require_cmd(rt, "go", GO_HINT), "run", "./cmd/desktop"], rt.root, None)
    return rt.run([pnpm, "--dir", desktop_dir, "run", "dev"], rt.root, None)


def _launch_desktop_bin(desktop_bin: Path, rt: LaunchRuntime, extra: Sequence[str] = ()) -> int:
    cmd = [str(desktop_bin), *extra]
    if rt.is_windows:
        rt.spawn_detached(cmd, rt.root)
        return 0
    return rt.run(cmd, rt.root, None)


def _run_studio(rt: LaunchRuntime, args: Sequence[str]) -> int:
    first = args[0].lower() if args else ""
    if first in HELP_FLAGS:
        print(USAGE["studio"], end="")
        return 0
    if first.startswith("-"):
        if first in {"--dev", "-dev"}:
            return _run_desktop_dev(rt)
        if first == "--background":
            if desktop_bin := find_built_bin("comfy-workbench", rt):
                return _launch_desktop_bin(desktop_bin, rt, ("--background",))
            return _run_workbench_cli(rt, ["host"])
        raise RuntimeError(f"Unsupported studio flag: {args[0]}")
    if not args:
        if desktop_bin := find_built_bin("comfy-workbench", rt):
            return _launch_desktop_bin(desktop_bin, rt)
        return _run_desktop_dev(rt)
    return _run_workbench_cli(rt, args)


def main(argv: Sequence[str], runtime: LaunchRuntime | None = None) -> int:
    if not argv or argv[0].lower() in HELP_FLAGS:
        print(USAGE["root"], end="")
        return 0
    mode, rest = argv[0], argv[1:]
    rt = runtime or default_runtime()
    try:
        if mode == "bootstrap":
            return _run_bootstrap(rt, rest)
        if mode == "start":
            if rest and rest[0].lower() in HELP_FLAGS:
                print(USAGE["start"], end="")
                return 0
            return _run_workbench_cli(rt, ["compute", "local", "start", *rest])
        if mode == "studio":
            return _run_studio(rt, rest)
    except RuntimeError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    print(f"Unknown launcher mode: {mode}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
