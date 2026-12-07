"""Unit tests for Colab runner, SDK adapter, session cleanup, and OpenSSH tunnels."""

from __future__ import annotations

import os
import pathlib
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
import urllib.error
from collections.abc import Callable
from email.message import Message
from typing import cast
from unittest import mock

from comfy_kit import host_tools
from comfy_kit.cloud import colab_kernel, colab_runner, colab_sdk_adapter, ssh_tunnel
from helpers import load_default_cfg


class TestColabRunnerAndSsh(unittest.TestCase):
    def test_colab_capture_streams_and_cleans_up_a_hung_process_tree(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            marker = pathlib.Path(tmp) / "child-finished"
            child = f"import pathlib,time; time.sleep(1.5); pathlib.Path({str(marker)!r}).write_text('late')"
            parent = (
                "import subprocess,sys,time; "
                f"subprocess.Popen([sys.executable, '-c', {child!r}]); "
                "print('waiting for Colab', flush=True); time.sleep(10)"
            )
            output: list[str] = []
            result = host_tools.run_captured_process(
                [sys.executable, "-u", "-c", parent], env=os.environ.copy(), timeout=0.6, on_output=output.append
            )
            self.assertEqual(result.returncode, 124)
            self.assertIn("waiting for Colab", output)
            time.sleep(1.6)
            self.assertFalse(marker.exists(), "timed-out child process survived its parent")

    def test_colab_capture_can_cancel_a_silent_query(self) -> None:
        cancel = threading.Event()
        started = threading.Event()
        exit_codes: list[int] = []

        def run() -> None:
            result = host_tools.run_captured_process(
                [sys.executable, "-u", "-c", "import time; print('checking', flush=True); time.sleep(10)"],
                env=os.environ.copy(),
                timeout=20,
                cancel_event=cancel,
                on_output=lambda _line: started.set(),
            )
            exit_codes.append(result.returncode)

        worker = threading.Thread(target=run)
        worker.start()
        self.assertTrue(started.wait(5))
        cancel.set()
        worker.join(5)
        self.assertFalse(worker.is_alive())
        self.assertEqual(exit_codes, [130])

    def test_parse_sessions_and_usage(self) -> None:
        sample = (
            "[comfy-l4] gpu-l4-s-ass1a1-p7blq7zji9m9 | Hardware: L4 | Shape: Standard | Variant: GPU\n"
            "[fetch] m-s-usc1c11-3lbeppy4616n9 | Hardware: CPU | Shape: Standard | Variant: DEFAULT\n"
            "[?] gpu-l4-s-ass1a1-clcb1egsuh9m | Hardware: L4 | Shape: Standard | Variant: GPU\n"
        )
        sessions = colab_runner.parse_sessions(sample)
        self.assertEqual(len(sessions), 3)
        self.assertTrue(sessions[0].is_tracked)
        self.assertEqual(sessions[0].hardware, "L4")
        self.assertEqual(sessions[1].variant, "DEFAULT")
        self.assertEqual(sessions[2].name, "?")
        self.assertFalse(sessions[2].is_tracked)

        usage = colab_runner.parse_usage(
            "Current balance: 995.69 compute units\nUsage rate: 2.33/hr\nActive assignments: 1\n"
        )
        self.assertAlmostEqual(usage.balance, 995.69)
        self.assertAlmostEqual(usage.rate_hourly, 2.33)
        self.assertEqual(usage.active_assignments, 1)

    def test_create_session_http_error_classification(self) -> None:
        cases = [
            ("503 Server Error: Service Unavailable", colab_runner.GpuUnavailableError),
            ("HTTP status 503 during assignment", colab_runner.GpuUnavailableError),
            ("TooManyAssignments: limit reached", colab_runner.TooManySessionsError),
            ("HTTP 412 Precondition Failed", colab_runner.TooManySessionsError),
            # Bare substrings inside endpoint ids must not trigger 503/412 classification.
            ("failed for gpu-l4-s-503abc and id=41299", colab_sdk_adapter.ColabCliError),
        ]
        for msg, exc_type in cases:
            with (
                mock.patch("comfy_kit.cloud.colab_runner.find_colab_exe", return_value="colab.exe"),
                mock.patch(
                    "comfy_kit.cloud.colab_runner.run_captured_process",
                    return_value=subprocess.CompletedProcess(["colab.exe"], 1, "", msg),
                ),
            ):
                with self.assertRaises(exc_type) as ctx:
                    colab_runner.create_session("comfy-l4", gpu="L4")
                self.assertIs(type(ctx.exception), exc_type)

    def test_session_query_timeout_does_not_report_gpu_unavailability(self) -> None:
        with (
            mock.patch("comfy_kit.cloud.colab_runner.find_colab_exe", return_value="colab.exe"),
            mock.patch(
                "comfy_kit.cloud.colab_runner.run_captured_process",
                return_value=subprocess.CompletedProcess(["colab.exe"], 124, "", "ReadTimeout"),
            ) as run,
            self.assertRaises(colab_sdk_adapter.ColabCliError) as ctx,
        ):
            colab_runner.list_sessions()
        self.assertNotIsInstance(ctx.exception, colab_runner.GpuUnavailableError)
        self.assertIn("超时", str(ctx.exception))
        self.assertEqual(run.call_count, 1)

    def test_mount_drive_and_exec_retries(self) -> None:
        with (
            mock.patch("comfy_kit.cloud.colab_runner.find_colab_exe", return_value="colab.exe"),
            mock.patch(
                "comfy_kit.cloud.colab_runner.subprocess.run",
                return_value=subprocess.CompletedProcess(["colab.exe"], 0),
            ) as mock_run,
            mock.patch("comfy_kit.cloud.colab_runner.check_drive_mounted", side_effect=[False, True]) as mock_check,
            mock.patch("comfy_kit.cloud.colab_runner.time.sleep"),
        ):
            colab_runner.mount_drive("comfy-l4", "/content/drive/MyDrive/ComfyUI_Cloud")
            self.assertEqual(mock_run.call_count, 2)
            self.assertEqual(mock_check.call_count, 2)

        with (
            mock.patch("comfy_kit.cloud.colab_runner.find_colab_exe", return_value="colab.exe"),
            mock.patch(
                "comfy_kit.cloud.colab_runner.run_captured_process",
                side_effect=[
                    subprocess.CompletedProcess([], 1, "RuntimeError: Connection was lost.\n", ""),
                    subprocess.CompletedProcess([], 0, "COMFYUI_READY\n", ""),
                ],
            ) as mock_stream,
            mock.patch("comfy_kit.cloud.colab_runner.get_session_status", return_value="Status: IDLE"),
            mock.patch("comfy_kit.cloud.colab_runner.restart_kernel") as mock_rk,
            mock.patch("comfy_kit.cloud.colab_runner.time.sleep"),
        ):
            rc, out = colab_runner.exec_script("comfy-l4", "print('ok')", max_retries=1, stream=True)
            self.assertEqual((rc, mock_stream.call_count, mock_rk.call_count), (0, 2, 1))
            self.assertIn("COMFYUI_READY", out)

        with (
            mock.patch("comfy_kit.cloud.colab_runner.find_colab_exe", return_value="colab.exe"),
            mock.patch(
                "comfy_kit.cloud.colab_runner.run_captured_process",
                side_effect=[
                    subprocess.CompletedProcess([], 1, "", "ReadTimeout: Read timed out."),
                    subprocess.CompletedProcess([], 0, "ConnectionError handled cleanly\n", ""),
                ],
            ) as mock_sub,
            mock.patch("comfy_kit.cloud.colab_runner.time.sleep"),
        ):
            rc, out = colab_runner.exec_script("comfy-l4", "print('ok')", max_retries=2, stream=False)
            self.assertEqual((rc, mock_sub.call_count), (0, 2))
            self.assertIn("ConnectionError handled cleanly", out)

    def test_exec_stops_when_a_local_process_hangs_or_reports_a_lost_connection(self) -> None:
        for message, timeout, expected in (("working", 0.5, 124), ("RuntimeError: Connection was lost.", 10, 1)):
            with self.subTest(message=message):
                script = f"import time; print({message!r}, flush=True); time.sleep(10)"

                def fake_colab(
                    _cmd: list[str], script: str = script, **options: object
                ) -> subprocess.CompletedProcess[str]:
                    return host_tools.run_captured_process(
                        [sys.executable, "-u", "-c", script],
                        env=os.environ.copy(),
                        timeout=cast(float | None, options["timeout"]),
                        cancel_event=cast(threading.Event, options["cancel_event"]),
                        on_output=cast(Callable[[str], None], options["on_output"]),
                    )

                with (
                    mock.patch("comfy_kit.cloud.colab_runner.find_colab_exe", return_value="colab.exe"),
                    mock.patch("comfy_kit.cloud.colab_runner.run_captured_process", side_effect=fake_colab),
                ):
                    start = time.monotonic()
                    rc, out = colab_runner.exec_script(
                        "comfy-l4",
                        "print('ok')",
                        timeout=timeout,
                        max_retries=2 if expected == 124 else 0,
                        stream=False,
                    )
                    self.assertEqual(rc, expected)
                    self.assertIn(message, out)
                    self.assertLess(time.monotonic() - start, 5)

    def test_transient_capture_and_upload_retries(self) -> None:
        self.assertTrue(colab_runner.is_transient_transport_error("SSLEOFError(8, UNEXPECTED_EOF_WHILE_READING)"))
        self.assertFalse(colab_runner.is_transient_transport_error("FileNotFoundError: missing"))

        sample_sess = "[comfy-l4] ep | Hardware: L4 | Shape: S | Variant: GPU\n"
        with (
            mock.patch("comfy_kit.cloud.colab_runner.find_colab_exe", return_value="colab.exe"),
            mock.patch(
                "comfy_kit.cloud.colab_runner.run_captured_process",
                side_effect=[
                    subprocess.CompletedProcess(["colab.exe"], 1, "", "SSLError: UNEXPECTED_EOF_WHILE_READING"),
                    subprocess.CompletedProcess(["colab.exe"], 0, sample_sess, ""),
                ],
            ) as mock_run,
            mock.patch("comfy_kit.cloud.colab_runner.time.sleep"),
        ):
            self.assertEqual(len(colab_runner.list_sessions()), 1)
            self.assertEqual(mock_run.call_count, 2)

        with (
            mock.patch("comfy_kit.cloud.colab_runner.find_colab_exe", return_value="colab.exe"),
            mock.patch(
                "comfy_kit.cloud.colab_runner.run_captured_process",
                return_value=subprocess.CompletedProcess(["colab.exe"], 1, "", "InvalidSessionError"),
            ) as mock_fail,
            mock.patch("comfy_kit.cloud.colab_runner.time.sleep"),
        ):
            with self.assertRaises(colab_sdk_adapter.ColabCliError):
                colab_runner.list_sessions()
            self.assertEqual(mock_fail.call_count, 1)

        with tempfile.TemporaryDirectory() as tmp:
            sample_file = pathlib.Path(tmp) / "payload.bin"
            sample_file.write_bytes(b"abc")
            with (
                mock.patch("comfy_kit.cloud.colab_runner.find_colab_exe", return_value="colab.exe"),
                mock.patch(
                    "comfy_kit.cloud.colab_runner.run_captured_process",
                    side_effect=[
                        subprocess.CompletedProcess(["colab.exe"], 1, "", "SSLEOFError"),
                        subprocess.CompletedProcess(["colab.exe"], 0, "[colab] Uploaded", ""),
                    ],
                ) as mock_upload,
                mock.patch("comfy_kit.cloud.colab_runner.time.sleep"),
            ):
                colab_runner.upload_file("comfy-l4", sample_file, "content/_comfy_sync.tar.gz")
                self.assertEqual(mock_upload.call_count, 2)
                self.assertEqual(
                    mock_upload.call_args.args[0],
                    ["colab.exe", "upload", "-s", "comfy-l4", str(sample_file), "content/_comfy_sync.tar.gz"],
                )

    def test_stop_session_info_paths(self) -> None:
        untracked = colab_runner.SessionInfo("?", "ep-1", "L4", "Standard", "GPU")
        with (
            mock.patch("comfy_kit.cloud.colab_runner.stop_session") as mock_cli_stop,
            mock.patch("comfy_kit.cloud.colab_sdk_adapter.unassign_endpoint") as mock_unassign,
            mock.patch("comfy_kit.cloud.colab_runner.wait_until_gone", return_value=True),
        ):
            colab_runner.stop_session_info(untracked)
        mock_cli_stop.assert_not_called()
        mock_unassign.assert_called_once_with("ep-1")

        tracked = colab_runner.SessionInfo("comfy-l4", "ep-2", "L4", "Standard", "GPU")
        with (
            mock.patch("comfy_kit.cloud.colab_runner.stop_session") as mock_cli_stop,
            mock.patch("comfy_kit.cloud.colab_sdk_adapter.unassign_endpoint") as mock_unassign,
            mock.patch("comfy_kit.cloud.colab_runner.wait_until_gone", side_effect=[False, True]) as mock_wait,
        ):
            colab_runner.stop_session_info(tracked)
        mock_cli_stop.assert_called_once_with("comfy-l4")
        mock_unassign.assert_called_once_with("ep-2")
        self.assertEqual(mock_wait.call_count, 2)

        with (
            mock.patch(
                "comfy_kit.cloud.colab_runner.stop_session", side_effect=colab_sdk_adapter.ColabCliError("boom")
            ),
            mock.patch("comfy_kit.cloud.colab_sdk_adapter.unassign_endpoint") as mock_unassign,
            mock.patch("comfy_kit.cloud.colab_runner.wait_until_gone", side_effect=[False, True]),
        ):
            colab_runner.stop_session_info(tracked)
        mock_unassign.assert_called_once_with("ep-2")

        with (
            mock.patch("comfy_kit.cloud.colab_sdk_adapter.unassign_endpoint"),
            mock.patch("comfy_kit.cloud.colab_runner.wait_until_gone", return_value=False),
            self.assertRaises(colab_sdk_adapter.ColabCliError),
        ):
            colab_runner.stop_session_info(untracked)

    def test_unassign_endpoint_retries_with_body_on_411(self) -> None:
        calls: list[tuple[str, str, object, dict[str, object]]] = []

        class _FakeResp:
            token = "tok123"

        class _FakeClient:
            colab_domain = "https://colab.research.google.com"

            def __init__(self, env: object, creds: object) -> None:
                _ = (env, creds)

            def unassign(self, endpoint: str) -> None:
                _ = endpoint
                raise RuntimeError("Failed to issue request POST ...: Length Required")

            def _issue_request(
                self, url: str, method: str = "GET", headers: object = None, schema: object = None, **kwargs: object
            ) -> object:
                _ = schema
                calls.append((url, method, headers, kwargs))
                return _FakeResp() if method == "GET" else None

        auth_mod = types.ModuleType("colab_cli.auth")
        vars(auth_mod)["get_credentials"] = mock.Mock(return_value=object())
        client_mod = types.ModuleType("colab_cli.client")
        vars(client_mod).update(
            Client=_FakeClient,
            Prod=object,
            TUN_ENDPOINT="/tun/m",
            COLAB_XSRF_TOKEN_HEADER={"key": "X-Goog-Colab-Token", "value": ""},
            GetUnassignRequest=object,
        )
        pkg_mod = types.ModuleType("colab_cli")
        vars(pkg_mod)["__path__"] = []

        with mock.patch.dict(
            sys.modules,
            {"colab_cli": pkg_mod, "colab_cli.auth": auth_mod, "colab_cli.client": client_mod},
        ):
            colab_sdk_adapter.unassign_endpoint("gpu-l4-s-x")

        url = "https://colab.research.google.com/tun/m/unassign/gpu-l4-s-x"
        self.assertEqual(
            calls, [(url, "GET", None, {}), (url, "POST", {"X-Goog-Colab-Token": "tok123"}, {"data": b"{}"})]
        )

    def test_clear_oauth_state_calls_clear_oauth_token_and_removes_sessions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = pathlib.Path(tmp)
            sessions_file = home / ".config" / "colab-cli" / "sessions.json"
            sessions_file.parent.mkdir(parents=True)
            sessions_file.write_text("{}", encoding="utf-8")

            auth_mod = types.ModuleType("colab_cli.auth")
            clear_token = mock.Mock(side_effect=[True, RuntimeError("keyring backend unavailable")])
            vars(auth_mod)["clear_oauth_token"] = clear_token
            pkg_mod = types.ModuleType("colab_cli")
            vars(pkg_mod)["__path__"] = []

            with (
                mock.patch.dict(sys.modules, {"colab_cli": pkg_mod, "colab_cli.auth": auth_mod}),
                mock.patch.object(colab_sdk_adapter.pathlib.Path, "home", return_value=home),
            ):
                colab_sdk_adapter.clear_oauth_state()
                self.assertFalse(sessions_file.exists())
                sessions_file.write_text("{}", encoding="utf-8")
                colab_sdk_adapter.clear_oauth_state()
                self.assertFalse(sessions_file.exists())
            self.assertEqual(clear_token.call_count, 2)

    def test_find_tool_prefers_active_python_env_over_global_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            env_dir = root / "venv_scripts"
            global_dir = root / "global_bin"
            env_dir.mkdir()
            global_dir.mkdir()
            exe_name = "colab.exe" if os.name == "nt" else "colab"
            env_colab = env_dir / exe_name
            global_colab = global_dir / exe_name
            env_colab.write_text("", encoding="utf-8")
            global_colab.write_text("", encoding="utf-8")
            if os.name != "nt":
                env_colab.chmod(0o755)
                global_colab.chmod(0o755)

            with (
                mock.patch.object(host_tools.sys, "executable", str(env_dir / "python")),
                mock.patch.object(host_tools.sysconfig, "get_path", return_value=str(env_dir)),
                mock.patch.dict(os.environ, {"PATH": str(global_dir)}, clear=False),
            ):
                found = host_tools.find_tool("colab")
                self.assertIsNotNone(found)
                self.assertEqual(pathlib.Path(str(found)).resolve(), env_colab.resolve())
                self.assertEqual(pathlib.Path(colab_runner.find_colab_exe()).resolve(), env_colab.resolve())

    def test_ssh_cmd_stop_and_tunnel_lifecycle(self) -> None:
        cfg = load_default_cfg()
        cmd = ssh_tunnel.build_ssh_cmd(
            "tools/colab",
            "comfy-l4",
            pathlib.Path("keys/colab_ed25519"),
            8188,
            8188,
            connect_timeout=cfg.colab.ssh_connect_timeout,
        )
        joined = " ".join(cmd)
        self.assertIn("IdentitiesOnly=yes", joined)
        self.assertIn("BatchMode=yes", joined)
        self.assertIn("ExitOnForwardFailure=yes", joined)
        self.assertIn("8188:127.0.0.1:8188", joined)
        self.assertIn("tools/colab ssh --proxy-mode -s comfy-l4 --identity keys/colab_ed25519", joined)
        self.assertIn("root@colab-runtime", joined)

        proxy_with_percent = ssh_tunnel.build_proxy_command(
            "sess%1",
            pathlib.Path("C:/my keys/id"),
            colab_exe="C:/Program Files/Colab/colab.exe",
        )
        self.assertIn("sess%%1", proxy_with_percent)
        self.assertEqual(ssh_tunnel.extract_proxy_session(proxy_with_percent), "sess%1")
        self.assertEqual(
            ssh_tunnel.extract_proxy_session(
                '"C:/Program Files/Py/python.exe" -m colab_cli.cli ssh --proxy-mode -s py-sess --identity "C:/k/id"'
            ),
            "py-sess",
        )
        self.assertIsNone(ssh_tunnel.extract_proxy_session("colab --proxy-mode ssh -s wrong-order"))

        with (
            mock.patch.object(colab_runner, "find_colab_exe", return_value="tools/colab"),
            mock.patch.object(colab_runner.subprocess, "run") as run_ssh,
        ):
            _ = colab_runner.ssh_run("comfy-l4", pathlib.Path("keys/colab_ed25519"), "echo hi", stdin_bytes=b"in")
        self.assertEqual(
            run_ssh.call_args.args[0],
            ["tools/colab", "ssh", "-s", "comfy-l4", "-i", str(pathlib.Path("keys/colab_ed25519")), "--", "echo hi"],
        )
        self.assertEqual(run_ssh.call_args.kwargs["input"], b"in")

        def ssh_proc(port: int, session: str, proxy_cmd: str | None = None) -> mock.Mock:
            proc = mock.Mock()
            proc.name.return_value = "ssh"
            cmd_text = proxy_cmd or f"colab ssh --proxy-mode -s {session} --identity key"
            proc.cmdline.return_value = [
                "ssh",
                "-L",
                f"{port}:127.0.0.1:8188",
                "-o",
                f"ProxyCommand={cmd_text}",
                "root@colab-runtime",
            ]
            return proc

        spaced = '"C:/Program Files/Colab/colab.exe" ssh --proxy-mode -s first --identity "C:/my keys/id"'
        active = ssh_proc(9191, "first", spaced)
        with (
            mock.patch.object(
                ssh_tunnel.psutil,
                "process_iter",
                return_value=[active, ssh_proc(9191, "second"), ssh_proc(19191, "first")],
            ),
            mock.patch.object(ssh_tunnel, "stop_process_tree") as stop,
        ):
            self.assertEqual(ssh_tunnel.discover_active_tunnels(), {"first": 19191, "second": 9191})
            self.assertEqual(ssh_tunnel.stop_local_tunnels(9191, "first"), 1)
            stop.assert_called_once_with(active)

        key = pathlib.Path("test-key")
        with (
            mock.patch.object(ssh_tunnel, "find_colab_exe", return_value="colab"),
            mock.patch.object(ssh_tunnel, "ensure_ssh_key"),
            mock.patch.object(ssh_tunnel, "check_ssh_key_unencrypted", return_value=True),
            mock.patch.object(ssh_tunnel, "is_port_open", side_effect=[False, False, True, False, True, False]),
            mock.patch.object(ssh_tunnel.time, "monotonic", side_effect=[0.0, 0.0, 35.0, 0.0]),
            mock.patch.object(ssh_tunnel.time, "sleep"),
            mock.patch.object(ssh_tunnel.subprocess, "Popen") as spawn,
        ):
            spawn.return_value.poll.side_effect = [None, None, 0, 0]
            ready = mock.Mock()
            self.assertEqual(
                ssh_tunnel.run_tunnel("test", key, 8194, 8197, connect_timeout=90, startup_timeout=120, on_ready=ready),
                0,
            )
            ready.assert_called_once_with(8194)

        with (
            mock.patch.object(ssh_tunnel, "find_colab_exe", return_value="colab"),
            mock.patch.object(ssh_tunnel, "ensure_ssh_key"),
            mock.patch.object(ssh_tunnel, "check_ssh_key_unencrypted", return_value=True),
            mock.patch.object(ssh_tunnel, "is_port_open", side_effect=[False, True]),
            mock.patch.object(ssh_tunnel.time, "sleep", side_effect=KeyboardInterrupt),
            mock.patch.object(ssh_tunnel.subprocess, "Popen") as spawn,
            mock.patch.object(ssh_tunnel, "stop_child") as stop,
        ):
            spawn.return_value.poll.return_value = None
            rc = ssh_tunnel.run_tunnel("test", key, 8194, 8197, connect_timeout=90, startup_timeout=120, reconnect=True)
            self.assertEqual(rc, 0)
            stop.assert_called_once_with(spawn.return_value)

        with (
            mock.patch.object(ssh_tunnel, "find_colab_exe", return_value="colab"),
            mock.patch.object(ssh_tunnel, "ensure_ssh_key"),
            mock.patch.object(ssh_tunnel, "check_ssh_key_unencrypted", return_value=True),
            mock.patch.object(ssh_tunnel, "is_port_open", return_value=False),
            mock.patch.object(
                ssh_tunnel, "list_sessions", return_value=[colab_runner.SessionInfo("test", "ep", "L4", "S", "GPU")]
            ),
            mock.patch.object(ssh_tunnel.time, "sleep"),
            mock.patch.object(ssh_tunnel.subprocess, "Popen") as spawn,
        ):
            spawn.return_value.poll.return_value = 255
            rc = ssh_tunnel.run_tunnel(
                "test", key, 8194, 8197, connect_timeout=90, startup_timeout=120, reconnect=True, max_startup_retries=3
            )
            self.assertEqual((rc, spawn.call_count), (1, 3))

    def test_start_background_kernel_job_and_delete_404(self) -> None:
        rec = types.SimpleNamespace(name="s1", endpoint="ep", url="https://rt.example", token="tok")
        state_mod = types.SimpleNamespace(state=types.SimpleNamespace(get_session=mock.Mock(return_value=rec)))
        stops: list[bool] = []

        def make_rt(msgs: list[object]) -> object:
            ws = types.SimpleNamespace(
                connection_ready=types.SimpleNamespace(
                    is_set=mock.Mock(return_value=True),
                    wait=mock.Mock(return_value=True),
                ),
                execute=mock.Mock(return_value="m1"),
                get_iopub_msg=mock.Mock(side_effect=msgs),
            )
            kc = types.SimpleNamespace(_manager=types.SimpleNamespace(client=ws))
            return types.SimpleNamespace(
                kernel_id="k-new",
                kernel_client=kc,
                stop=lambda shutdown_kernel=False: stops.append(shutdown_kernel),
            )

        ok_msg = {"header": {"msg_type": "stream"}, "parent_header": {"msg_id": "m1"}, "content": {"text": "BOOT 1\n"}}
        idle_msg = {
            "header": {"msg_type": "status"},
            "parent_header": {"msg_id": "m1"},
            "content": {"execution_state": "idle"},
        }
        rt_mod = types.SimpleNamespace(ColabRuntime=mock.Mock(side_effect=[make_rt([ok_msg]), make_rt([idle_msg])]))
        fake_mods = {"colab_cli.common": state_mod, "colab_cli.runtime": rt_mod}
        err_404 = urllib.error.HTTPError("https://rt.example", 404, "Not Found", Message(), None)
        with (
            mock.patch.dict(sys.modules, fake_mods),
            mock.patch("urllib.request.urlopen", side_effect=err_404),
        ):
            kid, out = colab_kernel.start_background_kernel_job("s1", "x()", ready_marker="BOOT")
            self.assertEqual((kid, out, stops[-1]), ("k-new", "BOOT 1\n", False))
            with self.assertRaises(colab_sdk_adapter.ColabCliError):
                colab_kernel.start_background_kernel_job("s1", "x()", ready_marker="BOOT")
            self.assertTrue(stops[-1])
            colab_kernel.delete_kernel("s1", "k-new")


if __name__ == "__main__":
    unittest.main()
