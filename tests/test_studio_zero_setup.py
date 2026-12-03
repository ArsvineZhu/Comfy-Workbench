"""Offline tests for zero-to-ready Colab onboarding, interactive Drive auth, and LoRA auto-train APIs."""

from __future__ import annotations

import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Any, cast
from unittest.mock import patch

from PIL import Image

from comfy_kit.cloud import colab_runner, colab_sdk_adapter
from comfy_studio.api import colab_auth
from comfy_studio.api.server import StudioServer
from comfy_studio.lora import colab_ops, colab_remote_scripts
from comfy_studio.lora.project import infer_prediction_type, init_project, persist_project_target_steps
from comfy_studio.lora.remote import run_train
from comfy_studio.lora.train_builder import build_train_plan


class _FakeHttpResp:
    def __init__(self, data: bytes) -> None:
        self._buf = io.BytesIO(data)

    def read(self, n: int = -1) -> bytes:
        return self._buf.read(n)

    def __enter__(self) -> _FakeHttpResp:
        return self

    def __exit__(self, *_args: object) -> None:
        return None


class ZeroSetupUnitTests(unittest.TestCase):
    def test_prediction_type_inference_and_vpred_train_plan(self) -> None:
        self.assertEqual(infer_prediction_type("waiIllustriousSDXL_v170.safetensors"), "eps")
        self.assertEqual(infer_prediction_type("noobai-xl-vpred-v1.0.safetensors"), "v_prediction")
        self.assertEqual(infer_prediction_type("noobai-xl-vpred-v1.0.safetensors", "eps"), "eps")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "proj"
            paths = init_project(root, name="vpred_test", preset="lora", base_model="noobai-xl-vpred-v1.0.safetensors")
            Image.new("RGB", (512, 512), (20, 40, 80)).save(paths.dataset_subset_dir / "001.png")
            (paths.dataset_subset_dir / "001.txt").write_text("1girl, solo\n", encoding="utf-8")

            plan = build_train_plan(root, max_train_steps_override=2)
            toml_text = plan.train_config_path.read_text(encoding="utf-8")
            self.assertIn("v_parameterization = true", toml_text)
            self.assertIn("zero_terminal_snr = true", toml_text)
            self.assertIn("max_train_steps = 2", toml_text)

    def test_find_latest_resume_state_and_model_autodownload(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ckpts = root / "checkpoints"
            state_dir = root / "state"
            older = ckpts / "demo_epoch1-state"
            newer = ckpts / "demo_last-state"
            older.mkdir(parents=True)
            newer.mkdir(parents=True)
            os.utime(older, (1000, 1000))
            os.utime(newer, (2000, 2000))
            self.assertEqual(run_train.find_latest_resume_state(ckpts, state_dir), newer)

            payload = b"safetensors-header-test-bytes"
            sha = hashlib.sha256(payload).hexdigest()
            drive_root = root / "drive"
            nvme_dir = root / "nvme_checkpoints"

            original_path = run_train.pathlib.Path

            def _fake_path(p: object) -> Path:
                if str(p) == "/content/models_nvme/checkpoints":
                    return nvme_dir
                return original_path(cast(str | os.PathLike[str], p))

            with (
                patch.object(run_train.pathlib, "Path", side_effect=_fake_path),
                patch.object(urllib.request, "urlopen", return_value=_FakeHttpResp(payload)),
            ):
                resolved = run_train.resolve_model(
                    drive_root,
                    "custom.safetensors",
                    model_url="https://example.invalid/custom.safetensors",
                    model_sha256=sha,
                )
            self.assertEqual(resolved, nvme_dir / "custom.safetensors")
            self.assertEqual((drive_root / "models" / "checkpoints" / "custom.safetensors").read_bytes(), payload)

            with (
                patch.object(run_train.pathlib, "Path", side_effect=_fake_path),
                patch.object(urllib.request, "urlopen", return_value=_FakeHttpResp(b"corrupt")),
                self.assertRaises(RuntimeError),
            ):
                run_train.resolve_model(
                    drive_root,
                    "bad.safetensors",
                    model_url="https://example.invalid/bad.safetensors",
                    model_sha256=sha,
                )

    def test_interactive_drivemount_helper_handles_prompt_and_url(self) -> None:
        child_py = (
            "import sys;"
            "sys.stdout.write('Please visit:\\nhttps://accounts.google.com/o/oauth2/v2/auth?x=1\\n');"
            "sys.stdout.write('Press Enter after you have granted access... ');"
            "sys.stdout.flush();"
            "line=sys.stdin.readline().strip();"
            "sys.stdout.write('GOT:' + line + '\\n');"
            "sys.exit(0)"
        )
        captured: list[tuple[str, str | None]] = []

        def handler(prompt: str, url: str | None) -> str:
            captured.append((prompt, url))
            return "ok"

        real_proc = subprocess.Popen(
            [sys.executable, "-c", child_py],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            bufsize=0,
        )
        with patch.object(colab_sdk_adapter.subprocess, "Popen", return_value=real_proc):
            buf = io.StringIO()
            with patch.object(sys, "stdout", buf):
                rc = colab_sdk_adapter.run_drivemount_interactive("colab", "comfy-l4", handler)

        self.assertEqual(rc, 0)
        self.assertEqual(len(captured), 1)
        self.assertEqual(captured[0][1], "https://accounts.google.com/o/oauth2/v2/auth?x=1")
        self.assertIn("GOT:ok", buf.getvalue())


class ZeroSetupApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.server = StudioServer(0, data_dir=Path(self.tmp.name), token="secret")
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self._stop, self.server, self.thread)
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    @staticmethod
    def _stop(server: ThreadingHTTPServer, thread: threading.Thread) -> None:
        server.shutdown()
        server.server_close()
        thread.join()

    def call(self, path: str, data: dict[str, Any] | None = None, *, method: str | None = None) -> dict[str, Any]:
        headers = {"Content-Type": "application/json", "Authorization": "Bearer secret"}
        req = urllib.request.Request(
            self.url + path,
            data=json.dumps(data).encode() if data is not None else None,
            headers=headers,
            method=method,
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            return cast(dict[str, Any], json.loads(resp.read()))

    def test_job_interactive_input_bridge(self) -> None:
        prompts_seen: list[tuple[str, str | None]] = []

        def job_fn(_log: Any, _stop: threading.Event) -> dict[str, Any]:
            handler = colab_sdk_adapter.get_interactive_prompt_handler()
            if handler is None:
                raise RuntimeError("Missing registered prompt handler")
            reply = handler("Drive auth required", "https://accounts.google.com/auth")
            prompts_seen.append((reply, "ok"))
            return {"reply": reply.strip()}

        job = self.server.context.jobs.start("test-drive", "Drive test", job_fn)
        job_id = str(job["id"])

        snap: dict[str, Any] = {}
        for _ in range(40):
            snap = self.call(f"/api/jobs/{job_id}?offset=0")
            if snap.get("waitingInput"):
                break
            time.sleep(0.05)

        self.assertTrue(snap.get("waitingInput"))
        self.assertEqual(snap.get("actionUrl"), "https://accounts.google.com/auth")

        after = self.call(f"/api/jobs/{job_id}/input", {"text": "\n"}, method="POST")
        self.assertFalse(after.get("waitingInput"))

        for _ in range(40):
            done = self.call(f"/api/jobs/{job_id}?offset=0")
            if done.get("status") != "running":
                snap = done
                break
            time.sleep(0.05)
        self.assertEqual(snap.get("status"), "succeeded")
        self.assertEqual(len(prompts_seen), 1)

    def test_compute_preflight_auth_and_ssh_key_routes(self) -> None:
        with (
            patch.object(colab_runner, "find_colab_exe", return_value="C:/bin/colab.exe"),
            patch.object(colab_auth, "find_tool", return_value="C:/Windows/System32/OpenSSH/ssh.exe"),
            patch.object(colab_auth, "check_ssh_key_unencrypted", return_value=True),
            patch.object(
                colab_auth,
                "check_google_auth_status",
                return_value={"authenticated": False, "source": "none", "detail": ""},
            ),
        ):
            pf = self.call("/api/compute/preflight")
            self.assertTrue(pf["colabCli"]["ready"])
            self.assertTrue(pf["sshKey"]["ready"])
            self.assertFalse(pf["googleAuth"]["authenticated"])

        with (
            patch.object(colab_auth, "start_google_oauth", return_value={"flowId": "f1", "authUrl": "https://g.co/a"}),
            patch.object(colab_auth, "complete_google_oauth", return_value={"ok": True}),
            patch.object(colab_auth, "logout_google_oauth", return_value={"ok": True}),
        ):
            started = self.call("/api/compute/auth/start", {}, method="POST")
            self.assertEqual(started["flowId"], "f1")
            self.assertTrue(
                self.call("/api/compute/auth/complete", {"flowId": "f1", "code": "abc"}, method="POST")["ok"]
            )
            self.assertTrue(self.call("/api/compute/auth/logout", {}, method="POST")["ok"])

        key_path = Path(self.tmp.name) / "colab_ed25519"
        with patch("comfy_studio.api.routes_compute.ensure_ssh_key", return_value=key_path) as mk:
            res = self.call("/api/compute/ssh-key", {}, method="POST")
            self.assertTrue(res["ok"])
            self.assertEqual(res["path"], str(key_path))
            mk.assert_called_once()

    def test_lora_base_models_config_readiness_and_auto_train(self) -> None:
        models_res = self.call("/api/lora/base-models")
        filenames = {m["filename"] for m in models_res["models"]}
        self.assertIn("waiIllustriousSDXL_v170.safetensors", filenames)
        self.assertIn("noobai-xl-vpred-v1.0.safetensors", filenames)

        created = self.call(
            "/api/lora/projects",
            {
                "name": "style_auto",
                "preset": "locon",
                "triggerWord": "my_style",
                "baseModel": "noobai-xl-vpred-v1.0.safetensors",
            },
            method="POST",
        )["project"]
        self.assertEqual(created["baseModel"], "noobai-xl-vpred-v1.0.safetensors")
        self.assertEqual(created["predictionType"], "v_prediction")

        updated = self.call(
            "/api/lora/projects/style_auto/config",
            {"preset": "lora", "baseModel": "waiIllustriousSDXL_v170.safetensors"},
            method="POST",
        )["project"]
        self.assertEqual(updated["preset"], "lora")
        self.assertEqual(updated["predictionType"], "eps")

        with patch.object(
            colab_auth,
            "build_compute_preflight",
            return_value={
                "colabCli": {"ready": True, "path": "colab", "error": ""},
                "sshClient": {"ready": True, "path": "ssh"},
                "sshKey": {"ready": True, "path": "k"},
                "googleAuth": {"authenticated": False, "source": "none", "detail": ""},
                "hfTokenConfigured": False,
                "manifestReady": True,
            },
        ):
            readiness = self.call("/api/lora/projects/style_auto/colab/readiness")
            self.assertEqual(readiness["local"]["baseModel"], "waiIllustriousSDXL_v170.safetensors")
            self.assertIsNone(readiness["remote"])

        # Add one synthetic tagged raw image cleanly so auto-train runs prepare -> sync -> setup -> train -> deploy
        raw_dir = Path(self.tmp.name) / "lora_projects" / "style_auto" / "01_raw" / "default"
        raw_dir.mkdir(parents=True, exist_ok=True)
        img_path = raw_dir / "001.png"
        Image.new("RGB", (512, 512), (50, 90, 130)).save(img_path)
        sha = hashlib.sha256(img_path.read_bytes()).hexdigest()
        reports_dir = Path(self.tmp.name) / "lora_projects" / "style_auto" / "03_reports"
        reports_dir.mkdir(parents=True, exist_ok=True)
        (reports_dir / "raw_tags.json").write_text(
            json.dumps({"images": {sha: {"categories": {"general": {"1girl": 0.9, "solo": 0.85}}}}}),
            encoding="utf-8",
        )

        call_order: list[str] = []

        def _stub(tag: str, val: str = "OK") -> Any:
            def _fn(**_kwargs: object) -> str:
                call_order.append(tag)
                return val

            return _fn

        sess_obj = colab_runner.SessionInfo(name="comfy-l4", endpoint="ep1", hardware="L4", shape="Std", variant="GPU")
        with ExitStack() as stack:
            stack.enter_context(patch.object(colab_runner, "list_sessions", return_value=[sess_obj]))
            stack.enter_context(patch.object(colab_runner, "check_drive_mounted", return_value=True))
            stack.enter_context(patch.object(colab_ops, "colab_sync", side_effect=_stub("sync")))
            stack.enter_context(patch.object(colab_ops, "colab_init", side_effect=_stub("init")))
            stack.enter_context(patch.object(colab_ops, "colab_push_dataset", side_effect=_stub("push")))
            stack.enter_context(
                patch(
                    "comfy_studio.api.lora_auto_train.probe_colab_training_readiness",
                    return_value={"venvReady": False, "sdScriptsReady": False},
                )
            )
            stack.enter_context(patch.object(colab_ops, "colab_setup", side_effect=_stub("setup")))
            stack.enter_context(patch.object(colab_ops, "colab_train", side_effect=_stub("train", "DONE")))
            stack.enter_context(patch.object(colab_ops, "colab_deploy_lora", side_effect=_stub("deploy")))

            job = self.call(
                "/api/lora/projects/style_auto/colab/auto-train",
                {"gpu": "L4", "targetSteps": 100},
                method="POST",
            )["job"]
            snap: dict[str, Any] = {}
            for _ in range(60):
                snap = self.call(f"/api/jobs/{job['id']}?offset=0")
                if snap.get("status") != "running":
                    break
                time.sleep(0.05)

        self.assertEqual(snap.get("status"), "succeeded", snap.get("error"))
        self.assertEqual(call_order, ["sync", "init", "push", "setup", "train", "deploy"])
        self.assertEqual(self.call("/api/lora/projects/style_auto")["project"]["targetSteps"], 100)

        with patch.object(colab_ops, "colab_train", side_effect=_stub("train_direct", "DONE")):
            job2 = self.call(
                "/api/lora/projects/style_auto/colab/train",
                {"session": "comfy-l4", "targetSteps": 1600, "resume": True},
                method="POST",
            )["job"]
            for _ in range(40):
                if self.call(f"/api/jobs/{job2['id']}?offset=0").get("status") != "running":
                    break
                time.sleep(0.05)
        self.assertEqual(self.call("/api/lora/projects/style_auto")["project"]["targetSteps"], 1600)
        with self.assertRaises(ValueError):
            persist_project_target_steps(Path(self.tmp.name) / "lora_projects" / "style_auto", 10)

    def test_remote_probe_and_poll_scripts_extract_target_and_resume_context(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            work, proj = root / "work", root / "proj"
            (work / "output").mkdir(parents=True)
            proj.mkdir(parents=True)
            (work / "output" / "train_config.toml").write_text(
                "[training_arguments]\nmax_train_epochs = 54\n", encoding="utf-8"
            )
            (proj / "project.toml").write_text("target_steps = 1600\n", encoding="utf-8")
            log_text = (
                "[run_train] Resuming demo-000033-state: epoch 33/54 (step 1023/1620) -> epoch 34\n"
                + ("filler-header-line\n" * 15)
                + "steps:   1%| | 10/1674 [01:03<2:57:20, 6.39s/it, avr_loss=0.0818]\repoch 34/54\n"
                + "2026-12-03 01:21:42 INFO     epoch is incremented. current_epoch: dataset.py:551\n"
                + "                             46, epoch: 47\n"
                + ("filler-tail-line\n" * 15)
                + "steps:  24%|██▍ | 405/1674 [40:58<2:08:24,  6.07s/it, avr_loss=0.0958]\r"
            )
            log_file = work / "train.log"
            log_file.write_text(log_text, encoding="utf-8")
            probe_s = colab_remote_scripts.build_probe_script(
                work_dir=str(work), proj_dir=str(proj), drive_root=str(root), base_model="base.safetensors"
            )
            probe_out = subprocess.check_output([sys.executable, "-c", probe_s], text=True)
            probe = json.loads(probe_out.split("LORA_PROBE_BEGIN\n", 1)[1].split("\nLORA_PROBE_END", 1)[0])
            self.assertEqual((probe["trainTargetEpochs"], probe["trainTargetSteps"]), (54, 1600))
            prog = probe["trainProgress"]
            self.assertEqual((prog["resumed"], prog["resumeBaseStep"], prog["sessionStep"]), (True, 1023, 405))
            self.assertEqual((prog["cumulativeStep"], prog["totalSteps"], prog["currentEpoch"]), (1428, 1674, 47))
            poll_s = colab_remote_scripts.build_poll_script(work_dir=str(work), byte_offset=0, tail_bytes=120)
            poll_out = subprocess.check_output([sys.executable, "-c", poll_s], text=True)
            poll = json.loads(poll_out.split("LORA_POLL_BEGIN\n", 1)[1].split("\nLORA_POLL_END", 1)[0])
            self.assertIn("[run_train] Resuming demo-000033-state", poll["chunk"])
            self.assertIn("epoch 47/54", poll["chunk"])
            self.assertEqual(poll["nextOffset"], log_file.stat().st_size)


if __name__ == "__main__":
    unittest.main()
