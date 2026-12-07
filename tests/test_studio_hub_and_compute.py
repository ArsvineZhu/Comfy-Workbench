"""Tests for compute control plane and cross-instance Prompt Hub sync."""

from __future__ import annotations

import contextlib
import io
import json
import threading
import time
import unittest
import urllib.request
from functools import partial
from pathlib import Path
from typing import Any, cast
from unittest.mock import Mock, call, patch

from _studio_test_helpers import FakeComfyServer, StudioTestCase, sample_png_bytes
from comfy_kit.cloud import ssh_tunnel
from comfy_kit.cloud.colab_runner import GpuUnavailableError, SessionInfo, UsageInfo
from comfy_kit.cloud.colab_sdk_adapter import ColabCliError
from comfy_kit.cloud.deploy import reserve_gpu_session
from comfy_studio.api import runtime_bridge
from helpers import load_default_cfg


class ComputeAndPromptHubTests(StudioTestCase):
    STUDIO_TOKEN = "hub-secret"

    def test_colab_start_reports_query_and_can_cancel_it(self) -> None:
        started = threading.Event()

        def blocked_sessions(*, cancel_event: threading.Event | None = None) -> list[SessionInfo]:
            started.set()
            if cancel_event is None or not cancel_event.wait(5):
                raise RuntimeError("query did not receive cancellation")
            raise ColabCliError("任务已取消。")

        with (
            patch("comfy_studio.services.compute_manager.load_kit_config", return_value=load_default_cfg()),
            patch("comfy_studio.services.compute_manager.colab_runner.list_sessions", side_effect=blocked_sessions),
            patch("comfy_studio.services.compute_manager.colab_runner.create_session") as create,
        ):
            job_id = str(self.call("/api/compute/colab/up", {"gpu": "L4", "session": "comfy-l4"})["job"]["id"])
            self.assertTrue(started.wait(5))
            initial = self.call(f"/api/jobs/{job_id}?offset=0")
            self.assertTrue(any("查询已有 Colab 会话" in line for line in initial["lines"]))
            self.call(f"/api/jobs/{job_id}/cancel", {})
            result: dict[str, Any] = {}
            for _ in range(60):
                result = self.call(f"/api/jobs/{job_id}?offset=0")
                if result["status"] != "running":
                    break
                time.sleep(0.05)
        self.assertEqual(result["status"], "cancelled")
        create.assert_not_called()

    def test_compute_status_with_mocked_colab(self) -> None:
        session = SessionInfo("comfy-l4", "ep-1", "L4", "standard", "highmem")
        usage = UsageInfo(balance=100.0, rate_hourly=2.5, active_assignments=1)

        seen_timeouts: dict[str, float] = {}

        def fake_json(url: str, *_args: object, **kwargs: object) -> dict[str, object]:
            timeout_val = kwargs.get("timeout")
            if isinstance(timeout_val, int | float):
                seen_timeouts[url] = float(timeout_val)
            if url == "http://127.0.0.1:8199/system_stats":
                return {"devices": [{"name": "L4"}]}
            raise OSError("offline")

        sub_q = self.server.context.comfy_bridge.subscribe()
        self.addCleanup(self.server.context.comfy_bridge.unsubscribe, sub_q)

        with (
            patch("comfy_studio.services.compute_manager.colab_runner.get_usage", return_value=usage),
            patch("comfy_studio.api.runtime_bridge.list_sessions", return_value=[session]),
            patch("comfy_studio.api.runtime_bridge.discover_active_tunnels", return_value={"comfy-l4": 8199}),
            patch("comfy_studio.api.runtime_bridge.request_json", side_effect=fake_json),
        ):
            status = self.call("/api/compute/status")
            studio_inst = self.call("/api/studio/instance?refresh=1")

        self.assertTrue(status["colabAvailable"])
        self.assertEqual(status["usage"]["estimatedHours"], 40.0)
        self.assertEqual(status["activeComfyUrl"], "http://127.0.0.1:8199")
        colab = next(i for i in status["instances"] if i["kind"] == "colab")
        self.assertTrue(colab["online"])
        self.assertEqual(seen_timeouts["http://127.0.0.1:8199/system_stats"], 5.0)
        self.assertEqual(seen_timeouts["http://127.0.0.1:8188/system_stats"], 1.5)

        self.assertTrue(studio_inst["active"]["online"])
        self.assertEqual(studio_inst["active"]["url"], "http://127.0.0.1:8199")
        self.assertEqual(studio_inst["active"]["name"], "comfy-l4")

        pushed_events: list[dict[str, Any]] = []
        while not sub_q.empty():
            pushed_events.append(json.loads(sub_q.get_nowait()))
        status_events = [ev for ev in pushed_events if ev.get("event") == "instance_status"]
        self.assertEqual(len(status_events), 1)
        self.assertEqual(status_events[0]["data"]["active"]["url"], "http://127.0.0.1:8199")

    def test_history_runs_archive_and_hydration(self) -> None:
        asset = self.import_sample_image(size=(24, 24), color=(60, 120, 220))
        self.server.context.record_studio_run(
            {
                "submissionId": "sub-1",
                "instanceKind": "colab",
                "instanceName": "comfy-l4",
                "workflowId": "wf-main",
                "state": "succeeded",
                "createdAt": "2026-12-01T10:01:00Z",
                "updatedAt": "2026-12-01T10:02:00Z",
                "title": "Cloud Shot",
                "positive": "actual pos",
                "negative": "actual neg",
                "outputs": [
                    {"filename": "render.png", "subfolder": "", "type": "output", "localSha256": asset["sha256"]}
                ],
                "raw": {"promptId": "p-1"},
            }
        )

        runs = self.call("/api/history/runs")["runs"]
        self.assertEqual(runs[0]["positive"], "actual pos")
        local_img_url = runs[0]["outputs"][0]["localImageUrl"]
        self.assertTrue(local_img_url.startswith("/api/assets/"))

        with urllib.request.urlopen(self.url + local_img_url, timeout=5) as img_resp:
            self.assertEqual(img_resp.read(), sample_png_bytes((24, 24), (60, 120, 220)))

        self.assertEqual(self.call("/api/history/runs/sub-1")["submissionId"], "sub-1")
        self.assertTrue(self.call("/api/history/runs/sub-1", method="DELETE")["ok"])
        self.assertEqual(self.call("/api/history/runs")["runs"], [])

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
            patch("comfy_studio.services.compute_manager.load_kit_config", return_value=load_default_cfg()),
            patch("comfy_studio.services.compute_manager.colab_runner.list_sessions", return_value=[cpu_sess]),
            patch("comfy_studio.services.compute_manager.colab_runner.stop_session_info") as stop_mock,
            patch("comfy_studio.services.compute_manager.stop_local_tunnels"),
            patch(
                "comfy_studio.services.compute_manager.colab_runner.create_session",
                side_effect=[*(GpuUnavailableError("No GPU capacity") for _ in range(4)), None],
            ) as create_mock,
            patch(
                "comfy_studio.services.compute_manager.reserve_gpu_session",
                side_effect=partial(reserve_gpu_session, interval=0),
            ),
            patch("comfy_studio.services.compute_manager.deploy_and_tunnel", return_value=0) as deploy_mock,
            patch.object(self.server.context.compute, "start_tunnel_background"),
            patch("comfy_studio.services.compute_manager.probe_endpoint", return_value=(True, 200)),
            patch("comfy_studio.api.runtime_bridge.instances", return_value=[]),
        ):
            job_id = str(self.call("/api/compute/colab/up", {"gpu": "L4", "session": "comfy-l4"})["job"]["id"])
            snap: dict[str, Any] = {}
            for _ in range(60):
                snap = self.call(f"/api/jobs/{job_id}?offset=0")
                if snap.get("status") != "running":
                    break
                time.sleep(0.05)
        self.assertEqual(snap.get("status"), "succeeded")
        stop_mock.assert_called_once_with(cpu_sess)
        self.assertEqual(create_mock.call_count, 5)
        self.assertEqual(create_mock.call_args.args, ("comfy-l4",))
        self.assertEqual(create_mock.call_args.kwargs["gpu"], "L4")
        self.assertEqual(deploy_mock.call_args.args[1], "comfy-l4")

    def test_native_colab_proxy_command_and_tunnel_failure_surfacing(self) -> None:
        key_path = Path("keys/colab_ed25519")
        proxy = ssh_tunnel.build_proxy_command(colab_exe="tools/colab", session="comfy-l4", key_path=key_path)
        self.assertIn("ssh --proxy-mode -s comfy-l4", proxy)
        self.assertIn("--identity", proxy)
        self.assertEqual(ssh_tunnel.extract_proxy_session(proxy), "comfy-l4")
        self.assertIsNone(ssh_tunnel.extract_proxy_session("ssh -W %h:%p bastion"))

        cmd = ssh_tunnel.build_ssh_cmd("tools/colab", "comfy-l4", key_path, 8194, 8188, connect_timeout=30)
        self.assertIn("8194:127.0.0.1:8188", cmd)
        self.assertEqual(cmd[-1], "root@colab-runtime")
        cmd_proxy = next(arg.removeprefix("ProxyCommand=") for arg in cmd if arg.startswith("ProxyCommand="))
        self.assertEqual(cmd_proxy, proxy)
        self.assertEqual(ssh_tunnel.extract_proxy_session(cmd_proxy), "comfy-l4")

        sess = SessionInfo("comfy-l4", "ep-1", "L4", "Standard", "GPU")

        def fail_tunnel(*_args: object, **kwargs: Any) -> int:
            on_stderr = kwargs.get("on_stderr")
            if callable(on_stderr):
                on_stderr("[colab] Forbidden (HTTP 403): denied")
                on_stderr("Connection closed by UNKNOWN port 65535")
            return 1

        with (
            patch("comfy_studio.services.compute_manager.load_kit_config", return_value=load_default_cfg()),
            patch("comfy_studio.services.compute_manager.colab_runner.list_sessions", return_value=[sess]),
            patch("comfy_studio.services.compute_manager.stop_local_tunnels"),
            patch("comfy_studio.services.compute_manager.run_tunnel", side_effect=fail_tunnel),
            patch("comfy_studio.services.compute_manager.probe_endpoint", return_value=(False, None)),
            patch("comfy_studio.services.compute_manager.time.sleep"),
        ):
            status, raw = self.call_raw("/api/compute/colab/tunnel", {"session": "comfy-l4"})
        self.assertEqual(status, 500)
        self.assertIn("[colab] Forbidden (HTTP 403): denied", json.loads(raw)["error"])

    def test_startup_reconnects_the_remembered_assignment_without_replacing_forwards(self) -> None:
        ctx = self.server.context
        ready = threading.Event()
        refreshed = threading.Event()
        ctx.studio_store.put_kv(
            "last_colab_tunnel", {"endpoint": "custom-endpoint", "localPort": 8196, "remotePort": 8288}
        )
        live = [
            SessionInfo("comfy-l4", "default-endpoint", "L4", "standard", "GPU"),
            SessionInfo("custom-comfy", "custom-endpoint", "L4", "standard", "GPU"),
        ]

        def tunnel(**kwargs: Any) -> int:
            ready.set()
            cast(threading.Event, kwargs["stop_event"]).wait(5)
            return 0

        def probe(_port: int, **_kwargs: object) -> tuple[bool, str]:
            return ready.wait(2), ""

        def refresh(**_kwargs: object) -> dict[str, object]:
            refreshed.set()
            return {}

        with (
            patch("comfy_studio.services.compute_manager._safe_kit_config", return_value=load_default_cfg()),
            patch("comfy_studio.services.compute_manager.colab_runner.list_sessions", return_value=live),
            patch("comfy_studio.services.compute_manager.discover_active_tunnels", return_value={}),
            patch("comfy_studio.services.compute_manager.is_port_open", return_value=False),
            patch("comfy_studio.services.compute_manager.stop_local_tunnels") as replace_tunnel,
            patch("comfy_studio.services.compute_manager.run_tunnel", side_effect=tunnel) as run,
            patch("comfy_studio.services.compute_manager.probe_endpoint", side_effect=probe),
            patch.object(ctx.comfy_bridge, "resolve_instances", side_effect=refresh),
        ):
            _ = ctx.compute.restore_tunnel_in_background()
            self.assertTrue(refreshed.wait(3))
            assert run.call_args is not None
            self.assertEqual(run.call_args.kwargs["session"], "custom-comfy")
            self.assertEqual(run.call_args.kwargs["local_port"], 8196)
            self.assertEqual(run.call_args.kwargs["remote_port"], 8288)
            self.assertTrue(run.call_args.kwargs["reconnect"])
            self.assertFalse(run.call_args.kwargs["clear_stale_slots"])
            replace_tunnel.assert_not_called()

    def test_startup_lists_cloud_sessions_only_when_a_tracked_target_is_known(self) -> None:
        manager = self.server.context.compute
        session = SessionInfo("comfy-l4", "from-cli", "L4", "standard", "GPU")
        with (
            patch("comfy_studio.services.compute_manager._safe_kit_config", return_value=load_default_cfg()),
            patch("comfy_studio.services.compute_manager.is_port_open", return_value=False),
            patch("comfy_studio.services.compute_manager.find_tracked_session_name", return_value=None) as tracked,
            patch(
                "comfy_studio.services.compute_manager.colab_runner.list_sessions", return_value=[session]
            ) as catalog,
            patch.object(manager, "_connect_tunnel", return_value=False) as connect,
        ):
            manager.restore_tunnel_in_background().join(timeout=3)
            catalog.assert_not_called()
            tracked.return_value = "comfy-l4"
            manager.restore_tunnel_in_background().join(timeout=3)
            catalog.assert_called_once()
            assert connect.call_args is not None
            self.assertEqual(connect.call_args.args[1], "comfy-l4")
            self.assertEqual(connect.call_args.kwargs, {"replace": False})

    def test_stalled_tunnel_deadline_stops_tunnel_streams_stderr_and_raises(self) -> None:
        sess = SessionInfo("comfy-l4", "ep-1", "L4", "Standard", "GPU")
        stderr_emitted = threading.Event()
        observed_stop: list[threading.Event] = []

        def stall_tunnel(*_args: object, **kwargs: Any) -> int:
            on_stderr = kwargs.get("on_stderr")
            if callable(on_stderr):
                on_stderr("ssh: connect to host colab: Operation timed out")
            stderr_emitted.set()
            stop_ev = kwargs.get("stop_event")
            if isinstance(stop_ev, threading.Event):
                observed_stop.append(stop_ev)
                stop_ev.wait(timeout=5.0)
            return 0

        logged: list[str] = []
        clock_ticks = iter([0.0, 0.5, 45.0])

        def fake_sleep(_sec: float) -> None:
            stderr_emitted.wait(timeout=2.0)

        with (
            patch("comfy_studio.services.compute_manager.colab_runner.list_sessions", return_value=[sess]),
            patch("comfy_studio.services.compute_manager.stop_local_tunnels") as stop_tunnels_mock,
            patch("comfy_studio.services.compute_manager.run_tunnel", side_effect=stall_tunnel),
            patch("comfy_studio.services.compute_manager.probe_endpoint", return_value=(False, None)) as probe_mock,
            patch("comfy_studio.services.compute_manager.time.monotonic", side_effect=lambda: next(clock_ticks, 50.0)),
            patch("comfy_studio.services.compute_manager.time.sleep", side_effect=fake_sleep),
            self.assertRaises(RuntimeError) as exc_ctx,
        ):
            self.server.context.compute.start_tunnel_background(
                load_default_cfg(), "comfy-l4", 8188, 8188, log_fn=logged.append
            )

        msg = str(exc_ctx.exception)
        self.assertIn("建立 SSH 隧道超时", msg)
        self.assertIn("Operation timed out", msg)
        self.assertEqual(logged, ["ssh: connect to host colab: Operation timed out"])
        self.assertEqual(len(observed_stop), 1)
        self.assertTrue(observed_stop[0].is_set())
        probe_mock.assert_called_with(8188, timeout=2.5)
        self.assertGreaterEqual(stop_tunnels_mock.call_args_list.count(call(port=8188)), 2)

    def test_runtime_bridge_tunnel_fallback_when_list_sessions_fails(self) -> None:
        seen_timeouts: dict[str, float] = {}

        def fake_json(url: str, *_args: object, **kwargs: object) -> dict[str, object]:
            timeout_val = kwargs.get("timeout")
            if isinstance(timeout_val, int | float):
                seen_timeouts[url] = float(timeout_val)
            if url == "http://127.0.0.1:8188/system_stats":
                return {"devices": [{"name": "T4"}]}
            raise OSError("offline")

        with (
            patch("comfy_studio.api.runtime_bridge.list_sessions", side_effect=ColabCliError("colab list timeout")),
            patch("comfy_studio.api.runtime_bridge.discover_active_tunnels", return_value={"comfy-t4": 8188}),
            patch("comfy_studio.api.runtime_bridge.request_json", side_effect=fake_json),
        ):
            found = runtime_bridge.instances(http=self.server.context.comfy_http, include_models=False)

        self.assertEqual(len([i for i in found if i["url"] == "http://127.0.0.1:8188"]), 1)
        colab = next(i for i in found if i["url"] == "http://127.0.0.1:8188")
        self.assertEqual(colab["kind"], "colab")
        self.assertEqual(colab["name"], "comfy-t4")
        self.assertTrue(colab["online"])
        self.assertEqual(seen_timeouts["http://127.0.0.1:8188/system_stats"], 5.0)
        self.assertNotIn("http://127.0.0.1:8188/object_info/CheckpointLoaderSimple", seen_timeouts)

    def test_comfy_bridge_two_strike_debounce_and_same_origin_isolation(self) -> None:
        bridge = self.server.context.comfy_bridge
        mock_url = self.start_http_server(FakeComfyServer)
        sub_q = bridge.subscribe()
        self.addCleanup(bridge.unsubscribe, sub_q)

        def drain_events() -> list[dict[str, Any]]:
            out: list[dict[str, Any]] = []
            while not sub_q.empty():
                out.append(json.loads(sub_q.get_nowait()))
            return [ev for ev in out if ev.get("event") == "instance_status"]

        def active_online(payload: dict[str, object]) -> bool:
            return bool(cast(dict[str, Any], payload["active"])["online"])

        online_colab: list[dict[str, object]] = [
            {"id": "ep-1", "kind": "colab", "name": "comfy-l4", "url": mock_url, "online": True}
        ]
        seeded = bridge.seed_instances(online_colab)
        self.assertTrue(active_online(seeded))
        self.assertEqual(len(drain_events()), 1)

        # 1st transient miss on same origin keeps online=True and emits NO offline event (without mutating input)
        miss_colab: list[dict[str, object]] = [
            {"id": "ep-1", "kind": "colab", "name": "comfy-l4", "url": mock_url, "online": False}
        ]
        first_miss = bridge.seed_instances(miss_colab)
        self.assertTrue(active_online(first_miss))
        first_instances = cast(list[dict[str, Any]], first_miss["instances"])
        self.assertTrue(first_instances[0]["online"])
        self.assertFalse(miss_colab[0]["online"])
        self.assertEqual(drain_events(), [])

        # 2nd consecutive miss transitions offline and broadcasts event
        second_miss = bridge.seed_instances(miss_colab)
        self.assertFalse(active_online(second_miss))
        self.assertEqual(len(drain_events()), 1)

        # Bring back online, then verify force=True drops offline immediately on 1st miss
        bridge.seed_instances(online_colab)
        drain_events()
        forced_miss = bridge.seed_instances(miss_colab, force=True)
        self.assertFalse(active_online(forced_miss))
        self.assertEqual(len(drain_events()), 1)

        # A local instance on the same port is a different origin for debounce.
        bridge.seed_instances(online_colab)
        drain_events()
        local_same_port: list[dict[str, object]] = [
            {
                "id": mock_url,
                "kind": "local",
                "name": "Local 8188",
                "url": mock_url,
                "online": False,
            }
        ]
        switched = bridge.seed_instances(local_same_port)
        self.assertFalse(active_online(switched))
        self.assertEqual(len(drain_events()), 1)

        # Bring back online, then verify invalidate_cache(clear_debounce=True) immediately clears hysteresis
        bridge.seed_instances(online_colab)
        drain_events()
        bridge.invalidate_cache(clear_debounce=True)
        after_down = bridge.seed_instances(miss_colab)
        self.assertFalse(active_online(after_down))


if __name__ == "__main__":
    unittest.main()
