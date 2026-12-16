from __future__ import annotations

import ast
import base64
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path, PurePosixPath
from typing import cast
from unittest import mock

from PIL import Image

from workbench_worker.colab import cloud_comfy, cloud_lora, cloud_vision, runner, sdk_adapter
from workbench_worker.colab.remote import compose_remote_script, lora_train_launch, runtime_probe

_REPO_ROOT = Path(__file__).resolve().parents[2]
_SIM_WORKER = _REPO_ROOT / "tests" / "sim" / "sim_colab_worker.py"
_COLAB_SCHEMA = Path(__file__).resolve().parent.parent / "workbench_worker" / "schemas" / "colab_rpc.schema.json"


def _try_extract_injected_cfg(script: str) -> dict[str, object] | None:
    for line in script.splitlines():
        if line.startswith('_CFG_B64 = "') and line.endswith('"'):
            raw_b64 = line.removeprefix('_CFG_B64 = "').removesuffix('"')
            return cast("dict[str, object]", json.loads(base64.b64decode(raw_b64).decode("utf-8"))) if raw_b64 else None
    return None


def _extract_injected_cfg(script: str) -> dict[str, object]:
    if (cfg := _try_extract_injected_cfg(script)) is not None:
        return cfg
    raise AssertionError("Missing _CFG_B64 assignment in generated remote script")


