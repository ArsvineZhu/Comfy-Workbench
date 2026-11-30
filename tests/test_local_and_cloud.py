"""Unit tests for GPU checks, plugin installation, sync protections, Colab runner, verifier, and CLI."""

from __future__ import annotations

import argparse
import contextlib
import dataclasses
import io
import json
import pathlib
import subprocess
import sys
import tarfile
import tempfile
import types
import unittest
from typing import cast
from unittest import mock

from comfy_kit import bundled_nodes, cli, gpu, local_env, manifest, verifier, workflow_sanitizer
from comfy_kit.cloud import cli_cloud, colab_runner, share, ssh_tunnel, syncer
from comfy_kit.cloud.remote import link_and_start
from comfy_kit.types import LiveSyncResult

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]


class TestGpuAndLocalEnv(unittest.TestCase):
    def test_nvidia_driver_selects_compatible_pytorch_wheel(self) -> None:
        cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
        fallback_gpu = gpu.parse_nvidia_smi_output("NVIDIA GeForce RTX 5070 Ti, 16303, 572.60\n")
        with (
            mock.patch.object(gpu.sys, "platform", "win32"),
            mock.patch.object(gpu, "detect_nvidia_gpu", return_value=fallback_gpu),
        ):
            self.assertEqual(gpu.select_backend(cfg).name, "cu128")
            self.assertIn("580", gpu.select_backend(cfg, "cu130").error)

        with mock.patch.object(gpu.sys, "platform", "linux"), mock.patch.object(gpu, "detect_nvidia_gpu") as detect:
            detect.return_value = gpu.GpuInfo("NVIDIA GeForce RTX 5070 Ti", 16303, "580.65.06")
            self.assertEqual(gpu.select_backend(cfg).name, "cu130")
            detect.return_value = None
            self.assertEqual(gpu.select_backend(cfg).name, "cpu")

        with (
            mock.patch.object(gpu.sys, "platform", "darwin"),
            mock.patch.object(gpu.platform, "machine", return_value="arm64"),
        ):
            self.assertEqual(gpu.select_backend(cfg).name, "mps")

    def test_sync_from_local_imports_only_workflows(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            repo = root / "kit"
            comfy = root / "host"
            source = repo / "custom_nodes/ComfyUI-Prompt-IDE/frontend/src/main.ts"
            source.parent.mkdir(parents=True)
            source.write_text("Kit source", encoding="utf-8")
            override = comfy / "custom_nodes/ComfyUI-Prompt-IDE/frontend/src/main.ts"
            override.parent.mkdir(parents=True)
            override.write_text("Local edit", encoding="utf-8")

            workflows = comfy / "user/default/workflows"
            workflows.mkdir(parents=True)
            (workflows / "dummy.json").write_text("{}", encoding="utf-8")

            cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
            sync = dataclasses.replace(cfg.sync, workflows=["dummy.json"])
            local = dataclasses.replace(cfg.local, comfy_root=comfy)
            cfg = dataclasses.replace(cfg, repo_root=repo, local=local, sync=sync)

            self.assertEqual(local_env.sync_from_local(cfg), ["dummy.json"])
            self.assertEqual(source.read_text(encoding="utf-8"), "Kit source")
            self.assertTrue((repo / "workflows/dummy.json").is_file())

    def test_sanitize_workflow_data_and_sync_from_local_scrub_private_fields(self) -> None:
        raw_workflow: dict[str, object] = {
            "id": "wf-private",
            "nodes": [
                {
                    "id": 97,
                    "type": "PromptIDE",
                    "widgets_values": ["secret pos", "secret neg", '{"freezeId":"123"}'],
                    "widgets_values_named": {"positive": "secret pos", "negative": "secret neg", "document_json": "x"},
                },
                {
                    "id": 114,
                    "type": "sg-cond",
                    "inputs": [
                        {"name": "text", "type": "STRING", "link": 303, "widget": {"name": "text"}},
                        {"name": "text_1", "type": "STRING", "link": 304, "widget": {"name": "text_1"}},
                    ],
                    "widgets_values": ["cached pos", "cached neg"],
                    "widgets_values_named": {"text": "cached pos", "text_1": "cached neg"},
                },
                {
                    "id": 8,
                    "type": "LoadImage",
                    "properties": {"image": "raw.png", "Node name for S&R": "LoadImage"},
                    "widgets_values": ["my_private_ref.png"],
                    "widgets_values_named": {"image": "my_private_ref.png"},
                },
                {
                    "id": 9,
                    "type": "LoadImage",
                    "widgets_values": ["prompt-ide/shared.png"],
                    "widgets_values_named": {"image": "prompt-ide/shared.png"},
                },
                {
                    "id": 50,
                    "type": "CLIPTextEncode",
                    "inputs": [{"name": "text", "type": "STRING"}],
                    "widgets_values": ["keep unlinked clip"],
                    "widgets_values_named": {"text": "keep unlinked clip"},
                },
            ],
            "definitions": {
                "subgraphs": [
                    {
                        "id": "sg-cond",
                        "inputs": [
                            {"name": "text", "type": "STRING", "linkIds": [184]},
                            {"name": "text_1", "type": "STRING", "linkIds": [185]},
                        ],
                        "nodes": [
                            {
                                "id": 29,
                                "type": "CLIPTextEncode",
                                "inputs": [{"name": "text", "type": "STRING", "link": 184, "widget": {"name": "text"}}],
                                "widgets_values": ["linked clip pos"],
                                "widgets_values_named": {"text": "linked clip pos"},
                            },
                            {
                                "id": 30,
                                "type": "CLIPTextEncode",
                                "inputs": [{"name": "text", "type": "STRING", "link": 185, "widget": {"name": "text"}}],
                                "widgets_values": ["linked clip neg"],
                                "widgets_values_named": {"text": "linked clip neg"},
                            },
                        ],
                        "links": [
                            {"id": 184, "origin_id": -10, "origin_slot": 0, "target_id": 29, "target_slot": 1},
                            {"id": 185, "origin_id": -10, "origin_slot": 1, "target_id": 30, "target_slot": 1},
                        ],
                    }
                ]
            },
            "extra": {
                "prompt_ide": {
                    "bindings": {"scene": {"nodeLocatorId": "8"}},
                    "run": {"submissionId": "sub-1", "documents": [{"nodeExecutionId": "97"}]},
                }
            },
        }

        def _as_dict(value: object) -> dict[str, object]:
            self.assertIsInstance(value, dict)
            raw = cast(dict[object, object], value)
            self.assertTrue(all(isinstance(key, str) for key in raw))
            return cast(dict[str, object], raw)

        def _as_list(value: object) -> list[object]:
            self.assertIsInstance(value, list)
            return cast(list[object], value)

        local_clean = workflow_sanitizer.sanitize_workflow_data(raw_workflow, scrub_private_images=False)
        local_nodes = _as_list(local_clean["nodes"])
        n0 = _as_dict(local_nodes[0])
        n1 = _as_dict(local_nodes[1])
        n2 = _as_dict(local_nodes[2])
        n4 = _as_dict(local_nodes[4])
        self.assertEqual(n0["widgets_values"], ["", ""])
        self.assertEqual(n0["widgets_values_named"], {"positive": "", "negative": ""})
        self.assertEqual(n1["widgets_values"], ["", ""])
        self.assertEqual(n1["widgets_values_named"], {"text": "", "text_1": ""})
        self.assertNotIn("image", _as_dict(n2["properties"]))
        self.assertEqual(n2["widgets_values"], ["my_private_ref.png"])
        self.assertEqual(n4["widgets_values"], ["keep unlinked clip"])
        local_defs = _as_dict(local_clean["definitions"])
        local_sgs = _as_list(local_defs["subgraphs"])
        sg0 = _as_dict(local_sgs[0])
        sg0_nodes = _as_list(sg0["nodes"])
        self.assertEqual(_as_dict(sg0_nodes[0])["widgets_values"], [""])
        self.assertEqual(_as_dict(sg0_nodes[1])["widgets_values"], [""])
        local_extra = _as_dict(local_clean["extra"])
        local_pi = _as_dict(local_extra["prompt_ide"])
        self.assertNotIn("run", local_pi)
        self.assertIn("bindings", local_pi)

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            repo = root / "kit"
            comfy = root / "host"
            workflows = comfy / "user/default/workflows"
            workflows.mkdir(parents=True)
            (workflows / "secret.json").write_text(json.dumps(raw_workflow), encoding="utf-8")

            cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
            sync = dataclasses.replace(cfg.sync, workflows=["secret.json"])
            local = dataclasses.replace(cfg.local, comfy_root=comfy)
            cfg = dataclasses.replace(cfg, repo_root=repo, local=local, sync=sync)

            self.assertEqual(local_env.sync_from_local(cfg), ["secret.json"])
            exported_raw: object = json.loads((repo / "workflows/secret.json").read_text(encoding="utf-8"))
            exported = _as_dict(exported_raw)
            exp_nodes = _as_list(exported["nodes"])
            self.assertEqual(_as_dict(exp_nodes[2])["widgets_values"], ["example.png"])
            self.assertEqual(_as_dict(exp_nodes[2])["widgets_values_named"], {"image": "example.png"})
            self.assertEqual(_as_dict(exp_nodes[3])["widgets_values"], ["prompt-ide/shared.png"])

    def test_sync_to_local_installs_only_runtime_and_removes_previous_bundle(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            comfy = pathlib.Path(tmp)
            (comfy / "main.py").touch()
            plugin = comfy / "custom_nodes/ComfyUI-Prompt-IDE"
            old = plugin / "web/assets/old.mjs"
            old.parent.mkdir(parents=True)
            old.touch()
            data = comfy / "user/prompt-ide/work.json"
            data.parent.mkdir(parents=True)
            data.write_text("{}", encoding="utf-8")
            cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
            cfg = dataclasses.replace(cfg, local=dataclasses.replace(cfg.local, comfy_root=comfy))

            self.assertIn("ComfyUI-Prompt-IDE", local_env.sync_to_local(cfg))
            self.assertTrue((plugin / "web/prompt-ide.js").is_file())
            self.assertFalse(old.exists())
            self.assertFalse((plugin / "frontend").exists())
            self.assertTrue(data.is_file())
            with self.assertRaisesRegex(ValueError, "over Kit source"):
                bundled_nodes.install_bundled_nodes(cfg, REPO_ROOT / "custom_nodes")

    def test_sync_to_local_falls_back_in_place_when_target_dir_is_locked(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            comfy = pathlib.Path(tmp)
            (comfy / "main.py").touch()
            plugin = comfy / "custom_nodes/ComfyUI-Prompt-IDE"
            old = plugin / "web/assets/old.mjs"
            old.parent.mkdir(parents=True)
            old.touch()
            stale = plugin / "frontend/stale.ts"
            stale.parent.mkdir(parents=True)
            stale.write_text("stale", encoding="utf-8")
            data = comfy / "user/prompt-ide/work.json"
            data.parent.mkdir(parents=True)
            data.write_text("{}", encoding="utf-8")

            cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
            cfg = dataclasses.replace(cfg, local=dataclasses.replace(cfg.local, comfy_root=comfy))
            real_rename = pathlib.Path.rename

            def _locked_rename(self_path: pathlib.Path, target_path: str | pathlib.Path) -> pathlib.Path:
                if self_path == plugin:
                    raise PermissionError("locked")
                return real_rename(self_path, target_path)

            with mock.patch.object(pathlib.Path, "rename", new=_locked_rename):
                self.assertIn("ComfyUI-Prompt-IDE", local_env.sync_to_local(cfg))

            self.assertTrue((plugin / "web/prompt-ide.js").is_file())
            self.assertTrue((plugin / "prompt_ide/library/bindings.py").is_file())
            self.assertFalse(old.exists())
            self.assertFalse((plugin / "frontend").exists())
            self.assertTrue(data.is_file())


class TestCloudAndCli(unittest.TestCase):
    def test_existing_remote_server_reports_ready_without_restarting(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            drive = root / "drive"
            comfy = root / "comfy"
            drive.mkdir()
            comfy.mkdir()
            (comfy / "main.py").touch()
            cfg = {
                "drive_root": str(drive),
                "remote_comfy_root": str(comfy),
                "remote_nvme_models": str(root / "models"),
                "remote_port": 8197,
                "stage_models_to_nvme": False,
            }
            system_stats = {"devices": [{"name": "NVIDIA L4"}]}
            with (
                mock.patch.object(link_and_start, "_load_cfg", return_value=cfg),
                mock.patch.object(link_and_start, "link_dir"),
                mock.patch.object(link_and_start, "check_stats", return_value=system_stats) as stats,
                mock.patch.object(link_and_start, "stop_existing_comfy") as stop,
                mock.patch.object(link_and_start.subprocess, "Popen") as spawn,
                mock.patch.dict("os.environ", {"RESTART_COMFYUI": "0"}),
                contextlib.redirect_stdout(io.StringIO()) as stdout,
            ):
                self.assertEqual(link_and_start.main(), 0)
            self.assertIn("COMFYUI_READY", stdout.getvalue())
            stats.assert_called_once_with(8197)
            stop.assert_not_called()
            spawn.assert_not_called()

    def test_parse_sessions_and_usage(self) -> None:
        sample = (
            "[comfy-l4] gpu-l4-s-ass1a1-p7blq7zji9m9 | Hardware: L4 | Shape: Standard | Variant: GPU\n"
            "[fetch] m-s-usc1c11-3lbeppy4616n9 | Hardware: CPU | Shape: Standard | Variant: DEFAULT\n"
        )
        sessions = colab_runner.parse_sessions(sample)
        self.assertEqual(len(sessions), 2)
        self.assertEqual(sessions[0].name, "comfy-l4")
        self.assertEqual(sessions[0].hardware, "L4")
        self.assertEqual(sessions[1].variant, "DEFAULT")

        usage = colab_runner.parse_usage(
            "Current balance: 995.69 compute units\nUsage rate: 2.33/hr\nActive assignments: 1\n"
        )
        self.assertAlmostEqual(usage.balance, 995.69)
        self.assertAlmostEqual(usage.rate_hourly, 2.33)
        self.assertEqual(usage.active_assignments, 1)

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
                "comfy_kit.cloud.colab_runner._stream_process",
                side_effect=[(1, "RuntimeError: Connection was lost.\n"), (0, "COMFYUI_READY\n")],
            ) as mock_stream,
            mock.patch("comfy_kit.cloud.colab_runner.get_session_status", return_value="Status: IDLE"),
            mock.patch("comfy_kit.cloud.colab_runner.restart_kernel") as mock_rk,
            mock.patch("comfy_kit.cloud.colab_runner.time.sleep"),
        ):
            rc, out = colab_runner.exec_script("comfy-l4", "print('ok')", max_retries=1, stream=True)
            self.assertEqual(rc, 0)
            self.assertIn("COMFYUI_READY", out)
            self.assertEqual(mock_stream.call_count, 2)
            self.assertEqual(mock_rk.call_count, 1)

        # Transient ReadTimeout with rc != 0 retries, whereas rc == 0 containing marker text never retries.
        with (
            mock.patch("comfy_kit.cloud.colab_runner.find_colab_exe", return_value="colab.exe"),
            mock.patch(
                "comfy_kit.cloud.colab_runner._stream_process",
                side_effect=[(1, "ReadTimeout: Read timed out."), (0, "ConnectionError handled cleanly\n")],
            ) as mock_sub,
            mock.patch("comfy_kit.cloud.colab_runner.time.sleep"),
        ):
            rc, out = colab_runner.exec_script("comfy-l4", "print('ok')", max_retries=2, stream=False)
            self.assertEqual(rc, 0)
            self.assertIn("ConnectionError handled cleanly", out)
            self.assertEqual(mock_sub.call_count, 2)

    def test_stream_process_kills_hung_tree_on_ws_loss(self) -> None:
        fake_proc = mock.MagicMock()
        fake_proc.stdout = iter(["line1\n", "RuntimeError: Connection was lost.\n"])
        fake_proc.wait.side_effect = [subprocess.TimeoutExpired(["colab.exe"], 2.0), 1]
        with (
            mock.patch("comfy_kit.cloud.colab_runner.find_colab_exe", return_value="colab.exe"),
            mock.patch("comfy_kit.cloud.colab_runner.subprocess.Popen", return_value=fake_proc),
            mock.patch("comfy_kit.cloud.colab_runner.stop_child") as mock_kill,
        ):
            rc, out = colab_runner.exec_script("comfy-l4", "print('ok')", max_retries=0, stream=False)
        self.assertEqual(rc, 1)
        self.assertIn("RuntimeError: Connection was lost.", out)
        self.assertEqual(mock_kill.call_count, 1)

    def test_transient_capture_and_upload_retries(self) -> None:
        self.assertTrue(colab_runner.is_transient_transport_error("SSLEOFError(8, UNEXPECTED_EOF_WHILE_READING)"))
        self.assertFalse(colab_runner.is_transient_transport_error("FileNotFoundError: missing"))

        sample_sess = "[comfy-l4] ep | Hardware: L4 | Shape: S | Variant: GPU\n"
        with (
            mock.patch("comfy_kit.cloud.colab_runner.find_colab_exe", return_value="colab.exe"),
            mock.patch(
                "comfy_kit.cloud.colab_runner.subprocess.run",
                side_effect=[
                    subprocess.CompletedProcess(["colab.exe"], 1, "", "SSLError: UNEXPECTED_EOF_WHILE_READING"),
                    subprocess.CompletedProcess(["colab.exe"], 0, sample_sess, ""),
                ],
            ) as mock_run,
            mock.patch("comfy_kit.cloud.colab_runner.time.sleep"),
        ):
            sessions = colab_runner.list_sessions()
            self.assertEqual(len(sessions), 1)
            self.assertEqual(mock_run.call_count, 2)

        with (
            mock.patch("comfy_kit.cloud.colab_runner.find_colab_exe", return_value="colab.exe"),
            mock.patch(
                "comfy_kit.cloud.colab_runner.subprocess.run",
                return_value=subprocess.CompletedProcess(["colab.exe"], 1, "", "InvalidSessionError"),
            ) as mock_fail,
            mock.patch("comfy_kit.cloud.colab_runner.time.sleep"),
        ):
            with self.assertRaises(colab_runner.ColabCliError):
                colab_runner.list_sessions()
            self.assertEqual(mock_fail.call_count, 1)

        with tempfile.TemporaryDirectory() as tmp:
            sample_file = pathlib.Path(tmp) / "payload.bin"
            sample_file.write_bytes(b"abc")
            with (
                mock.patch("comfy_kit.cloud.colab_runner.find_colab_exe", return_value="colab.exe"),
                mock.patch(
                    "comfy_kit.cloud.colab_runner.subprocess.run",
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

    def test_sync_live_upload_and_fallbacks(self) -> None:
        cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
        fake_stats: LiveSyncResult = {
            "archive_mb": 0.01,
            "workflows": [],
            "prompt_ide_files": 1,
            "fineknobs": False,
            "transport": "",
            "restarted": False,
        }

        # Single-part upload path
        with (
            mock.patch("comfy_kit.cloud.syncer.build_sync_tar_gz", return_value=(b"tarbytes", fake_stats.copy())),
            mock.patch("comfy_kit.cloud.syncer.upload_file") as mock_up,
            mock.patch("comfy_kit.cloud.syncer.exec_script", return_value=(0, "LIVE_SYNC_APPLIED\n")) as mock_exec,
        ):
            res = syncer.sync_live(cfg, "comfy-l4")
            self.assertEqual(res["transport"], "upload")
            self.assertEqual(mock_up.call_count, 1)
            self.assertEqual(mock_up.call_args.args[2], "content/_comfy_sync.tar.gz")
            self.assertIn("LIVE_SYNC_APPLIED", mock_exec.call_args.args[1])

        # Multi-part upload path splits payload above _UPLOAD_PART_BYTES and verifies assembly
        with (
            mock.patch("comfy_kit.cloud.syncer._UPLOAD_PART_BYTES", 4),
            mock.patch("comfy_kit.cloud.syncer.build_sync_tar_gz", return_value=(b"0123456789", fake_stats.copy())),
            mock.patch("comfy_kit.cloud.syncer.upload_file") as mock_up_multi,
            mock.patch(
                "comfy_kit.cloud.syncer.exec_script",
                return_value=(0, "LIVE_SYNC_APPLIED\n"),
            ) as mock_exec_multi,
        ):
            res_multi = syncer.sync_live(cfg, "comfy-l4")
            self.assertEqual(res_multi["transport"], "upload")
            self.assertEqual(mock_up_multi.call_count, 3)
            uploaded_remotes = [c.args[2] for c in mock_up_multi.call_args_list]
            self.assertEqual(
                uploaded_remotes,
                ["content/_comfy_sync.part000", "content/_comfy_sync.part001", "content/_comfy_sync.part002"],
            )
            remote_code = mock_exec_multi.call_args.args[1]
            self.assertIn("/content/_comfy_sync.part000", remote_code)
            self.assertIn("needs_assemble", remote_code)

        # Fallback: upload fails -> ssh succeeds; then upload + ssh fail -> exec succeeds
        with (
            mock.patch("comfy_kit.cloud.syncer.build_sync_tar_gz", return_value=(b"abc", fake_stats.copy())),
            mock.patch("comfy_kit.cloud.syncer.upload_file", side_effect=colab_runner.ColabCliError("upload 413")),
            mock.patch("comfy_kit.cloud.syncer.ensure_ssh_key", return_value=pathlib.Path("k")),
            mock.patch(
                "comfy_kit.cloud.syncer.ssh_run",
                return_value=subprocess.CompletedProcess(["ssh"], 0, b"LIVE_SYNC_APPLIED\n", b""),
            ),
        ):
            self.assertEqual(syncer.sync_live(cfg, "comfy-l4")["transport"], "ssh")

        with (
            mock.patch("comfy_kit.cloud.syncer.build_sync_tar_gz", return_value=(b"abc", fake_stats.copy())),
            mock.patch("comfy_kit.cloud.syncer.upload_file", side_effect=colab_runner.ColabCliError("upload 413")),
            mock.patch("comfy_kit.cloud.syncer.ensure_ssh_key", return_value=pathlib.Path("k")),
            mock.patch(
                "comfy_kit.cloud.syncer.ssh_run",
                return_value=subprocess.CompletedProcess(["ssh"], 255, b"", b"kex_exchange_identification"),
            ),
            mock.patch("comfy_kit.cloud.syncer.exec_script", return_value=(0, "LIVE_SYNC_APPLIED\n")),
        ):
            self.assertEqual(syncer.sync_live(cfg, "comfy-l4")["transport"], "exec")

    def test_collect_prompt_ide_and_ssh_cmd(self) -> None:
        cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
        files = bundled_nodes.bundled_node_files(cfg)[bundled_nodes.PROMPT_IDE]
        self.assertGreater(len(files), 10)
        rels = [rel for _, rel in files]
        self.assertIn("__init__.py", rels)
        self.assertIn("web/prompt-ide.js", rels)
        forbidden = {"__pycache__", "node_modules", "frontend", "fixtures", "tests", "dist", "venv", "user", ".cache"}
        for _, rel in files:
            self.assertEqual(set(pathlib.Path(rel).parts) & forbidden, set(), f"Forbidden path leaked: {rel}")
            self.assertFalse(rel.endswith((".pyc", ".pyo")), f"Bytecode leaked: {rel}")

        cmd = ssh_tunnel.build_ssh_cmd(
            r"C:\Users\Arsvine\.local\bin\colab.exe",
            "comfy-l4",
            pathlib.Path(r"C:\Users\Arsvine\.ssh\colab_ed25519"),
            8188,
            8188,
            connect_timeout=cfg.colab.ssh_connect_timeout,
        )
        joined = " ".join(cmd)
        self.assertIn("IdentitiesOnly=yes", joined)
        self.assertIn("BatchMode=yes", joined)
        self.assertIn("ExitOnForwardFailure=yes", joined)
        self.assertIn("8188:127.0.0.1:8188", joined)
        self.assertIn("root@colab-runtime", joined)

    def test_tunnel_allows_a_slow_proxy_handshake(self) -> None:
        key = pathlib.Path("test-key")
        with (
            mock.patch.object(ssh_tunnel, "find_colab_exe", return_value="colab"),
            mock.patch.object(ssh_tunnel, "ensure_ssh_key"),
            mock.patch.object(ssh_tunnel, "check_ssh_key_unencrypted", return_value=True),
            mock.patch.object(ssh_tunnel, "is_port_open", side_effect=[False, False, True]),
            mock.patch.object(ssh_tunnel.time, "monotonic", side_effect=[0.0, 0.0, 35.0]),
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

    def test_active_tunnel_closes_on_ctrl_c_even_with_reconnect(self) -> None:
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
            self.assertEqual(
                ssh_tunnel.run_tunnel(
                    "test",
                    pathlib.Path("test-key"),
                    8194,
                    8197,
                    connect_timeout=90,
                    startup_timeout=120,
                    reconnect=True,
                ),
                0,
            )
            stop.assert_called_once_with(spawn.return_value)
            spawn.assert_called_once()

    def test_plugin_only_cloud_archive_matches_kit_runtime(self) -> None:
        cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
        raw, stats = syncer.build_sync_tar_gz(cfg, plugins_only=True)
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as archive:
            actual = set(archive.getnames())
        expected = {
            f"local_custom_nodes/{name}/{relative}"
            for name, files in bundled_nodes.bundled_node_files(cfg).items()
            for _, relative in files
        }
        self.assertEqual(actual, expected)
        self.assertEqual(stats["workflows"], [])

    def test_verifier_and_cli_parsers(self) -> None:
        cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
        stats: dict[str, object] = {
            "system": {"comfyui_version": "0.46.0", "python_version": "3.13", "pytorch_version": "2.14.1"},
            "devices": [{"name": "cuda:0 NVIDIA RTX 5070 Ti", "vram_total": 16 * 1024**3}],
        }
        object_info: dict[str, object] = {n: {"input": {"required": {}}} for n in cfg.verify.required_nodes}
        grouped_models: dict[str, dict[str, object]] = {}
        for key, vals in cfg.verify.required_models.items():
            node_name, field_name = key.split(".", 1)
            grouped_models.setdefault(node_name, {})[field_name] = [list(vals), {}]
        for node_name, req_map in grouped_models.items():
            object_info[node_name] = {"input": {"required": req_map}}
        res = verifier.check_object_info(cfg, stats, object_info, cfg.verify.workflows)
        self.assertTrue(res.ok)
        self.assertEqual(res.lora_count, 2)

        kit_parser = cli.build_kit_parser()
        for argv in (
            ["setup", "--cuda", "cu130", "--hf-mirror", "--group", "core"],
            ["update", "--skip-models"],
            ["start", "--port", "8188", "--open"],
            ["verify", "--json"],
            ["doctor", "--json"],
            ["models", "verify", "--sha256", "--json"],
            ["models", "sync", "--hf-mirror", "--skip-release"],
            ["models", "import", "."],
            ["release", "publish", "--dry-run"],
            ["release", "status", "--json"],
            ["sync-from-local"],
            ["cloud", "status", "--json"],
        ):
            ns = kit_parser.parse_args(argv)
            self.assertEqual(ns.command, argv[0])

        cloud_parser = cli.build_cloud_parser()
        for argv in (
            ["up", "--gpu", "L4"],
            ["up", "--share"],
            ["share", "-s", "comfy-l4"],
            ["status", "--json"],
            ["down", "--all"],
            ["doctor"],
        ):
            ns = cloud_parser.parse_args(argv)
            self.assertEqual(ns.cloud_command, argv[0])

    def test_parse_untracked_session(self) -> None:
        sessions = colab_runner.parse_sessions(
            "[?] gpu-l4-s-ass1a1-clcb1egsuh9m | Hardware: L4 | Shape: Standard | Variant: GPU\n"
            "[comfy-l4] ep | Hardware: L4 | Shape: S | Variant: GPU\n"
        )
        self.assertEqual(sessions[0].name, "?")
        self.assertFalse(sessions[0].is_tracked)
        self.assertTrue(sessions[1].is_tracked)

    def test_tunnel_selects_a_browser_runtime_without_a_local_name(self) -> None:
        cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
        browser = colab_runner.SessionInfo("?", "gpu-l4-browser", "L4", "Standard", "GPU")
        other = colab_runner.SessionInfo("?", "gpu-l4-other", "L4", "Standard", "GPU")
        with (
            mock.patch.object(cli_cloud, "list_sessions", side_effect=[[browser], [other, browser], [other, browser]]),
            mock.patch.object(cli_cloud, "track_session", return_value=browser.endpoint) as track,
            mock.patch.object(cli_cloud, "run_tunnel", return_value=0) as tunnel,
        ):
            self.assertEqual(cli_cloud.cmd_tunnel(cfg, argparse.Namespace()), 0)
            self.assertEqual(cli_cloud.cmd_tunnel(cfg, argparse.Namespace(session=browser.endpoint)), 0)
            with self.assertRaisesRegex(colab_runner.ColabCliError, browser.endpoint):
                cli_cloud.cmd_tunnel(cfg, argparse.Namespace())
            self.assertEqual(track.call_args_list, [mock.call(browser), mock.call(browser)])
            self.assertEqual(tunnel.call_count, 2)
            self.assertEqual(tunnel.call_args.kwargs["session"], browser.endpoint)

    def test_stop_session_info_untracked_goes_straight_to_unassign(self) -> None:
        untracked = colab_runner.SessionInfo("?", "ep-1", "L4", "Standard", "GPU")
        with (
            mock.patch("comfy_kit.cloud.colab_runner.stop_session") as mock_cli_stop,
            mock.patch("comfy_kit.cloud.colab_runner.unassign_endpoint") as mock_unassign,
            mock.patch("comfy_kit.cloud.colab_runner.wait_until_gone", return_value=True),
        ):
            colab_runner.stop_session_info(untracked)
        mock_cli_stop.assert_not_called()
        mock_unassign.assert_called_once_with("ep-1")

    def test_stop_session_info_tracked_falls_back_to_unassign(self) -> None:
        tracked = colab_runner.SessionInfo("comfy-l4", "ep-2", "L4", "Standard", "GPU")
        with (
            mock.patch("comfy_kit.cloud.colab_runner.stop_session") as mock_cli_stop,
            mock.patch("comfy_kit.cloud.colab_runner.unassign_endpoint") as mock_unassign,
            mock.patch("comfy_kit.cloud.colab_runner.wait_until_gone", side_effect=[False, True]) as mock_wait,
        ):
            colab_runner.stop_session_info(tracked)
        mock_cli_stop.assert_called_once_with("comfy-l4")
        mock_unassign.assert_called_once_with("ep-2")
        self.assertEqual(mock_wait.call_count, 2)

    def test_stop_session_info_survives_colab_stop_error(self) -> None:
        tracked = colab_runner.SessionInfo("comfy-l4", "ep-4", "L4", "Standard", "GPU")
        with (
            mock.patch(
                "comfy_kit.cloud.colab_runner.stop_session",
                side_effect=colab_runner.ColabCliError("colab stop exploded"),
            ),
            mock.patch("comfy_kit.cloud.colab_runner.unassign_endpoint") as mock_unassign,
            mock.patch("comfy_kit.cloud.colab_runner.wait_until_gone", side_effect=[False, True]),
        ):
            colab_runner.stop_session_info(tracked)
        mock_unassign.assert_called_once_with("ep-4")

    def test_stop_session_info_raises_when_session_survives(self) -> None:
        untracked = colab_runner.SessionInfo("?", "ep-3", "L4", "Standard", "GPU")
        with (
            mock.patch("comfy_kit.cloud.colab_runner.unassign_endpoint"),
            mock.patch("comfy_kit.cloud.colab_runner.wait_until_gone", return_value=False),
            self.assertRaises(colab_runner.ColabCliError),
        ):
            colab_runner.stop_session_info(untracked)

    def test_unassign_endpoint_retries_with_body_on_411(self) -> None:
        calls: list[tuple[str, str, object, dict[str, object]]] = []

        class _FakeResp:
            token = "tok123"

        class _FakeClient:
            colab_domain = "https://colab.research.google.com"

            def __init__(self, env: object, creds: object) -> None:
                pass

            def unassign(self, endpoint: str) -> None:
                raise RuntimeError("Failed to issue request POST ...: Length Required")

            def _issue_request(
                self, url: str, method: str = "GET", headers: object = None, schema: object = None, **kwargs: object
            ) -> object:
                calls.append((url, method, headers, kwargs))
                if method == "GET":
                    return _FakeResp()
                return None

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
            colab_runner.unassign_endpoint("gpu-l4-s-x")

        url = "https://colab.research.google.com/tun/m/unassign/gpu-l4-s-x"
        self.assertEqual(
            calls, [(url, "GET", None, {}), (url, "POST", {"X-Goog-Colab-Token": "tok123"}, {"data": b"{}"})]
        )

    def test_stop_only_matching_kit_tunnel(self) -> None:
        def ssh(port: int, session: str) -> mock.Mock:
            proc = mock.Mock()
            proc.name.return_value = "ssh"
            proc.cmdline.return_value = [
                "ssh",
                "-L",
                f"{port}:127.0.0.1:8188",
                "-o",
                f"ProxyCommand=colab ssh --proxy-mode -s {session} --identity key",
                "root@colab-runtime",
            ]
            return proc

        active = ssh(9191, "first")
        processes = [active, ssh(9191, "second"), ssh(19191, "first")]
        with (
            mock.patch.object(ssh_tunnel.psutil, "process_iter", return_value=processes),
            mock.patch.object(ssh_tunnel, "stop_process_tree") as stop,
        ):
            self.assertEqual(ssh_tunnel.stop_local_tunnels(9191, "first"), 1)
            stop.assert_called_once_with(active)

    def test_cmd_down_untracked_session(self) -> None:
        cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
        untracked = colab_runner.SessionInfo("?", "gpu-l4-s-x", "L4", "Standard", "GPU")
        usage = colab_runner.UsageInfo(balance=980.0, rate_hourly=0.0, active_assignments=0)
        args = argparse.Namespace(session=None, all=False, port=None)
        with (
            mock.patch("comfy_kit.cloud.cli_cloud.list_sessions", side_effect=[[untracked], []]),
            mock.patch("comfy_kit.cloud.cli_cloud.stop_session_info") as mock_stop,
            mock.patch("comfy_kit.cloud.cli_cloud.get_usage", return_value=usage),
            mock.patch("comfy_kit.cloud.cli_cloud.stop_local_tunnels", return_value=0),
        ):
            rc = cli_cloud.cmd_down(cfg, args)
        self.assertEqual(rc, 0)
        mock_stop.assert_called_once_with(untracked)

    def test_share_url_extraction_and_script(self) -> None:
        log = (
            "2026-11-30T00:00:00Z INF +---+\n2026-11-30T00:00:00Z INF |  https://brave-otter-42.trycloudflare.com  |\n"
        )
        self.assertEqual(share.extract_share_url(log), "https://brave-otter-42.trycloudflare.com")
        self.assertIsNone(share.extract_share_url("no url here"))
        self.assertIsNone(share.extract_share_url(""))

        script = share.build_share_script(8188)
        self.assertIn("PORT = 8188", script)
        self.assertIn("cloudflared", script)
        self.assertIn("SHARE_URL=", script)
        # The rendered script must be valid Python (it runs via `colab exec`).
        compile(script, "<share-script>", "exec")

    def test_cmd_share_prints_url(self) -> None:
        cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
        tracked = colab_runner.SessionInfo("comfy-l4", "ep-9", "L4", "Standard", "GPU")
        args = argparse.Namespace(session=None, remote_port=None)
        out = io.StringIO()
        with (
            mock.patch("comfy_kit.cloud.cli_cloud.list_sessions", return_value=[tracked]),
            mock.patch(
                "comfy_kit.cloud.cli_cloud.start_share_tunnel",
                return_value="https://brave-otter-42.trycloudflare.com",
            ) as mock_share,
            contextlib.redirect_stdout(out),
        ):
            rc = cli_cloud.cmd_share(cfg, args)
        self.assertEqual(rc, 0)
        mock_share.assert_called_once_with("comfy-l4", cfg.colab.remote_port)
        self.assertIn("https://brave-otter-42.trycloudflare.com", out.getvalue())

    def test_cmd_share_rejects_untracked_session(self) -> None:
        cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
        untracked = colab_runner.SessionInfo("?", "ep-10", "L4", "Standard", "GPU")
        args = argparse.Namespace(session=None, remote_port=None)
        with (
            mock.patch("comfy_kit.cloud.cli_cloud.list_sessions", return_value=[untracked]),
            mock.patch("comfy_kit.cloud.cli_cloud.start_share_tunnel") as mock_share,
        ):
            rc = cli_cloud.cmd_share(cfg, args)
        self.assertEqual(rc, 1)
        mock_share.assert_not_called()

    def test_cmd_up_passes_share_flag(self) -> None:
        cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
        args = argparse.Namespace(
            gpu=None,
            session=None,
            port=None,
            no_tunnel=True,
            ephemeral=False,
            no_nvme=False,
            no_persist_ide=False,
            open=False,
            share=True,
            fallback=None,
        )
        with (
            mock.patch("comfy_kit.cloud.cli_cloud.list_sessions", return_value=[]),
            mock.patch("comfy_kit.cloud.cli_cloud.create_session") as mock_create,
            mock.patch("comfy_kit.cloud.cli_cloud.deploy_and_tunnel", return_value=0) as mock_deploy,
        ):
            rc = cli_cloud.cmd_up(cfg, args)
        self.assertEqual(rc, 0)
        mock_create.assert_called_once()
        self.assertTrue(mock_deploy.call_args.kwargs["share"])
        self.assertEqual(mock_deploy.call_args.args[1], cfg.colab.session)

    def test_cmd_down_failure_returns_nonzero(self) -> None:
        cfg = manifest.load_kit_config(REPO_ROOT / "manifest.toml", REPO_ROOT / "local.toml.example")
        untracked = colab_runner.SessionInfo("?", "gpu-l4-s-x", "L4", "Standard", "GPU")
        usage = colab_runner.UsageInfo(balance=980.0, rate_hourly=2.33, active_assignments=1)
        args = argparse.Namespace(session=None, all=False, port=None)
        with (
            mock.patch("comfy_kit.cloud.cli_cloud.list_sessions", side_effect=[[untracked], [untracked]]),
            mock.patch(
                "comfy_kit.cloud.cli_cloud.stop_session_info",
                side_effect=colab_runner.ColabCliError("still active"),
            ),
            mock.patch("comfy_kit.cloud.cli_cloud.get_usage", return_value=usage),
            mock.patch("comfy_kit.cloud.cli_cloud.stop_local_tunnels", return_value=0),
        ):
            rc = cli_cloud.cmd_down(cfg, args)
        self.assertEqual(rc, 1)


if __name__ == "__main__":
    unittest.main()
