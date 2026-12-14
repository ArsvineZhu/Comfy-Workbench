"""Unit tests for remote Colab LoRA runner lifecycle invariants."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from workbench_worker.colab.remote import run_train


class RunTrainLifecycleTests(unittest.TestCase):
    def test_early_exit_completed_resume_still_restores_comfy(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proj_dir = root / "proj"
            drive_root = root / "drive"
            (proj_dir / "02_dataset" / "1_subject").mkdir(parents=True)
            state_dir = proj_dir / "04_output" / "checkpoints" / "demo-000085-state"
            state_dir.mkdir(parents=True)
            for name in ("model.safetensors", "optimizer.bin", "scheduler.bin"):
                (state_dir / name).write_bytes(b"ok")

            cfg_path = proj_dir / "04_output" / "train_config.toml"
            cfg_path.write_text('[training_arguments]\nmixed_precision = "bf16"\n', encoding="utf-8")
            model_path = drive_root / "models" / "checkpoints" / "base.safetensors"
            model_path.parent.mkdir(parents=True)
            model_path.write_bytes(b"ckpt")

            saved_token = (["python", "main.py"], "/content/ComfyUI")
            argv = [
                "run_train",
                "--project-dir",
                str(proj_dir),
                "--drive-root",
                str(drive_root),
                "--train-config",
                str(cfg_path),
                "--base-model",
                "base.safetensors",
                "--min-free-vram-mib",
                "18000",
                "--steps-per-epoch",
                "27",
                "--max-train-epochs",
                "200",
                "--total-steps",
                "2000",
                "--resume",
            ]
            with (
                mock.patch.object(sys, "argv", argv),
                mock.patch.object(run_train, "ensure_vram_handoff", return_value=saved_token) as handoff_mock,
                mock.patch.object(run_train, "restore_comfy") as restore_mock,
                mock.patch.object(run_train, "query_gpu_info", return_value=("A100", 40960)),
                mock.patch.object(run_train, "probe_venv_torch", return_value="torch=2.15"),
                self.assertRaises(SystemExit) as exc,
            ):
                run_train.main()

            self.assertEqual(exc.exception.code, 2)
            handoff_mock.assert_called_once_with(min_free_vram_mib=18000)
            restore_mock.assert_called_once_with(saved_token)


if __name__ == "__main__":
    unittest.main()