class ColabHardeningTests(unittest.TestCase):
    def test_windows_backslash_remote_paths_normalize_to_pure_posix(self) -> None:
        win_drive = r"\content\drive\MyDrive\ComfyUI_Cloud"
        win_lora = r"\content\drive\MyDrive\ComfyUI_Cloud\LoRA_Projects"
        norm_drive = cloud_comfy.normalize_remote_posix_path(win_drive)
        norm_lora = cloud_comfy.normalize_remote_posix_path(win_lora)
        self.assertEqual(norm_drive, "/content/drive/MyDrive/ComfyUI_Cloud")
        self.assertEqual(norm_lora, "/content/drive/MyDrive/ComfyUI_Cloud/LoRA_Projects")
        self.assertNotIn("\\", str(PurePosixPath(norm_drive) / "LoRA_Projects"))

        seen_scripts: list[str] = []

        def fake_exec(_sess: str, script: str, **_kwargs: object) -> tuple[int, str]:
            seen_scripts.append(script)
            cfg = _try_extract_injected_cfg(script)
            if cfg is not None and cfg.get("op") == "check_paths" and cfg.get("ok_marker") == "TRAIN_ENV_OK":
                return 0, "TRAIN_ENV_OK\n"
            return (
                0,
                json.dumps(
                    {
                        "trainPid": 123,
                        "projectName": "demo",
                        "trainRunning": False,
                        "remoteCheckpoints": [],
                        "tailLog": "",
                    }
                ),
            )

        with mock.patch.object(runner, "exec_script", side_effect=fake_exec):
            cloud_lora.lora_train_start(
                "sess-win",
                project_name="demo",
                base_model="base.safetensors",
                archive_path=r"\content\dataset.tar.gz",
                part_paths=[r"\content\ds.part0000", r"\content\ds.part0001"],
                drive_root=win_drive,
                lora_root=win_lora,
                resume=True,
                min_free_vram_mib=18000,
                steps_per_epoch=27,
                max_train_epochs=100,
                total_steps=2700,
                query_timeout=30.0,
            )
            cloud_lora.lora_train_sync(
                "sess-win",
                project_name="demo",
                lora_root=win_lora,
                drive_root=win_drive,
                checkpoint="demo-000010.safetensors",
                tail_lines=200,
                query_timeout=30.0,
            )

        launch_cfg = _extract_injected_cfg(seen_scripts[1])
        self.assertEqual(launch_cfg["drive_root"], "/content/drive/MyDrive/ComfyUI_Cloud")
        self.assertEqual(launch_cfg["lora_root"], "/content/drive/MyDrive/ComfyUI_Cloud/LoRA_Projects")
        self.assertEqual(launch_cfg["archive_path"], "/content/dataset.tar.gz")
        self.assertEqual(launch_cfg["part_paths"], ["/content/ds.part0000", "/content/ds.part0001"])
        self.assertEqual(
            (launch_cfg["steps_per_epoch"], launch_cfg["max_train_epochs"], launch_cfg["total_steps"]),
            (27, 100, 2700),
        )
        sync_cfg = _extract_injected_cfg(seen_scripts[2])
        self.assertEqual(sync_cfg["drive_root"], "/content/drive/MyDrive/ComfyUI_Cloud")
        self.assertEqual(sync_cfg["lora_root"], "/content/drive/MyDrive/ComfyUI_Cloud/LoRA_Projects")
        self.assertEqual(sync_cfg["checkpoint"], "demo-000010.safetensors")

    def test_stage_models_uploads_filtered_prompt_ide_bundle_before_setup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ide_dir = root / "ComfyUI-Prompt-IDE"
            (ide_dir / "prompt_ide" / "__pycache__").mkdir(parents=True)
            (ide_dir / "tests").mkdir()
            (ide_dir / "user").mkdir()
            (ide_dir / "__init__.py").write_text("NODE_CLASS_MAPPINGS = {}\n", encoding="utf-8")
            (ide_dir / "pyproject.toml").write_text('[project]\nname = "prompt-ide"\n', encoding="utf-8")
            (ide_dir / "prompt_ide" / "workflow_modes.py").write_text("X = 1\n", encoding="utf-8")
            (ide_dir / "prompt_ide" / "workflow_modes.json").write_text("{}\n", encoding="utf-8")
            (ide_dir / "prompt_ide" / "__pycache__" / "workflow_modes.cpython-312.pyc").write_bytes(b"pyc")
            (ide_dir / "tests" / "test_modes.py").write_text("# excluded\n", encoding="utf-8")
            (ide_dir / "user" / "private.json").write_text('{"secret":1}\n', encoding="utf-8")
            (ide_dir / "README.md").write_text("# excluded non-code\n", encoding="utf-8")

            archive_bytes = cloud_comfy.build_prompt_ide_tar_gz(ide_dir)
            tar_path = root / "bundle.tar.gz"
            tar_path.write_bytes(archive_bytes)
            with tarfile.open(tar_path, "r:gz") as tf:
                names = sorted(tf.getnames())
            self.assertEqual(
                names,
                [
                    "__init__.py",
                    "prompt_ide/workflow_modes.json",
                    "prompt_ide/workflow_modes.py",
                    "pyproject.toml",
                ],
            )

            events: list[str] = []

            def fake_exec(_sess: str, script: str, **_kw: object) -> tuple[int, str]:
                if "PROMPT_IDE_STAGED" in script:
                    events.append("stage_prompt_ide")
                    cfg = _extract_injected_cfg(script)
                    self.assertEqual(
                        cfg["dest_dir"],
                        "/content/drive/MyDrive/ComfyUI_Cloud/local_custom_nodes/ComfyUI-Prompt-IDE",
                    )
                    return 0, "PROMPT_IDE_STAGED\n"
                if "COMFY_PRESENT" in script:
                    events.append("probe_setup")
                    return 0, "COMFY_MISSING\n"
                if "SETUP_COMPLETE" in script:
                    events.append("run_setup")
                    return 0, "SETUP_COMPLETE\n"
                events.append("link_and_start")
                return 0, "COMFYUI_READY on 127.0.0.1:8188\n"

            with mock.patch.object(runner, "exec_script", side_effect=fake_exec):
                res = cloud_comfy.stage_models(
                    "sess-ide",
                    profile="full",
                    include_drive_loras=True,
                    drive_root=r"\content\drive\MyDrive\ComfyUI_Cloud",
                    models=[],
                    remote_port=8188,
                    query_timeout=60.0,
                    force_setup=False,
                    prompt_ide_dir=ide_dir,
                )
            self.assertEqual(res["exitCode"], 0)
            self.assertLess(events.index("stage_prompt_ide"), events.index("run_setup"))

    def test_runner_ssh_run_streams_file_stdin_validates_exec_env_and_forwards_retry_delay(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            key = root / "id_ed25519"
            key.write_text("KEY", encoding="utf-8")
            payload = root / "large.bin"
            payload.write_bytes(b"streamed-archive-bytes")

            with self.assertRaises(sdk_adapter.ColabCliError):
                runner.exec_script("sess", "print(1)", env={"BAD-KEY": "1"})

            popen_calls: list[dict[str, object]] = []

            class FakeProc:
                def __init__(self, cmd: list[str], **kwargs: object) -> None:
                    popen_calls.append({"cmd": cmd, **kwargs})
                    stdin_fh = kwargs.get("stdin")
                    read_data = stdin_fh.read() if isinstance(stdin_fh, io.BufferedReader) else b""
                    r_fd, w_fd = os.pipe()
                    with os.fdopen(w_fd, "wb") as wf:
                        wf.write(read_data)
                    err_r, err_w = os.pipe()
                    os.close(err_w)
                    self.stdout = os.fdopen(r_fd, "rb")
                    self.stderr = os.fdopen(err_r, "rb")
                    self.stdin = None
                    self.returncode = 0

                def poll(self) -> int | None:
                    return self.returncode

                def wait(self, timeout: float | None = None) -> int:
                    _ = timeout
                    return self.returncode

            with (
                mock.patch.object(runner, "_colab_cmd_prefix", return_value=["colab"]),
                mock.patch.object(runner.subprocess, "Popen", side_effect=FakeProc),
                mock.patch.object(
                    Path,
                    "read_bytes",
                    side_effect=AssertionError("ssh_run must stream stdin_path without Path.read_bytes()"),
                ),
            ):
                cp = runner.ssh_run(
                    "sess-stream",
                    key,
                    "cat > /content/out.bin",
                    stdin_path=payload,
                    timeout=25.0,
                )
            self.assertEqual(cp.returncode, 0)
            self.assertEqual(cp.stdout, b"streamed-archive-bytes")
            self.assertTrue(bool(popen_calls[0].get("start_new_session")) or os.name == "nt")

        slept: list[float] = []
        calls = 0

        def flaky_capture(*_args: object, **_kwargs: object) -> subprocess.CompletedProcess[str]:
            nonlocal calls
            calls += 1
            if calls == 1:
                return subprocess.CompletedProcess(["colab"], 1, "HTTP 503 Service Unavailable", "")
            return subprocess.CompletedProcess(["colab"], 0, "Session created", "")

        with (
            mock.patch.object(runner, "_run_capture", side_effect=flaky_capture),
            mock.patch.object(runner.time, "sleep", side_effect=slept.append),
        ):
            runner.create_session(
                "sess-retry",
                assign_timeout=120.0,
                gpu="L4",
                retries=2,
                retry_delay_s=7.5,
            )
        self.assertEqual(calls, 2)
        self.assertEqual(slept, [7.5])

    def test_cloud_vision_isolates_batch_uuid_dir_and_cleans_up_on_failure(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            img = Path(tmp) / "a.png"
            Image.new("RGB", (32, 32), (40, 50, 60)).save(img, format="PNG")
            scripts_run: list[str] = []

            def failing_exec(_sess: str, script: str, **_kw: object) -> tuple[int, str]:
                scripts_run.append(script)
                if len(scripts_run) == 1:
                    return 0, ""
                if len(scripts_run) == 2:
                    raise sdk_adapter.ColabCliError("Simulated remote inference crash")
                return 0, ""

            fake_sess = runner.SessionInfo(
                name="gpu-v",
                endpoint="m-s-v",
                hardware="NVIDIA L4",
                shape="High-RAM",
                variant="GPU",
            )
            with (
                mock.patch.object(runner, "list_sessions", return_value=[fake_sess]),
                mock.patch.object(runner, "upload_file"),
                mock.patch.object(runner, "exec_script", side_effect=failing_exec),
                self.assertRaises(sdk_adapter.ColabCliError),
            ):
                cloud_vision.run_colab_vision_batch(
                    [("1", img)],
                    session_name="gpu-v",
                    model_specs={"pixai_onnx": ["pixai/model.onnx", "https://example.test/m.onnx", None]},
                    raw_threshold=0.10,
                    general_threshold=0.35,
                    query_timeout=30.0,
                    exec_timeout=120.0,
                )
            self.assertEqual(len(scripts_run), 3)
            mk_cfg = _extract_injected_cfg(scripts_run[0])
            rm_cfg = _extract_injected_cfg(scripts_run[2])
            self.assertEqual(mk_cfg.get("op"), "mkdir")
            self.assertIn("_workbench_vision_", str(mk_cfg.get("path")))
            self.assertEqual(rm_cfg.get("op"), "rmtree")
            self.assertTrue(str(rm_cfg.get("path")).startswith("/content/_workbench_vision_"))
            self.assertEqual(rm_cfg.get("path"), mk_cfg.get("path"))

    def test_lora_toml_section_rewriter_tuning_overwrite_pid_cmdline_and_checkpoint_sync(self) -> None:
        sample_toml = '[network_arguments]\noutput_dir = "keep_me"\n\n[saving_arguments]\noutput_dir = "/old/path"\n'
        rewritten = cloud_lora.rewrite_toml_string_key(
            sample_toml,
            "output_dir",
            "/content/lora_work/demo/output/checkpoints",
            sections=("saving_arguments",),
            upsert=True,
        )
        self.assertIn('[network_arguments]\noutput_dir = "keep_me"', rewritten)
        self.assertIn('[saving_arguments]\noutput_dir = "/content/lora_work/demo/output/checkpoints"', rewritten)

        upserted = cloud_lora.rewrite_toml_string_key(
            '[training_arguments]\nmixed_precision = "bf16"\n',
            "logging_dir",
            "/content/lora_work/demo/output/logs",
            sections=("logging_arguments", "saving_arguments"),
            upsert=True,
        )
        self.assertIn('[saving_arguments]\nlogging_dir = "/content/lora_work/demo/output/logs"', upserted)

        with self.assertRaises(sdk_adapter.ColabCliError):
            cloud_lora.validate_checkpoint_basename("../escape.safetensors")

        with tempfile.TemporaryDirectory() as tmp:
            tuning = Path(tmp) / "workbench_tuning.json"
            tuning.write_text('{"minFreeVramMib": 14000, "customKey": 7}', encoding="utf-8")
            lora_train_launch.atomic_write_tuning(tuning, 18000)
            updated_doc = cast("dict[str, object]", json.loads(tuning.read_text(encoding="utf-8")))
            self.assertEqual(updated_doc["minFreeVramMib"], 18000)
            self.assertEqual(updated_doc["customKey"], 7)
        self.assertFalse(runtime_probe.is_train_pid_alive(os.getpid()))

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            work_ckpt = root / "work" / "demo" / "output" / "checkpoints"
            work_ckpt.mkdir(parents=True)
            (work_ckpt / "demo-000010.safetensors").write_bytes(b"safetensors-v10")
            drive_root = root / "drive"
            lora_root = drive_root / "LoRA_Projects"
            lora_root.mkdir(parents=True)
            (root / "nvme").mkdir()
            sync_src = (
                compose_remote_script(
                    "lora_train_sync.py",
                    {
                        "project_name": "demo",
                        "lora_root": lora_root.as_posix(),
                        "drive_root": drive_root.as_posix(),
                        "checkpoint": "demo-000010.safetensors",
                        "tail_lines": 50,
                    },
                    deps=("runtime_probe.py",),
                )
                .replace('pathlib.Path("/content/lora_work")', f"pathlib.Path({(root / 'work').as_posix()!r})")
                .replace(
                    'pathlib.Path("/content/models_nvme/loras")',
                    f"pathlib.Path({(root / 'nvme' / 'loras').as_posix()!r})",
                )
            )
            cp = subprocess.run([sys.executable, "-c", sync_src], capture_output=True, text=True, check=True)
            sync_out = cast("dict[str, object]", json.loads(cp.stdout.strip()))
            self.assertEqual(sync_out["syncedCheckpoint"], "demo-000010.safetensors")
            self.assertTrue((drive_root / "models" / "loras" / "demo-000010.safetensors").is_file())
            self.assertTrue((root / "nvme" / "loras" / "demo-000010.safetensors").is_symlink())

    def test_remote_scripts_are_standalone_files_and_free_of_inline_templates(self) -> None:
        colab_dir = Path(__file__).resolve().parent.parent / "workbench_worker" / "colab"
        remote_dir = colab_dir / "remote"
        remote_files = sorted(remote_dir.glob("*.py"))
        self.assertGreaterEqual(len(remote_files), 12)
        for script_path in remote_files:
            compile(script_path.read_text(encoding="utf-8"), str(script_path), "exec")
        for entry in (
            "lora_readiness.py",
            "lora_train_launch.py",
            "lora_train_sync.py",
            "stage_prompt_ide.py",
            "vision_batch.py",
            "sync_share_url.py",
            "setup.py",
            "link_and_start.py",
            "fetch_hf_models.py",
        ):
            bundled = compose_remote_script(entry, {"ok": True}, deps=("runtime_probe.py",))
            compile(bundled, entry, "exec")
        compile(compose_remote_script("fs_ops.py", {"op": "mkdir", "path": "/tmp/x"}), "fs_ops.py", "exec")
        for py_path in sorted(colab_dir.glob("*.py")):
            tree = ast.parse(py_path.read_text(encoding="utf-8"), filename=str(py_path))
            for node in ast.walk(tree):
                if isinstance(node, ast.Constant) and isinstance(node.value, str) and len(node.value.splitlines()) >= 4:
                    text = node.value
                    self.assertNotRegex(
                        text,
                        r"(?m)^\s*(from __future__ import|def [a-z_]+\(|import [a-z_]+)",
                        f"Inline script string forbidden in {py_path.name}",
                    )

    def test_sim_colab_worker_matches_schema_confirm_only_mount_errors_and_checkpoint_sync(self) -> None:
        schema = cast("dict[str, object]", json.loads(_COLAB_SCHEMA.read_text(encoding="utf-8")))
        defs = cast("dict[str, dict[str, object]]", schema["$defs"])
        with tempfile.TemporaryDirectory() as state_tmp:
            proc = subprocess.Popen(
                [sys.executable, str(_SIM_WORKER), "--state-dir", state_tmp],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            assert proc.stdin is not None and proc.stdout is not None

            def send(frame: dict[str, object]) -> None:
                assert proc.stdin is not None
                proc.stdin.write(json.dumps(frame) + "\n")
                proc.stdin.flush()

            def recv() -> dict[str, object]:
                assert proc.stdout is not None
                line = proc.stdout.readline()
                self.assertTrue(line, "Unexpected EOF from sim_colab_worker")
                return cast("dict[str, object]", json.loads(line))

            try:
                # 1. DENY reply rejects drive mount with structured error.data.errorCode
                send(
                    {
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "colab.drive.mount",
                        "params": {
                            "session": "s1",
                            "driveRoot": "/content/drive/MyDrive/ComfyUI_Cloud",
                            "queryTimeout": 20.0,
                        },
                    }
                )
                p1 = cast("dict[str, object]", recv()["params"])
                self.assertFalse(bool(p1["secret"]))
                self.assertTrue(bool(p1["confirmOnly"]))
                self.assertEqual(p1["url"], "https://accounts.google.com/o/oauth2/auth?sim=1")
                send(
                    {
                        "jsonrpc": "2.0",
                        "method": "$/prompt_reply",
                        "params": {"promptId": p1["promptId"], "value": "DENY", "cancelled": False},
                    }
                )
                mount_err = recv()
                err_obj = cast("dict[str, object]", mount_err["error"])
                self.assertEqual(cast("dict[str, object]", err_obj["data"])["errorCode"], "INVALID_INPUT")

                # 2. Empty "" confirmation reply succeeds
                send(
                    {
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "colab.drive.mount",
                        "params": {
                            "session": "s1",
                            "driveRoot": "/content/drive/MyDrive/ComfyUI_Cloud",
                            "queryTimeout": 20.0,
                        },
                    }
                )
                p2 = cast("dict[str, object]", recv()["params"])
                send(
                    {
                        "jsonrpc": "2.0",
                        "method": "$/prompt_reply",
                        "params": {"promptId": p2["promptId"], "value": "", "cancelled": False},
                    }
                )
                mount_ok = recv()
                self.assertTrue(cast("dict[str, object]", mount_ok["result"])["mounted"])

                for req_id, method, params, def_name in (
                    (3, "colab.kernel.list", {"session": "s1", "queryTimeout": 20.0}, "ColabKernelListResult"),
                    (
                        4,
                        "colab.kernel.start_bg",
                        {"session": "s1", "code": "print('READY')", "readyMarker": "READY", "readyTimeoutS": 5.0},
                        "ColabKernelStartBgResult",
                    ),
                    (
                        5,
                        "colab.kernel.delete",
                        {"session": "s1", "kernelId": "k-sim-1", "queryTimeout": 20.0},
                        "ColabKernelDeleteResult",
                    ),
                    (
                        6,
                        "colab.upload_chunked",
                        {
                            "session": "s1",
                            "localPath": str(_SIM_WORKER),
                            "remoteTmpPath": "/content/ds.tar.gz",
                            "partPrefix": "_ds_test",
                            "uploadPartBytes": 1024,
                        },
                        "ColabUploadChunkedResult",
                    ),
                    (
                        7,
                        "colab.lora.train_start",
                        {
                            "session": "s1",
                            "projectName": "demo",
                            "baseModel": "base.safetensors",
                            "archivePath": "/content/ds.tar.gz",
                            "driveRoot": "/content/drive/MyDrive/ComfyUI_Cloud",
                            "loraRoot": "/content/drive/MyDrive/ComfyUI_Cloud/LoRA_Projects",
                            "minFreeVramMib": 18000,
                            "queryTimeout": 20.0,
                        },
                        "ColabLoraTrainStartResult",
                    ),
                    (
                        8,
                        "colab.lora.train_sync",
                        {
                            "session": "s1",
                            "projectName": "demo",
                            "loraRoot": "/content/drive/MyDrive/ComfyUI_Cloud/LoRA_Projects",
                            "checkpoint": "demo-000002.safetensors",
                            "tailLines": 50,
                            "queryTimeout": 20.0,
                        },
                        "ColabLoraTrainSyncResult",
                    ),
                ):
                    send({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
                    msg = recv()
                    while "method" in msg:
                        msg = recv()
                    result = cast("dict[str, object]", msg["result"])
                    allowed = set(cast("dict[str, object]", defs[def_name]["properties"]).keys())
                    required = set(cast("list[str]", defs[def_name].get("required") or []))
                    self.assertTrue(required.issubset(result.keys()), f"{method} missing {required - result.keys()}")
                    self.assertEqual(
                        set(result.keys()) - allowed, set(), f"{method} extra keys: {set(result) - allowed}"
                    )
                    if method == "colab.upload_chunked":
                        self.assertTrue(
                            all(
                                str(p).startswith("/content/_ds_test.part")
                                for p in cast("list[object]", result["partPaths"])
                            )
                        )
                    if method == "colab.lora.train_sync":
                        self.assertEqual(result["syncedCheckpoint"], "demo-000002.safetensors")
            finally:
                proc.stdin.close()
                proc.wait(timeout=5.0)
                proc.stdout.close()
                if proc.stderr is not None:
                    proc.stderr.close()


if __name__ == "__main__":
    unittest.main()
