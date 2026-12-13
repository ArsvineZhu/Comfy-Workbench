"""Unit tests for the unified Python launcher (scripts/launch.py)."""

from __future__ import annotations

import io
import tempfile
import unittest
from collections.abc import Mapping, Sequence
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

from scripts.launch import LaunchRuntime, find_cargo_bin, main, parse_bootstrap_args


def _make_runtime(
    root: Path,
    *,
    is_windows: bool = True,
    tools: dict[str, str] | None = None,
    env: dict[str, str] | None = None,
    exit_codes: dict[str, int] | None = None,
) -> tuple[LaunchRuntime, list[tuple[list[str], Path, dict[str, str] | None]], list[tuple[list[str], Path]]]:
    calls: list[tuple[list[str], Path, dict[str, str] | None]] = []
    spawned: list[tuple[list[str], Path]] = []
    tool_map = {"uv": "uv", "pnpm": "pnpm", "cargo": "cargo", **(tools or {})}
    codes = exit_codes or {}

    def run(args: Sequence[str], cwd: Path, cmd_env: Mapping[str, str] | None) -> int:
        argv = list(args)
        calls.append((argv, cwd, dict(cmd_env) if cmd_env is not None else None))
        return codes.get(" ".join(argv), 0)

    def spawn(args: Sequence[str], cwd: Path) -> None:
        spawned.append((list(args), cwd))

    rt = LaunchRuntime(
        root=root,
        is_windows=is_windows,
        env=env or {},
        home=root / "home",
        which=tool_map.get,
        run=run,
        spawn_detached=spawn,
    )
    return rt, calls, spawned


class LaunchTests(unittest.TestCase):
    def test_bootstrap_parses_build_and_forwards_subcommand_flags(self) -> None:
        self.assertEqual(parse_bootstrap_args(["-Help"]), (True, False, []))
        self.assertEqual(parse_bootstrap_args(["--build", "status", "--help"]), (False, True, ["status", "--help"]))
        self.assertEqual(parse_bootstrap_args(["-Build", "doctor"]), (False, True, ["doctor"]))

    def test_bootstrap_runs_sync_build_and_cli_forwarding(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rt, calls, _ = _make_runtime(root, is_windows=False)
            with redirect_stdout(io.StringIO()):
                code = main(["bootstrap", "--build", "status", "--json"], rt)
            self.assertEqual(code, 0)
            self.assertEqual(
                [argv[:3] for argv, _, _ in calls],
                [
                    ["uv", "sync", "--locked"],
                    ["pnpm", "--dir", str(root)],
                    ["cargo", "--version"],
                    ["cargo", "build", "--locked"],
                    ["cargo", "run", "--manifest-path"],
                ],
            )
            self.assertEqual(calls[-1][0][-2:], ["status", "--json"])

    def test_start_prefers_release_then_debug_and_prints_hint_on_failure(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            debug_cli = root / "target" / "debug" / "workbench.exe"
            debug_cli.parent.mkdir(parents=True)
            debug_cli.write_bytes(b"")

            rt, calls, _ = _make_runtime(
                root, is_windows=True, exit_codes={f"{debug_cli} compute local-start --port 8188": 1}
            )
            stderr = io.StringIO()
            with redirect_stderr(stderr):
                code = main(["start", "--port", "8188"], rt)
            self.assertEqual(code, 1)
            self.assertEqual(calls[0][0], [str(debug_cli), "compute", "local-start", "--port", "8188"])
            self.assertIn("studio.cmd", stderr.getvalue())

            release_cli = root / "target" / "release" / "workbench.exe"
            release_cli.parent.mkdir(parents=True)
            release_cli.write_bytes(b"")
            self.assertEqual(find_cargo_bin("workbench", root=rt), release_cli)

    def test_studio_dev_web_app_and_cli_modes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            # Dev mode sets CARGO_HTTP_MULTIPLEXING=false on Windows if unset
            rt_dev, calls_dev, _ = _make_runtime(root, is_windows=True)
            self.assertEqual(main(["studio", "-Dev"], rt_dev), 0)
            self.assertEqual(
                calls_dev[0][0],
                ["cargo", "build", "--manifest-path", str(root / "Cargo.toml"), "-p", "comfy-workbench-server"],
            )
            self.assertEqual(calls_dev[1][0], ["pnpm", "--dir", str(root / "apps" / "desktop"), "tauri", "dev"])
            self.assertEqual(calls_dev[1][2], {"CARGO_HTTP_MULTIPLEXING": "false"})

            # Web mode prefers built server binary and passes --spa-dir + extra args
            srv_bin = root / "target" / "release" / "comfy-workbench-server"
            srv_bin.parent.mkdir(parents=True)
            srv_bin.write_bytes(b"")
            rt_web, calls_web, _ = _make_runtime(root, is_windows=False)
            self.assertEqual(main(["studio", "--web", "--port", "9000"], rt_web), 0)
            self.assertEqual(
                calls_web[0][0],
                [str(srv_bin), "--web", "--spa-dir", str(root / "apps" / "desktop" / "dist"), "--port", "9000"],
            )

            # No-arg studio launches release desktop binary detached on Windows
            desktop_bin = root / "apps" / "desktop" / "src-tauri" / "target" / "release" / "comfy-workbench.exe"
            desktop_bin.parent.mkdir(parents=True)
            desktop_bin.write_bytes(b"")
            rt_app, calls_app, spawned_app = _make_runtime(root, is_windows=True)
            self.assertEqual(main(["studio"], rt_app), 0)
            self.assertEqual(calls_app, [])
            self.assertEqual(spawned_app, [([str(desktop_bin)], root)])

            # Subcommand forwards to workbench CLI
            rt_cli, calls_cli, _ = _make_runtime(root, is_windows=False)
            self.assertEqual(main(["studio", "doctor"], rt_cli), 0)
            self.assertEqual(calls_cli[0][0][-1], "doctor")

    def test_help_and_unknown_mode_dispatch(self) -> None:
        stdout = io.StringIO()
        stderr = io.StringIO()
        with redirect_stdout(stdout):
            self.assertEqual(main(["--help"]), 0)
            self.assertEqual(main(["studio", "-Help"]), 0)
        self.assertIn("Comfy Workbench v2 Launcher", stdout.getvalue())
        self.assertIn("Comfy Workbench v2 Studio Launcher", stdout.getvalue())

        with redirect_stderr(stderr):
            self.assertEqual(main(["bogus"]), 2)
        self.assertIn("Unknown launcher mode: bogus", stderr.getvalue())


if __name__ == "__main__":
    _ = unittest.main()
