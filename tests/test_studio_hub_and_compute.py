"""Tests for compute control plane and cross-instance Prompt Hub sync."""

from __future__ import annotations

import contextlib
import io
import json
import tempfile
import threading
import time
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, ClassVar, cast
from unittest.mock import Mock, patch

from PIL import Image

from comfy_kit.cloud import ssh_tunnel
from comfy_kit.cloud.colab_runner import SessionInfo, UsageInfo
from comfy_studio.api.server import StudioServer
from helpers import load_default_cfg


def _sample_png() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (24, 24), (60, 120, 220)).save(buf, format="PNG")
    return buf.getvalue()


class MockComfyPromptServer(BaseHTTPRequestHandler):
    pushed: ClassVar[list[dict[str, Any]]] = []

    def log_message(self, format: str, *args: object) -> None:
        return

    def _json(self, payload: object) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/prompt-ide/ax/import-yaml":
            type(self).pushed.append(body)
            self._json({"ok": True, "workId": "work-pushed"})
            return
        self._json({"ok": False})

    def do_GET(self) -> None:
        if self.path.startswith("/prompt-ide/works?"):
            self._json({"ok": True, "data": {"items": [{"id": "w1"}]}})
        elif self.path == "/prompt-ide/works/w1":
            self._json(
                {
                    "ok": True,
                    "data": {
                        "updatedAt": "2026-12-01T10:00:00Z",
                        "freeze": {
                            "positive": "masterpiece, silver hair",
                            "negative": "lowres",
                            "document": {"id": "w1", "title": "Synced Work", "notes": "cloud"},
                        },
                    },
                }
            )
        elif self.path.startswith("/prompt-ide/runs?"):
            self._json({"ok": True, "data": {"items": [{"submissionId": "sub-1"}]}})
        elif self.path == "/prompt-ide/runs/sub-1":
            self._json(
                {
                    "ok": True,
                    "data": {
                        "submissionId": "sub-1",
                        "workflowId": "wf-main",
                        "state": "succeeded",
                        "createdAt": "2026-12-01T10:01:00Z",
                        "updatedAt": "2026-12-01T10:02:00Z",
                        "documents": [
                            {
                                "nodeExecutionId": "10",
                                "freeze": {
                                    "document": {"title": "Cloud Shot"},
                                    "positive": "base pos",
                                    "negative": "base neg",
                                },
                            }
                        ],
                        "actualPrompt": {"10": {"inputs": {"positive": "actual pos", "negative": "actual neg"}}},
                        "outputs": [
                            {
                                "filename": "render.png",
                                "subfolder": "",
                                "type": "output",
                                "nodeExecutionId": "8",
                                "cached": False,
                            }
                        ],
                    },
                }
            )
        elif self.path.startswith("/view?"):
            img = _sample_png()
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(img)))
            self.end_headers()
            self.wfile.write(img)
        else:
            self._json({})


class ComputeAndPromptHubTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.server = StudioServer(0, data_dir=Path(self.tmp.name), token="hub-secret")
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self._stop, self.server, self.thread)
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    @staticmethod
    def _stop(server: ThreadingHTTPServer, thread: threading.Thread) -> None:
        server.shutdown()
        server.server_close()
        thread.join()

    def _call(self, path: str, body: dict[str, Any] | None = None, *, method: str | None = None) -> dict[str, Any]:
        req = urllib.request.Request(
            self.url + path,
            data=json.dumps(body).encode("utf-8") if body is not None else None,
            headers={"Content-Type": "application/json", "Authorization": "Bearer hub-secret"},
            method=method,
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            return cast(dict[str, Any], json.loads(resp.read()))

    def test_compute_status_with_mocked_colab(self) -> None:
        session = SessionInfo("comfy-l4", "ep-1", "L4", "standard", "highmem")
        usage = UsageInfo(balance=100.0, rate_hourly=2.5, active_assignments=1)

        def fake_json(url: str, *_args: object, **_kwargs: object) -> dict[str, object]:
            if url == "http://127.0.0.1:8199/system_stats":
                return {"devices": [{"name": "L4"}]}
            raise OSError("offline")

        with (
            patch("comfy_studio.api.routes_compute.colab_runner.get_usage", return_value=usage),
            patch("comfy_studio.api.runtime_bridge.list_sessions", return_value=[session]),
            patch("comfy_studio.api.runtime_bridge.discover_active_tunnels", return_value={"comfy-l4": 8199}),
            patch("comfy_studio.api.runtime_bridge.request_json", side_effect=fake_json),
        ):
            status = self._call("/api/compute/status")

        self.assertTrue(status["colabAvailable"])
        self.assertEqual(status["usage"]["estimatedHours"], 40.0)
        self.assertEqual(status["activeComfyUrl"], "http://127.0.0.1:8199")
        colab = next(i for i in status["instances"] if i["kind"] == "colab")
        self.assertTrue(colab["online"])

    def test_prompt_hub_sync_caches_images_and_pushes(self) -> None:
        comfy = ThreadingHTTPServer(("127.0.0.1", 0), MockComfyPromptServer)
        thread = threading.Thread(target=comfy.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(self._stop, comfy, thread)
        comfy_url = f"http://127.0.0.1:{comfy.server_port}"

        sync_res = self._call(
            "/api/prompt-hub/sync",
            {"instanceUrl": comfy_url, "instanceKind": "colab", "instanceName": "comfy-l4"},
        )
        self.assertEqual((sync_res["syncedWorks"], sync_res["syncedRuns"], sync_res["cachedImages"]), (1, 1, 1))

        works = self._call("/api/prompt-hub/works")["works"]
        self.assertEqual(works[0]["title"], "Synced Work")

        runs = self._call("/api/prompt-hub/runs")["runs"]
        self.assertEqual(runs[0]["positive"], "actual pos")
        local_img_url = runs[0]["outputs"][0]["localImageUrl"]
        self.assertTrue(local_img_url.startswith("/api/assets/"))

        with urllib.request.urlopen(self.url + local_img_url, timeout=5) as img_resp:
            self.assertEqual(img_resp.read(), _sample_png())

        pushed = self._call(
            "/api/prompt-hub/push",
            {"instanceUrl": comfy_url, "positive": "starlight", "negative": "blur", "title": "Night", "mode": "new"},
        )
        self.assertTrue(pushed["ok"])
        self.assertEqual(MockComfyPromptServer.pushed[-1]["mode"], "new")

        detail = self._call("/api/prompt-hub/runs/sub-1")["run"]
        self.assertEqual(detail["submissionId"], "sub-1")
        self.assertTrue(self._call("/api/prompt-hub/runs/sub-1", method="DELETE")["ok"])
        self.assertEqual(self._call("/api/prompt-hub/runs")["runs"], [])

    def test_ssh_tunnel_auto_clears_stale_remote_sshd_on_429(self) -> None:
        with patch("comfy_kit.cloud.ssh_tunnel.exec_script", return_value=(0, "CLEARED_SSHD_WORKERS 1\n")) as exec_mock:
            cleared = ssh_tunnel.clear_remote_ssh_sessions("comfy-l4")
        self.assertEqual(cleared, 1)
        remote_script = exec_mock.call_args.args[1]
        self.assertIn("[listener]", remote_script)
        self.assertIn("-D", remote_script)

        proc1 = Mock()
        proc1.poll.return_value = 255
        proc1.stderr = io.StringIO("[colab] Already-active SSH session (HTTP 429): another `colab ssh` is connected\n")

        proc2 = Mock()
        proc2.poll.side_effect = [None, 0, 0]
        proc2.stderr = io.StringIO("")

        with (
            patch.object(ssh_tunnel, "find_colab_exe", return_value="colab"),
            patch.object(ssh_tunnel, "ensure_ssh_key"),
            patch.object(ssh_tunnel, "check_ssh_key_unencrypted", return_value=True),
            patch.object(ssh_tunnel, "is_port_open", side_effect=[False, False, True]),
            patch.object(ssh_tunnel.subprocess, "Popen", side_effect=[proc1, proc2]) as popen_mock,
            patch.object(ssh_tunnel, "clear_remote_ssh_sessions", return_value=1) as clear_mock,
            patch.object(ssh_tunnel.time, "sleep"),
            contextlib.redirect_stdout(io.StringIO()),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            rc = ssh_tunnel.run_tunnel(
                "comfy-l4",
                Path("key"),
                8194,
                8188,
                connect_timeout=30,
                startup_timeout=60,
                reconnect=False,
            )
        self.assertEqual(rc, 0)
        self.assertEqual(popen_mock.call_count, 2)
        clear_mock.assert_called_once_with("comfy-l4")

    def test_tunnel_stop_event_and_colab_up_replaces_cpu_session(self) -> None:
        stop_ev = threading.Event()
        proc = Mock()
        proc.poll.return_value = None
        proc.stderr = io.StringIO("")
        with (
            patch.object(ssh_tunnel, "find_colab_exe", return_value="colab"),
            patch.object(ssh_tunnel, "ensure_ssh_key"),
            patch.object(ssh_tunnel, "check_ssh_key_unencrypted", return_value=True),
            patch.object(ssh_tunnel, "is_port_open", side_effect=[False, True]),
            patch.object(ssh_tunnel.subprocess, "Popen", return_value=proc) as popen_mock,
            patch.object(ssh_tunnel, "stop_child"),
            patch.object(ssh_tunnel, "list_sessions") as list_mock,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            rc = ssh_tunnel.run_tunnel(
                "comfy-l4",
                Path("key"),
                8194,
                8188,
                connect_timeout=30,
                startup_timeout=60,
                reconnect=True,
                on_ready=lambda _port: stop_ev.set(),
                stop_event=stop_ev,
            )
        self.assertEqual(rc, 0)
        self.assertEqual(popen_mock.call_count, 1)
        list_mock.assert_not_called()

        cpu_sess = SessionInfo("comfy-l4", "m-cpu", "CPU", "Standard", "DEFAULT")
        with (
            patch("comfy_studio.api.routes_compute.load_kit_config", return_value=load_default_cfg()),
            patch("comfy_studio.api.routes_compute.colab_runner.list_sessions", return_value=[cpu_sess]),
            patch("comfy_studio.api.routes_compute.colab_runner.stop_session_info") as stop_mock,
            patch("comfy_studio.api.routes_compute.stop_local_tunnels"),
            patch("comfy_studio.api.routes_compute.colab_runner.create_session") as create_mock,
            patch("comfy_studio.api.routes_compute.deploy_and_tunnel", return_value=0) as deploy_mock,
            patch("comfy_studio.api.routes_compute._start_tunnel_background"),
            patch("comfy_studio.api.routes_compute.probe_endpoint", return_value=(True, 200)),
        ):
            job_id = str(self._call("/api/compute/colab/up", {"gpu": "L4", "session": "comfy-l4"})["job"]["id"])
            snap: dict[str, Any] = {}
            for _ in range(60):
                snap = self._call(f"/api/jobs/{job_id}?offset=0")
                if snap.get("status") != "running":
                    break
                time.sleep(0.05)
        self.assertEqual(snap.get("status"), "succeeded")
        stop_mock.assert_called_once_with(cpu_sess)
        create_mock.assert_called_once_with("comfy-l4", gpu="L4")
        deploy_mock.assert_called_once()


if __name__ == "__main__":
    unittest.main()
