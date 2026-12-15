from __future__ import annotations

import sys
import tempfile
import tomllib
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

    def test_resume_without_steps_per_epoch_infers_deterministic_fallback_from_dataset_toml(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proj_dir = root / "proj"
            drive_root = root / "drive"
            work_dir = root / "work"
            subset = proj_dir / "02_dataset" / "1_subject"
            subset.mkdir(parents=True)
            for idx in range(9):
                (subset / f"sample_{idx}.png").write_bytes(b"img")
                (subset / f"sample_{idx}.txt").write_text("1girl", encoding="utf-8")
            state_dir = proj_dir / "04_output" / "checkpoints" / "demo-000010-state"
            state_dir.mkdir(parents=True)
            for name in ("model.safetensors", "optimizer.bin", "scheduler.bin"):
                (state_dir / name).write_bytes(b"ok")
            ds_toml = proj_dir / "04_output" / "dataset.toml"
            ds_toml.write_text(
                "[general]\nresolution = 1024\n\n[[datasets]]\nbatch_size = 3\n\n"
                '[[datasets.subsets]]\nnum_repeats = 6\nimage_dir = "/content/lora_work/proj/dataset/1_subject"\n',
                encoding="utf-8",
            )
            cfg_path = proj_dir / "04_output" / "train_config.toml"
            cfg_path.write_text(
                f'[dataset_arguments]\ndataset_config = "{ds_toml.as_posix()}"\n\n'
                "[training_arguments]\nmax_train_epochs = 50\nmax_train_steps = 900\n",
                encoding="utf-8",
            )
            model_path = drive_root / "models" / "checkpoints" / "base.safetensors"
            model_path.parent.mkdir(parents=True)
            model_path.write_bytes(b"ckpt")
            venv_dir = root / "venv"
            (venv_dir / "bin").mkdir(parents=True)
            (venv_dir / "bin" / "accelerate").write_bytes(b"acc")
            sd_dir = root / "sd-scripts"
            sd_dir.mkdir()
            (sd_dir / "sdxl_train_network.py").write_text("# stub\n", encoding="utf-8")

            train_doc = tomllib.loads(cfg_path.read_text(encoding="utf-8"))
            inferred = run_train.infer_steps_per_epoch_from_dataset_toml(
                train_doc,
                cfg_path,
                proj_dir,
                subset,
            )
            self.assertEqual(inferred, 18)  # (6 repeats * 9 images) // batch_size 3

            captured_cmd: list[str] = []

            def fake_popen(cmd: list[str], **_kwargs: object) -> mock.Mock:
                captured_cmd.extend(cmd)
                proc = mock.Mock()
                proc.stdout = iter(["step 180/900 loss=0.05\n"])
                proc.wait.return_value = 0
                return proc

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
                "--work-dir",
                str(work_dir),
                "--min-free-vram-mib",
                "18000",
                "--resume",
            ]
            with (
                mock.patch.object(sys, "argv", argv),
                mock.patch.object(run_train, "VENV_DIR", venv_dir),
                mock.patch.object(run_train, "SD_SCRIPTS_DIR", sd_dir),
                mock.patch.object(run_train, "ensure_vram_handoff", return_value=None),
                mock.patch.object(run_train, "restore_comfy"),
                mock.patch.object(run_train, "query_gpu_info", return_value=("L4", 22500)),
                mock.patch.object(run_train, "probe_venv_torch", return_value="torch=2.15"),
                mock.patch.object(run_train.subprocess, "Popen", side_effect=fake_popen),
            ):
                run_train.main()
            self.assertTrue(any(arg.endswith("demo-000010-state") for arg in captured_cmd))


if __name__ == "__main__":
    unittest.main()
