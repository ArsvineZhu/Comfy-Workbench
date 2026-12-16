from __future__ import annotations

import ast
import base64
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import cast
from unittest import mock

from workbench_worker.colab import kernel, remote_io, runner, sdk_adapter
from workbench_worker.colab_worker import build_colab_server

_WORKER_PKG = Path(__file__).resolve().parent.parent / "workbench_worker"
_FORBIDDEN_IMPORTS = frozenset({"sqlite3", "http.server", "fastapi", "starlette"})


def _try_extract_injected_cfg(script_text: str) -> dict[str, object] | None:
    if (m := re.search(r'_CFG_B64 = "([A-Za-z0-9+/=]+)"', script_text)) is None:
        return None
    decoded = json.loads(base64.b64decode(m.group(1)).decode("utf-8"))
    assert isinstance(decoded, dict)
    return {str(k): v for k, v in cast("dict[object, object]", decoded).items()}


def _extract_injected_cfg(script_text: str) -> dict[str, object]:
    if (cfg := _try_extract_injected_cfg(script_text)) is not None:
        return cfg
    raise AssertionError("Missing injected _CFG_B64 in generated remote script")


class ColabWorkerTests(unittest.TestCase):
    def test_worker_package_has_zero_forbidden_imports(self) -> None:
        with self.subTest("test_worker_package_has_zero_forbidden_imports"):
            for py_file in _WORKER_PKG.rglob("*.py"):
                tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
                for node in ast.walk(tree):
                    if isinstance(node, ast.Import):
                        for alias in node.names:
                            top = alias.name.split(".", 1)[0]
                            self.assertNotIn(alias.name, _FORBIDDEN_IMPORTS, msg=f"Forbidden import in {py_file}")
                            self.assertNotIn(top, _FORBIDDEN_IMPORTS, msg=f"Forbidden import in {py_file}")
                    elif isinstance(node, ast.ImportFrom) and node.module:
                        top = node.module.split(".", 1)[0]
                        self.assertNotIn(node.module, _FORBIDDEN_IMPORTS, msg=f"Forbidden import in {py_file}")
                        self.assertNotIn(top, _FORBIDDEN_IMPORTS, msg=f"Forbidden import in {py_file}")
        with self.subTest("test_colab_error_taxonomy_and_ansi_traceback"):
            with self.assertRaises(runner.GpuUnavailableError) as gpu_exc:
                runner.classify_create_session_result(1, "HTTP status 503 Service Unavailable", args=["new"], gpu="T4")
            self.assertEqual(gpu_exc.exception.error_code, "GPU_UNAVAILABLE")
            with self.assertRaises(runner.TooManySessionsError) as limit_exc:
                runner.classify_create_session_result(1, "HTTP 412 TooManyAssignments", args=["new"], gpu="L4")
            self.assertEqual(limit_exc.exception.error_code, "TOO_MANY_SESSIONS")
            with self.assertRaises(runner.AssignmentUncertainError) as timeout_exc:
                runner.classify_create_session_result(124, "ReadTimeout", args=["new"], gpu="A100")
            self.assertEqual(timeout_exc.exception.error_code, "ASSIGNMENT_UNCERTAIN")
            with self.assertRaises(runner.AssignmentUncertainError) as ssl_exc:
                runner.classify_create_session_result(
                    1, "SSLEOFError: UNEXPECTED_EOF_WHILE_READING", args=["new"], gpu="L4"
                )
            self.assertEqual(ssl_exc.exception.error_code, "ASSIGNMENT_UNCERTAIN")
            self.assertTrue(
                remote_io.has_remote_traceback("\x1b[31mTraceback (most recent call last)\x1b[0m\nValueError")
            )
            self.assertFalse(remote_io.has_remote_traceback("normal log output"))

    def test_upload_chunked_resumes_and_falls_back_to_ssh(self) -> None:
        uploaded: list[str] = []

        def fake_upload(_s: str, _lp: Path, rp: str) -> None:
            uploaded.append(rp)

        parts, used_ssh = remote_io.upload_chunked_or_ssh(
            "sess",
            b"abcdefghij",
            part_prefix="_ds_test",
            upload_part_bytes=4,
            remote_tmp_path="/content/out.tar.gz",
            existing_parts={"_ds_test.part0000"},
            upload_fn=fake_upload,
        )
        self.assertFalse(used_ssh)
        self.assertEqual(
            parts, ["/content/_ds_test.part0000", "/content/_ds_test.part0001", "/content/_ds_test.part0002"]
        )
        self.assertEqual(uploaded, ["content/_ds_test.part0001", "content/_ds_test.part0002"])

        def fail_upload(_s: str, _lp: Path, _rp: str) -> None:
            raise sdk_adapter.ColabCliError("upload blocked")

        def ok_ssh(
            _s: str, _k: Path, _cmd: str, *, stdin_bytes: bytes | None = None
        ) -> subprocess.CompletedProcess[bytes]:
            self.assertEqual(stdin_bytes, b"payload")
            return subprocess.CompletedProcess(["ssh"], 0, b"", b"")

        ssh_parts, used_ssh2 = remote_io.upload_chunked_or_ssh(
            "sess",
            b"payload",
            part_prefix="_ds_fb",
            upload_part_bytes=4,
            remote_tmp_path="/content/out.tar.gz",
            ssh_key_path=Path("/tmp/key"),
            upload_fn=fail_upload,
            ssh_run_fn=ok_ssh,
        )
        self.assertTrue(used_ssh2)
        self.assertEqual(ssh_parts, [])

    def test_upload_chunked_streams_from_file_path_without_buffering(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / "dataset.tar.gz"
            src.write_bytes(b"0123456789ABCDEF")
            seen_chunks: list[tuple[str, bytes]] = []

            def capture_upload(_s: str, lp: Path, rp: str) -> None:
                seen_chunks.append((rp, lp.read_bytes()))

            parts, used_ssh = remote_io.upload_chunked_or_ssh(
                "sess",
                src,
                part_prefix="_ds_stream",
                upload_part_bytes=6,
                remote_tmp_path="/content/out.tar.gz",
                existing_parts={"_ds_stream.part0001": 6},
                upload_fn=capture_upload,
            )
            self.assertFalse(used_ssh)
            self.assertEqual(
                parts, ["/content/_ds_stream.part0000", "/content/_ds_stream.part0001", "/content/_ds_stream.part0002"]
            )
            self.assertEqual(
                seen_chunks, [("content/_ds_stream.part0000", b"012345"), ("content/_ds_stream.part0002", b"CDEF")]
            )

            def fail_upload(_s: str, _lp: Path, _rp: str) -> None:
                raise sdk_adapter.ColabCliError("upload blocked")

            with mock.patch.object(
                runner, "ssh_run", return_value=subprocess.CompletedProcess(["ssh"], 0, b"", b"")
            ) as ssh_mock:
                ssh_parts, used_ssh2 = remote_io.upload_chunked_or_ssh(
                    "sess",
                    src,
                    part_prefix="_ds_fb_path",
                    upload_part_bytes=6,
                    remote_tmp_path="/content/out.tar.gz",
                    ssh_key_path=root / "id_ed25519",
                    upload_fn=fail_upload,
                )
            self.assertTrue(used_ssh2)
            self.assertEqual(ssh_parts, [])
            ssh_mock.assert_called_once_with(
                "sess",
                root / "id_ed25519",
                (
                    "rm -f /content/_ds_fb_path.part* && "
                    'mkdir -p "$(dirname /content/out.tar.gz)" && cat > /content/out.tar.gz'
                ),
                stdin_path=src,
                timeout=None,
                cancel_event=None,
            )

    def test_run_drivemount_interactive_unblocks_on_cancel(self) -> None:
        cancel = threading.Event()
        real_popen = subprocess.Popen

        def spawn_sleeper(*_args: object, **_kwargs: object) -> subprocess.Popen[bytes]:
            return real_popen(
                [sys.executable, "-c", "import time; time.sleep(30)"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                bufsize=0,
            )

        timer = threading.Timer(0.15, cancel.set)
        timer.start()
        started = time.monotonic()
        try:
            with (
                mock.patch.object(sdk_adapter.subprocess, "Popen", side_effect=spawn_sleeper),
                self.assertRaises(sdk_adapter.ColabCliError) as exc_ctx,
            ):
                sdk_adapter.run_drivemount_interactive(
                    "colab", "sess-cancel", lambda _msg, _url: "", cancel_event=cancel
                )
        finally:
            timer.cancel()
        self.assertEqual(exc_ctx.exception.error_code, "CANCELLED")
        self.assertLess(time.monotonic() - started, 5.0)

    def test_colab_worker_drivemount_prompt_bridge_and_rpc_methods(self) -> None:
        in_r, in_w = os.pipe()
        out_r, out_w = os.pipe()
        s_in = os.fdopen(in_r, "rb", buffering=0)
        c_in = os.fdopen(in_w, "wb", buffering=0)
        c_out = os.fdopen(out_r, "rb", buffering=0)
        s_out = os.fdopen(out_w, "wb", buffering=0)
        server = build_colab_server(stdin=s_in, stdout=s_out)
        thread = threading.Thread(target=lambda: server.serve_forever(protect_stdio=False), daemon=True)
        thread.start()

        def send(obj: dict[str, object]) -> None:
            c_in.write((json.dumps(obj) + "\n").encode("utf-8"))
            c_in.flush()

        def recv() -> dict[str, object]:
            return cast("dict[str, object]", json.loads(c_out.readline().decode("utf-8")))

        try:
            mount_checks = iter([False, True])
            replies_seen: list[str] = []

            def fake_drivemount(
                _exe: str, _session: str, handler: sdk_adapter.InteractivePromptHandler, **_kwargs: object
            ) -> int:
                reply = handler("Confirm Google Drive mount", "https://accounts.google.com/o/oauth2/auth")
                replies_seen.append(reply)
                return 0

            def fake_check_drive(*_args: object, **_kwargs: object) -> bool:
                return next(mount_checks)

            with (
                mock.patch.object(runner, "find_colab_exe", return_value="colab"),
                mock.patch.object(sdk_adapter, "run_drivemount_interactive", side_effect=fake_drivemount),
                mock.patch.object(runner, "check_drive_mounted", side_effect=fake_check_drive),
                mock.patch("time.sleep"),
            ):
                send(
                    json.loads(
                        '{"jsonrpc":"2.0","id":1,"method":"colab.drive.mount","params":{"session":"gpu-1","dr'
                        'iveRoot":"/content/drive/MyDrive/ComfyUI_Cloud","queryTimeout":20.0}}'
                    )
                )
                msg1 = recv()
                self.assertEqual(msg1["method"], "$/prompt_request")
                p1 = cast("dict[str, object]", msg1["params"])
                self.assertEqual(p1["title"], "Google Drive Authorization")
                self.assertFalse(p1["secret"])
                self.assertTrue(p1.get("confirmOnly"))
                self.assertEqual(p1.get("url"), "https://accounts.google.com/o/oauth2/auth")
                self.assertEqual(p1["message"], "Confirm Google Drive mount")
                send(
                    {
                        "jsonrpc": "2.0",
                        "method": "$/prompt_reply",
                        "params": {"promptId": p1["promptId"], "value": "", "cancelled": False},
                    }
                )
                msg2 = recv()
                if msg2.get("method") == "$/output":
                    self.assertEqual(cast("dict[str, object]", msg2["params"])["stream"], "stdout")
                    msg2 = recv()
                self.assertEqual(msg2["method"], "$/prompt_request")
                p2 = cast("dict[str, object]", msg2["params"])
                send(
                    {
                        "jsonrpc": "2.0",
                        "method": "$/prompt_reply",
                        "params": {"promptId": p2["promptId"], "value": "", "cancelled": False},
                    }
                )
                done = recv()
                self.assertEqual(done, {"jsonrpc": "2.0", "id": 1, "result": {"mounted": True}})
                self.assertEqual(len(replies_seen), 2)
            with mock.patch.object(runner, "create_session", side_effect=runner.GpuUnavailableError("503 busy")):
                send(
                    json.loads(
                        '{"jsonrpc":"2.0","id":2,"method":"colab.sessions.create","params":{"session":"s1","g'
                        'pu":"L4","assignTimeout":180.0,"queryTimeout":20.0}}'
                    )
                )
                err_resp = recv()
                err_data = cast("dict[str, object]", cast("dict[str, object]", err_resp["error"])["data"])
                self.assertEqual(err_data["errorCode"], "GPU_UNAVAILABLE")
            with (
                mock.patch.object(
                    kernel, "list_kernels", return_value=[{"id": "k1", "name": "python3", "execution_state": "busy"}]
                ),
                mock.patch.object(kernel, "delete_kernel") as del_mock,
                mock.patch.object(remote_io, "clear_remote_ssh_sessions", return_value=2),
            ):
                send(
                    json.loads(
                        '{"jsonrpc":"2.0","id":3,"method":"colab.kernel.list","params":{"session":"s1","query'
                        'Timeout":20.0}}'
                    )
                )
                k_resp = recv()
                self.assertEqual(
                    k_resp["result"], {"kernels": [{"id": "k1", "name": "python3", "executionState": "busy"}]}
                )
                send(
                    json.loads(
                        '{"jsonrpc":"2.0","id":4,"method":"colab.kernel.delete","params":{"session":"s1","ker'
                        'nelId":"k1","queryTimeout":20.0}}'
                    )
                )
                self.assertEqual(recv()["result"], {"deleted": True})
                del_mock.assert_called_once_with("s1", "k1", query_timeout=20.0)
                send(
                    json.loads(
                        '{"jsonrpc":"2.0","id":5,"method":"colab.clear_ssh_sessions","params":{"session":"s1"'
                        ',"queryTimeout":20.0}}'
                    )
                )
                self.assertEqual(recv()["result"], {"cleared": 2})
            with tempfile.TemporaryDirectory() as tmp:
                local_file = Path(tmp) / "bundle.tar.gz"
                local_file.write_bytes(b"0123456789")
                with mock.patch.object(
                    remote_io, "upload_chunked_or_ssh", return_value=(["/content/p.part0000"], False)
                ):
                    send(
                        {
                            "jsonrpc": "2.0",
                            "id": 6,
                            "method": "colab.upload_chunked",
                            "params": {
                                "session": "s1",
                                "localPath": str(local_file),
                                "remoteTmpPath": "/content/_ds.tar.gz",
                                "partPrefix": "p",
                                "uploadPartBytes": 4 * 1024 * 1024,
                                "existingParts": [],
                            },
                        }
                    )
                    self.assertEqual(recv()["result"], {"partPaths": ["/content/p.part0000"], "usedSshFallback": False})
        finally:
            c_in.close()
            thread.join(timeout=5.0)
            c_out.close()
            s_in.close()
            s_out.close()

    def test_typed_cloud_runtime_rpc_methods_inject_real_remote_scripts(self) -> None:
        in_r, in_w = os.pipe()
        out_r, out_w = os.pipe()
        s_in = os.fdopen(in_r, "rb", buffering=0)
        c_in = os.fdopen(in_w, "wb", buffering=0)
        c_out = os.fdopen(out_r, "rb", buffering=0)
        s_out = os.fdopen(out_w, "wb", buffering=0)
        server = build_colab_server(stdin=s_in, stdout=s_out)
        thread = threading.Thread(target=lambda: server.serve_forever(protect_stdio=False), daemon=True)
        thread.start()

        def call_rpc(req_id: int, method: str, params: dict[str, object]) -> dict[str, object]:
            c_in.write(
                (json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}) + "\n").encode(
                    "utf-8"
                )
            )
            c_in.flush()
            while True:
                msg = cast("dict[str, object]", json.loads(c_out.readline().decode("utf-8")))
                if "method" not in msg:
                    return msg

        executed_scripts: list[str] = []

        def fake_exec(_sess: str, script: str, **_kwargs: object) -> tuple[int, str]:
            executed_scripts.append(script)
            cfg = _try_extract_injected_cfg(script)
            if cfg is not None and cfg.get("op") == "check_paths":
                if cfg.get("ok_marker") == "COMFY_PRESENT":
                    return 0, "COMFY_MISSING\n"
                if cfg.get("ok_marker") == "TRAIN_ENV_OK":
                    return 0, "TRAIN_ENV_MISSING\n"
            if "SETUP_COMPLETE" in script:
                return 0, "[OK] ComfyUI @ e99239b\nSETUP_COMPLETE\n"
            if "COMFYUI_READY" in script:
                return 0, "COMFYUI_READY on 127.0.0.1:8188 (pid=101)\n"
            if "SHARE_SYNC_OK" in script:
                return 0, "SHARE_SYNC_OK dest=/content/drive/MyDrive/ComfyUI_Cloud/models/loras nvme_linked=1\n"
            if '"baseModelReady":' in script:
                probe = {
                    "venvReady": True,
                    "sdScriptsReady": True,
                    "baseModelReady": True,
                    "gpuName": "NVIDIA L4",
                    "vramFreeMib": 21800,
                    "vramTotalMib": 23034,
                    "trainRunning": False,
                    "trainPid": None,
                    "remoteCheckpoints": ["hero-000001.safetensors"],
                }
                return 0, json.dumps(probe) + "\n"
            if "ALL_ASSETS_READY" in script:
                return 0, "[SAVED] waiIllustriousSDXL_v170.safetensors (SHA256 OK)\nALL_ASSETS_READY\n"
            if "LORA_SETUP_OK" in script:
                return 0, "LORA_SETUP_OK\n"
            if "_wb_remote.run_train" in script:
                return 0, json.dumps(
                    {"trainPid": 7331, "projectName": "hero", "logPath": "/content/lora_work/hero/train.log"}
                ) + "\n"
            if "tailLog" in script:
                sync_res = {
                    "projectName": "hero",
                    "trainRunning": False,
                    "trainPid": 7331,
                    "exitCode": 0,
                    "remoteCheckpoints": ["hero-000001.safetensors", "hero.safetensors"],
                    "tailLog": "epoch 4/4 loss=0.082",
                }
                return 0, json.dumps(sync_res) + "\n"
            return 0, "OK\n"

        try:
            with mock.patch.object(runner, "exec_script", side_effect=fake_exec):
                stage_resp = call_rpc(
                    10,
                    "colab.stage_models",
                    {
                        "session": "comfy-l4",
                        "profile": "wai",
                        "includeDriveLoras": True,
                        "driveRoot": "/content/drive/MyDrive/ComfyUI_Cloud",
                        "models": [
                            {
                                "id": "wai",
                                "dest": "models/checkpoints",
                                "saveAs": "waiIllustriousSDXL_v170.safetensors",
                                "url": "https://huggingface.co/example/wai.safetensors",
                                "sha256": "f116b0c78ff441467b0cdc8f1936e1ed18ea31e9997c7b132b1b8db533f0bd04",
                                "bytes": 6938040682,
                            }
                        ],
                        "queryTimeout": 20.0,
                        "stream": False,
                    },
                )
                stage_res = cast("dict[str, object]", stage_resp["result"])
                self.assertEqual(stage_res["exitCode"], 0)
                self.assertEqual(stage_res["stageProfile"], "wai")
                setup_cfg = _extract_injected_cfg(executed_scripts[1])
                self.assertEqual(setup_cfg["stage_profile"], "wai")
                self.assertTrue(setup_cfg["stage_drive_loras"])
                self.assertIn("def stage_models(", str(setup_cfg["stager_script"]))
                stage_models_list = cast("list[dict[str, object]]", setup_cfg["stage_models"])
                self.assertEqual(stage_models_list[0]["rel"], "checkpoints/waiIllustriousSDXL_v170.safetensors")

                share_resp = call_rpc(
                    11,
                    "colab.sync_share_url",
                    {
                        "session": "comfy-l4",
                        "shareUrl": "https://drive.google.com/file/d/1AbCdEfGhIjK/view?usp=sharing",
                        "driveRoot": "/content/drive/MyDrive/ComfyUI_Cloud",
                        "queryTimeout": 20.0,
                        "stream": False,
                    },
                )
                self.assertEqual(cast("dict[str, object]", share_resp["result"])["exitCode"], 0)
                share_cfg = _extract_injected_cfg(executed_scripts[-1])
                self.assertEqual(
                    share_cfg["share_url"], "https://drive.google.com/file/d/1AbCdEfGhIjK/view?usp=sharing"
                )

                ready_resp = call_rpc(
                    12,
                    "colab.lora.readiness",
                    {
                        "session": "comfy-l4",
                        "projectName": "hero",
                        "baseModel": "waiIllustriousSDXL_v170.safetensors",
                        "driveRoot": "/content/drive/MyDrive/ComfyUI_Cloud",
                        "loraRoot": "/content/drive/MyDrive/ComfyUI_Cloud/LoRA_Projects",
                        "queryTimeout": 20.0,
                    },
                )
                ready_res = cast("dict[str, object]", ready_resp["result"])
                self.assertTrue(ready_res["venvReady"])
                self.assertEqual(ready_res["gpuName"], "NVIDIA L4")
                self.assertEqual(ready_res["remoteCheckpoints"], ["hero-000001.safetensors"])

                fetch_resp = call_rpc(
                    13,
                    "colab.lora.fetch_models",
                    {
                        "session": "comfy-l4",
                        "projectName": "hero",
                        "driveRoot": "/content/drive/MyDrive/ComfyUI_Cloud",
                        "models": ["waiIllustriousSDXL_v170.safetensors"],
                        "queryTimeout": 20.0,
                        "stream": False,
                    },
                )
                self.assertEqual(cast("dict[str, object]", fetch_resp["result"])["exitCode"], 0)
                fetch_cfg = _extract_injected_cfg(executed_scripts[-1])
                hf_list = cast("list[dict[str, object]]", fetch_cfg["hf_models"])
                self.assertEqual(hf_list[0]["save_as"], "waiIllustriousSDXL_v170.safetensors")

                start_resp = call_rpc(
                    14,
                    "colab.lora.train_start",
                    {
                        "session": "comfy-l4",
                        "projectName": "hero",
                        "baseModel": "waiIllustriousSDXL_v170.safetensors",
                        "archivePath": "/content/lora_work/hero_bundle.tar.gz",
                        "partPaths": ["/content/_ds_hero.part0000"],
                        "driveRoot": "/content/drive/MyDrive/ComfyUI_Cloud",
                        "loraRoot": "/content/drive/MyDrive/ComfyUI_Cloud/LoRA_Projects",
                        "resume": False,
                        "minFreeVramMib": 14000,
                        "queryTimeout": 20.0,
                        "stream": False,
                    },
                )
                start_res = cast("dict[str, object]", start_resp["result"])
                self.assertEqual(start_res["exitCode"], 0)
                self.assertEqual(start_res["trainPid"], 7331)
                launch_cfg = _extract_injected_cfg(executed_scripts[-1])
                self.assertEqual(launch_cfg["part_paths"], ["/content/_ds_hero.part0000"])
                self.assertIn("def ensure_vram_handoff(", str(launch_cfg["runtime_probe_src"]))
                self.assertIn("sdxl_train_network.py", str(launch_cfg["run_train_src"]))

                sync_resp = call_rpc(
                    15,
                    "colab.lora.train_sync",
                    {
                        "session": "comfy-l4",
                        "projectName": "hero",
                        "loraRoot": "/content/drive/MyDrive/ComfyUI_Cloud/LoRA_Projects",
                        "tailLines": 50,
                        "queryTimeout": 20.0,
                    },
                )
                sync_res = cast("dict[str, object]", sync_resp["result"])
                self.assertEqual(sync_res["exitCode"], 0)
                self.assertEqual(sync_res["remoteCheckpoints"], ["hero-000001.safetensors", "hero.safetensors"])
        finally:
            c_in.close()
            thread.join(timeout=5.0)
            c_out.close()
            s_in.close()
            s_out.close()

    def test_check_drive_mounted_ensures_mydrive_and_creates_drive_root(self) -> None:
        captured: list[str] = []

        def fake_exec(_name: str, script: str, **_kwargs: object) -> tuple[int, str]:
            captured.append(script)
            return 0, "DRIVE_MOUNTED_OK\n"

        with mock.patch.object(runner, "exec_script", side_effect=fake_exec):
            self.assertTrue(
                runner.check_drive_mounted("comfy-a100", "/content/drive/MyDrive/ComfyUI_Cloud/", query_timeout=20.0)
            )
            self.assertTrue(runner.check_drive_mounted("comfy-a100", "/custom/drive", query_timeout=20.0))
        cfg0 = _extract_injected_cfg(captured[0])
        cfg1 = _extract_injected_cfg(captured[1])
        self.assertEqual(cfg0.get("op"), "check_drive")
        self.assertEqual(cfg0.get("mount_base"), "/content/drive/MyDrive")
        self.assertEqual(cfg0.get("drive_root"), "/content/drive/MyDrive/ComfyUI_Cloud")
        self.assertIn("os.makedirs(drive_root, exist_ok=True)", captured[0])
        self.assertEqual(cfg1.get("mount_base"), "/custom/drive")

    def test_run_train_uses_1_subject_and_explicit_pretrained_model(self) -> None:
        from workbench_worker.colab.remote import run_train

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proj_dir = root / "proj"
            subset = proj_dir / "02_dataset" / "1_subject"
            subset.mkdir(parents=True)
            (subset / "0001_img.png").write_bytes(b"png")
            drive_root = root / "drive"
            ckpt_dir = drive_root / "models" / "checkpoints"
            ckpt_dir.mkdir(parents=True)
            model_file = ckpt_dir / "base.safetensors"
            model_file.write_bytes(b"ckpt")
            cfg_path = proj_dir / "04_output" / "train_config.toml"
            cfg_path.parent.mkdir(parents=True)
            cfg_path.write_text("[training_arguments]\nmixed_precision = 'bf16'\n", encoding="utf-8")
            tuning_path = root / "workbench_tuning.json"
            tuning_path.write_text(json.dumps({"minFreeVramMib": 18000}), encoding="utf-8")
            work_dir = root / "work"
            work_root = work_dir / "proj"
            captured_cmds: list[list[str]] = []

            class FakeProc:
                def poll(self) -> int | None:
                    return 0

                def terminate(self) -> None:
                    pass

                def wait(self) -> int:
                    return 0

            def fake_popen(cmd: list[str], **_kwargs: object) -> FakeProc:
                captured_cmds.append(cmd)
                return FakeProc()

            with (
                mock.patch.object(run_train, "ensure_vram_handoff", return_value=None) as handoff_mock,
                mock.patch.object(run_train, "query_gpu_info", return_value=("A100", 81920)),
                mock.patch.object(run_train, "probe_venv_torch", return_value="torch=2.6"),
                mock.patch.object(run_train, "resolve_model", return_value=model_file),
                mock.patch.object(run_train.subprocess, "Popen", side_effect=fake_popen),
                mock.patch.object(
                    sys,
                    "argv",
                    [
                        "run_train.py",
                        "--project-dir",
                        str(proj_dir),
                        "--drive-root",
                        str(drive_root),
                        "--train-config",
                        str(cfg_path),
                        "--base-model",
                        "base.safetensors",
                        "--work-dir",
                        str(work_dir),
                        "--tuning-config",
                        str(tuning_path),
                    ],
                ),
            ):
                run_train.main()
            handoff_mock.assert_called_once_with(min_free_vram_mib=18000)
            self.assertEqual(len(captured_cmds), 1)
            cmd = captured_cmds[0]
            self.assertIn("--pretrained_model_name_or_path", cmd)
            idx = cmd.index("--pretrained_model_name_or_path")
            self.assertEqual(cmd[idx + 1], str(model_file))
            self.assertTrue((work_root / "dataset" / "1_subject" / "0001_img.png").is_file())
            self.assertTrue((work_root / "output" / "train_config.toml").is_file())

    def test_colab_cmd_prefix_and_unbuffered_env(self) -> None:
        captured: dict[str, object] = {}

        def fake_capture(
            cmd: list[str],
            *,
            env: dict[str, str],
            timeout: float | None,
            cancel_event: threading.Event | None = None,
            on_output: object = None,
            on_heartbeat: object = None,
        ) -> subprocess.CompletedProcess[str]:
            del timeout, cancel_event, on_output, on_heartbeat
            captured["cmd"] = cmd
            captured["env"] = env
            return subprocess.CompletedProcess(cmd, 0, "[colab] Session READY.", "")

        with (
            mock.patch.object(runner, "find_colab_exe", return_value="C:/portable/runtime/python/Scripts/colab.cmd"),
            mock.patch.object(runner.importlib.util, "find_spec", return_value=object()),
            mock.patch.object(runner, "run_captured_process", side_effect=fake_capture),
        ):
            runner.create_session("gpu-1", assign_timeout=180.0, gpu="T4")
        cmd = cast("list[str]", captured["cmd"])
        env = cast("dict[str, str]", captured["env"])
        self.assertEqual(cmd[:3], [sys.executable, "-u", "-c"])
        self.assertEqual(cmd[-5:], ["new", "-s", "gpu-1", "--gpu", "T4"])
        self.assertEqual(env.get("PYTHONUNBUFFERED"), "1")


if __name__ == "__main__":
    unittest.main()
