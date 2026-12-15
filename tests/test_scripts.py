from __future__ import annotations

import contextlib
import http.server
import io
import json
import sys
import tempfile
import threading
import unittest
from collections.abc import Mapping, Sequence
from pathlib import Path

from scripts import gen_architecture_map, launch, smoke_desktop_cdp, verify_repo

ROOT = Path(__file__).resolve().parents[1]


class ScriptsBehavioralTests(unittest.TestCase):
    def test_architecture_map_determinism_counts_and_drift_check(self) -> None:
        ops = gen_architecture_map.collect_catalog_operations(ROOT)
        tables = gen_architecture_map.collect_sqlite_tables(ROOT)
        self.assertEqual((len(ops), len(tables)), (144, 28))
        rendered_a = gen_architecture_map.render_architecture_map(ROOT)
        rendered_b = gen_architecture_map.render_architecture_map(ROOT)
        self.assertEqual(rendered_a, rendered_b)
        self.assertIn(f"- **Catalog Operations**: {len(ops)}", rendered_a)
        self.assertIn("- **SQLite Tables**: 28", rendered_a)
        with tempfile.TemporaryDirectory() as tmp:
            out_md = Path(tmp) / "ARCHITECTURE_MAP.md"
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(gen_architecture_map.main(["--root", str(ROOT), "--output", str(out_md)]), 0)
                self.assertEqual(
                    gen_architecture_map.main(["--root", str(ROOT), "--output", str(out_md), "--check"]), 0
                )
            out_md.write_text(rendered_a + "\n<!-- drift -->\n", encoding="utf-8")
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(
                    gen_architecture_map.main(["--root", str(ROOT), "--output", str(out_md), "--check"]), 1
                )

    def test_launch_routing_bootstrap_start_studio_and_rejects_legacy_web_flag(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            (repo / "python").mkdir()
            (repo / "apps" / "desktop").mkdir(parents=True)
            (repo / "cmd" / "desktop").mkdir(parents=True)
            recorded: list[list[str]] = []
            detached: list[list[str]] = []

            def fake_which(cmd: str) -> str | None:
                table = {"uv": "/bin/uv", "pnpm.cmd": "C:/pnpm.cmd", "pnpm": "/bin/pnpm", "go": "/bin/go"}
                return table.get(cmd)

            def fake_run(args: Sequence[str], _cwd: Path, _env: Mapping[str, str] | None) -> int:
                cmd_list = list(args)
                recorded.append(cmd_list)
                if len(cmd_list) >= 4 and cmd_list[:3] == ["/bin/go", "build", "-o"]:
                    Path(cmd_list[3]).write_bytes(b"MZ")
                return 0

            rt = launch.LaunchRuntime(
                root=repo,
                is_windows=True,
                env={},
                home=repo,
                which=fake_which,
                run=fake_run,
                spawn_detached=lambda args, _cwd: detached.append(list(args)),
            )
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(launch.main(["bootstrap", "--build", "status"], runtime=rt), 0)
            self.assertTrue(any("sync" in cmd for cmd in recorded))
            self.assertTrue((repo / "bin" / "workbench.exe").is_file())
            self.assertTrue((repo / "bin" / "comfy-workbench.exe").is_file())
            self.assertEqual(recorded[-1], [str(repo / "bin" / "workbench.exe"), "status"])
            recorded.clear()
            self.assertEqual(launch.main(["start", "--port", "8188"], runtime=rt), 0)
            self.assertEqual(
                recorded[-1], [str(repo / "bin" / "workbench.exe"), "compute", "local", "start", "--port", "8188"]
            )
            self.assertEqual(launch.main(["studio"], runtime=rt), 0)
            self.assertEqual(detached[-1], [str(repo / "bin" / "comfy-workbench.exe")])
            with contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(launch.main(["studio", "--web"], runtime=rt), 1)

    def test_cdp_target_discovery_sends_required_user_agent(self) -> None:
        seen_ua: list[str | None] = []

        class FakeCdpListHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                seen_ua.append(self.headers.get("User-Agent"))
                payload = [{"type": "page", "webSocketDebuggerUrl": "ws://127.0.0.1:9333/devtools/page/main"}]
                body = json.dumps(payload).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:
                _ = (format, args)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeCdpListHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            ws_url = smoke_desktop_cdp.discover_cdp_page_ws_url(
                f"http://127.0.0.1:{server.server_address[1]}", timeout_sec=3.0
            )
            self.assertEqual(ws_url, "ws://127.0.0.1:9333/devtools/page/main")
            self.assertEqual(seen_ua, [smoke_desktop_cdp.DEFAULT_USER_AGENT])
        finally:
            server.shutdown()
            server.server_close()

    def test_verify_repo_forbids_source_length_waivers_and_checks_gofumpt_diffs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            cfg = repo / "length.toml"
            cfg.write_text(
                "\n".join(
                    [
                        "version = 1",
                        "exclude = []",
                        "[limits.default]",
                        "warn = 5",
                        "block = 8",
                        "[limits.extensions.toml]",
                        "warn = 10",
                        "block = 20",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            (repo / "registry.toml").write_text(
                '# repo-kit: allow length reason="declarative registry"\n'
                + "\n".join(f"k{i} = {i}" for i in range(25)),
                encoding="utf-8",
            )
            (repo / "god_file.ts").write_text(
                "// " + 'repo-kit: allow length reason="lazy waiver"\nexport const x = 1;\n',
                encoding="utf-8",
            )
            results = verify_repo.check_length(root=repo, config_path=cfg)
            self.assertEqual(len(results), 1)
            self.assertEqual(results[0].exit_code, 1)
            self.assertIn(
                "Source code file must decompose mixed responsibilities instead of using allow-length waiver",
                results[0].output,
            )
            self.assertNotIn("registry.toml", results[0].output)

            fake_fmt = repo / "fake_golangci.py"
            fake_fmt.write_text(
                "import sys\nif '--dirty' in sys.argv: print('diff -u a.go b.go')\n",
                encoding="utf-8",
            )
            clean_res = verify_repo.run_gofumpt_check(sys.executable, cwd=repo)
            self.assertNotEqual(clean_res.exit_code, 0)


if __name__ == "__main__":
    _ = unittest.main()
