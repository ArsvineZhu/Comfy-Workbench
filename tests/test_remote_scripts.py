"""Unit tests for Colab remote setup, startup linking, and Hugging Face model fetcher."""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import pathlib
import subprocess
import tempfile
import unittest
from http.server import BaseHTTPRequestHandler
from unittest import mock

from comfy_kit.cloud.remote import fetch_hf_models, link_and_start
from comfy_kit.cloud.remote import setup as remote_setup
from helpers import start_http_server, stop_http_server


class RemoteScriptsTests(unittest.TestCase):
    def test_remote_setup_fresh_and_existing_repo_fetch(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            drive = root / "drive"
            comfy = root / "ComfyUI"
            nvme_models = root / "models_nvme"
            (drive / "models").mkdir(parents=True)
            (drive / "local_custom_nodes/ComfyUI-Prompt-IDE").mkdir(parents=True)
            (drive / "local_custom_nodes/ComfyUI-Prompt-IDE/__init__.py").write_text("# ide", encoding="utf-8")

            recorded_runs: list[list[str]] = []

            def _fake_run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
                _ = kwargs
                recorded_runs.append(list(cmd))
                if cmd[:2] == ["git", "clone"]:
                    target = pathlib.Path(cmd[-1])
                    (target / ".git").mkdir(parents=True, exist_ok=True)
                    if target == comfy:
                        (target / "requirements.txt").write_text("torch\n", encoding="utf-8")
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            cfg = {
                "drive_root": str(drive),
                "remote_comfy_root": str(comfy),
                "remote_nvme_models": str(nvme_models),
                "pin_commits": True,
                "comfyui_repo": "https://example.com/ComfyUI.git",
                "comfyui_commit": "abc123",
                "custom_nodes": [
                    {"name": "NodeA", "repo": "https://example.com/NodeA.git", "commit": "111", "recursive": False}
                ],
                "bundled_nodes": ["ComfyUI-Prompt-IDE"],
                "node_pip_deps": ["kornia"],
                "stager_script": "# stager",
                "stage_profile": "cunnylite",
                "stage_source": "auto",
                "stage_models": [{"id": "wai", "rel": "checkpoints/wai.safetensors", "bytes": 10}],
            }
            with (
                mock.patch.object(remote_setup, "_load_cfg", return_value=cfg),
                mock.patch.object(remote_setup.subprocess, "run", side_effect=_fake_run),
                mock.patch.object(remote_setup.subprocess, "check_output", return_value="deadbeef\n"),
                mock.patch.object(remote_setup.subprocess, "Popen") as popen_mock,
                mock.patch.object(remote_setup.shutil, "which", return_value="/usr/local/bin/uv"),
            ):
                self.assertEqual(remote_setup.main(), 0)
            self.assertTrue((comfy / "custom_nodes/ComfyUI-Prompt-IDE/__init__.py").is_file())
            self.assertEqual(popen_mock.call_count, 1)
            self.assertTrue(any("--skeleton-only" in c for c in recorded_runs))
            self.assertTrue(any("--filter=blob:none" in c for c in recorded_runs if c[:2] == ["git", "clone"]))
            install_cmds = [c for c in recorded_runs if "pip" in c and "install" in c]
            self.assertEqual(len(install_cmds), 1)
            self.assertEqual(install_cmds[0][:3], ["/usr/local/bin/uv", "pip", "install"])
            self.assertIn("kornia", install_cmds[0])
            self.assertIn(str(comfy / "requirements.txt"), install_cmds[0])

            # Re-running remote_setup.main() on existing .git dirs must fetch before checkout.
            recorded_runs.clear()
            with (
                mock.patch.object(remote_setup, "_load_cfg", return_value=cfg),
                mock.patch.object(remote_setup.subprocess, "run", side_effect=_fake_run),
                mock.patch.object(remote_setup.subprocess, "check_output", return_value="deadbeef\n"),
                mock.patch.object(remote_setup.subprocess, "Popen"),
                mock.patch.object(remote_setup.shutil, "which", return_value="/usr/local/bin/uv"),
            ):
                self.assertEqual(remote_setup.main(), 0)
            self.assertIn(["git", "-C", str(comfy), "fetch", "-q", "--tags"], recorded_runs)
            self.assertIn(["git", "-C", str(comfy), "checkout", "-q", "abc123"], recorded_runs)

    def test_remote_setup_clears_stale_non_git_comfy_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            drive = root / "drive"
            comfy = root / "ComfyUI"
            (drive / "models").mkdir(parents=True)
            (drive / "local_custom_nodes/ComfyUI-Prompt-IDE").mkdir(parents=True)
            (drive / "local_custom_nodes/ComfyUI-Prompt-IDE/__init__.py").write_text(
                "# ide-from-drive", encoding="utf-8"
            )

            # Simulate prior live sync writing into /content/ComfyUI before git clone ever ran.
            (comfy / "custom_nodes/ComfyUI-Prompt-IDE").mkdir(parents=True)
            (comfy / "custom_nodes/ComfyUI-Prompt-IDE/__init__.py").write_text("# stale", encoding="utf-8")

            def _fake_run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
                _ = kwargs
                if cmd[:2] == ["git", "clone"]:
                    target = pathlib.Path(cmd[-1])
                    if target.exists() and any(target.iterdir()):
                        raise subprocess.CalledProcessError(128, cmd)
                    (target / ".git").mkdir(parents=True, exist_ok=True)
                    if target == comfy:
                        (target / "requirements.txt").write_text("torch\n", encoding="utf-8")
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            cfg: dict[str, object] = {
                "drive_root": str(drive),
                "remote_comfy_root": str(comfy),
                "remote_nvme_models": str(root / "models_nvme"),
                "pin_commits": True,
                "comfyui_repo": "https://example.com/ComfyUI.git",
                "comfyui_commit": "abc123",
                "custom_nodes": [],
                "bundled_nodes": ["ComfyUI-Prompt-IDE"],
                "node_pip_deps": [],
                "stager_script": "",
            }
            with (
                mock.patch.object(remote_setup, "_load_cfg", return_value=cfg),
                mock.patch.object(remote_setup.subprocess, "run", side_effect=_fake_run),
                mock.patch.object(remote_setup.subprocess, "check_output", return_value="deadbeef\n"),
                mock.patch.object(remote_setup.shutil, "which", return_value="/usr/local/bin/uv"),
            ):
                self.assertEqual(remote_setup.main(), 0)
            self.assertTrue((comfy / ".git").is_dir())
            self.assertEqual(
                (comfy / "custom_nodes/ComfyUI-Prompt-IDE/__init__.py").read_text(encoding="utf-8"),
                "# ide-from-drive",
            )

    def test_link_and_start_wait_loop_and_stager_lock_guard(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            drive = root / "drive"
            comfy = root / "comfy"
            drive.mkdir()
            comfy.mkdir()
            (comfy / "main.py").touch()
            cfg: dict[str, object] = {
                "drive_root": str(drive),
                "remote_comfy_root": str(comfy),
                "remote_nvme_models": str(root / "models"),
                "remote_port": 8197,
                "stage_profile": "none",
                "stager_script": "",
                "restart_comfyui": False,
            }

            with (
                mock.patch.object(link_and_start, "_load_cfg", return_value=cfg),
                mock.patch.object(link_and_start, "link_dir"),
                mock.patch.object(
                    link_and_start, "check_stats", return_value={"devices": [{"name": "NVIDIA L4"}]}
                ) as stats,
                mock.patch.object(link_and_start, "stop_existing_comfy") as stop,
                mock.patch.object(link_and_start.subprocess, "Popen") as spawn,
                contextlib.redirect_stdout(io.StringIO()) as stdout,
            ):
                self.assertEqual(link_and_start.main(), 0)
            self.assertIn("COMFYUI_READY", stdout.getvalue())
            stats.assert_called_once_with(8197)
            stop.assert_not_called()
            spawn.assert_not_called()

            # Startup wait loop sleeps when check_stats returns None or raises JSONDecodeError.
            with (
                mock.patch.object(link_and_start, "_load_cfg", return_value=cfg),
                mock.patch.object(link_and_start, "link_dir"),
                mock.patch.object(
                    link_and_start,
                    "check_stats",
                    side_effect=[OSError("booting"), None, json.JSONDecodeError("bad", "{", 1), {"devices": []}],
                ),
                mock.patch.object(link_and_start.subprocess, "Popen") as spawn,
                mock.patch.object(link_and_start.time, "sleep") as sleep_mock,
            ):
                spawn.return_value.poll.return_value = None
                spawn.return_value.pid = 42
                self.assertEqual(link_and_start.main(), 0)
            self.assertGreaterEqual(sleep_mock.call_count, 2)

            # Without stager_script in payload, link_and_start reuses active or on-disk stager files.
            with (
                mock.patch.object(link_and_start, "_load_cfg", return_value=cfg),
                mock.patch.object(link_and_start, "link_dir") as link_mock,
                mock.patch.object(link_and_start, "check_stats", return_value={"devices": []}),
                mock.patch.object(link_and_start, "_is_stager_active", return_value=True),
                mock.patch.object(link_and_start.subprocess, "run") as run_mock,
                mock.patch.object(link_and_start.subprocess, "Popen") as popen_mock,
            ):
                self.assertEqual(link_and_start.main(), 0)
            run_mock.assert_not_called()
            popen_mock.assert_not_called()
            self.assertEqual(link_mock.call_args_list[0].args, (root / "models", comfy / "models"))

            (root / "_nvme_stager.py").write_text("# existing stager", encoding="utf-8")
            (root / "_nvme_stager_cfg.json").write_text(
                json.dumps({"stage_profile": "cunnylite", "stage_models": [{"id": "wai"}]}),
                encoding="utf-8",
            )
            with (
                mock.patch.object(link_and_start, "_load_cfg", return_value=cfg),
                mock.patch.object(link_and_start, "link_dir"),
                mock.patch.object(link_and_start, "check_stats", return_value={"devices": []}),
                mock.patch.object(link_and_start, "_is_stager_active", return_value=False),
                mock.patch.object(link_and_start.subprocess, "run") as run_mock,
                mock.patch.object(link_and_start.subprocess, "Popen") as popen_mock,
            ):
                self.assertEqual(link_and_start.main(), 0)
            self.assertEqual(run_mock.call_count, 1)
            self.assertEqual(popen_mock.call_count, 1)

    def test_fetch_hf_models_cross_host_auth_strip_and_dynamic_lists(self) -> None:
        payload = b"hf-model-content" * 8
        digest = hashlib.sha256(payload).hexdigest()
        saw_cdn_auth: list[str] = []

        class CdnHandler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                if auth := self.headers.get("Authorization"):
                    saw_cdn_auth.append(auth)
                    self.send_error(403, "Unexpected auth")
                    return
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, format: str, *args: object) -> None:
                _ = (format, args)

        cdn_srv, cdn_thread, cdn_base = start_http_server(CdnHandler)

        class HubHandler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                if self.headers.get("Authorization") != "Bearer hf_tok":
                    self.send_error(401, "Missing token")
                    return
                self.send_response(302)
                self.send_header("Location", f"{cdn_base}/file.safetensors")
                self.end_headers()

            def log_message(self, format: str, *args: object) -> None:
                _ = (format, args)

        hub_srv, hub_thread, hub_base = start_http_server(HubHandler)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                drive = pathlib.Path(tmp) / "drive"
                drive.mkdir()
                (drive / "workflows").mkdir()
                (drive / "workflows/custom.json").write_text("{}", encoding="utf-8")
                cfg: dict[str, object] = {
                    "drive_root": str(drive),
                    "tmp_dir": str(pathlib.Path(tmp) / "hf_tmp"),
                    "hf_models": [
                        {
                            "id": "m1",
                            "dest": "models/custom_dir",
                            "save_as": "m1.safetensors",
                            "url": f"{hub_base}/m1.safetensors",
                            "bytes": len(payload),
                            "sha256": digest,
                        }
                    ],
                    "drive_subdirs": ["models/custom_dir", "workflows"],
                    "required_check_paths": ["models/custom_dir/m1.safetensors", "workflows/custom.json"],
                }
                with (
                    mock.patch.object(fetch_hf_models, "_load_cfg", return_value=cfg),
                    mock.patch.dict("os.environ", {"HF_TOKEN": "hf_tok"}),
                    contextlib.redirect_stdout(io.StringIO()) as out,
                ):
                    rc = fetch_hf_models.main()
                self.assertEqual(rc, 0)
                self.assertEqual(saw_cdn_auth, [])
                self.assertTrue((drive / "models/custom_dir/m1.safetensors").is_file())
                self.assertIn("ALL_ASSETS_READY", out.getvalue())
        finally:
            stop_http_server(hub_srv, hub_thread)
            stop_http_server(cdn_srv, cdn_thread)


if __name__ == "__main__":
    unittest.main()
