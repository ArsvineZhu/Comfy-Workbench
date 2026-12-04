"""Tests for NoobAI V-Prediction training flags, A100 VRAM tiering, and remote runtime probing."""

from __future__ import annotations

import io
import subprocess
import tarfile
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from comfy_studio.lora import colab_ops
from comfy_studio.lora.project import init_project
from comfy_studio.lora.remote import runtime_probe
from comfy_studio.lora.train_builder import build_train_plan


class LoraVPredAndVramTests(unittest.TestCase):
    def _make_dataset(self, root: Path, *, prediction_type: str, count: int = 10) -> None:
        paths = init_project(root, name="vpred_demo", preset="locon", prediction_type=prediction_type)
        paths.dataset_subset_dir.mkdir(parents=True, exist_ok=True)
        for idx in range(count):
            img_path = paths.dataset_subset_dir / f"{idx:04d}.png"
            Image.new("RGB", (64, 64), (idx * 20 % 255, 90, 180)).save(img_path)
            img_path.with_suffix(".txt").write_text("1girl, solo\n", encoding="utf-8")

    def test_vpred_enables_scale_loss_and_zero_noise_offset_while_eps_does_not(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            vp_dir = Path(tmp) / "vp"
            self._make_dataset(vp_dir, prediction_type="v_prediction", count=4)
            vp_plan = build_train_plan(vp_dir, target_steps=200)
            self.assertTrue(vp_plan.scale_v_pred_loss)
            vp_toml = tomllib.loads(vp_plan.train_config_path.read_text(encoding="utf-8"))
            self.assertTrue(vp_toml["model_arguments"]["v_parameterization"])
            self.assertTrue(vp_toml["model_arguments"]["zero_terminal_snr"])
            self.assertTrue(vp_toml["training_arguments"]["scale_v_pred_loss_like_noise_pred"])
            self.assertEqual(vp_toml["training_arguments"]["noise_offset"], 0.0)

            eps_dir = Path(tmp) / "eps"
            self._make_dataset(eps_dir, prediction_type="eps", count=4)
            eps_plan = build_train_plan(eps_dir, target_steps=200)
            self.assertFalse(eps_plan.scale_v_pred_loss)
            eps_toml = tomllib.loads(eps_plan.train_config_path.read_text(encoding="utf-8"))
            self.assertFalse(eps_toml["model_arguments"]["v_parameterization"])
            self.assertNotIn("scale_v_pred_loss_like_noise_pred", eps_toml["training_arguments"])

    def test_high_vram_a100_tier_vs_standard_tier(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            proj_dir = Path(tmp) / "a100"
            self._make_dataset(proj_dir, prediction_type="v_prediction", count=10)

            a100_plan = build_train_plan(proj_dir, target_steps=200, gpu_vram_mib=40960)
            self.assertEqual((a100_plan.batch_size, a100_plan.grad_accum), (4, 1))
            self.assertFalse(a100_plan.gradient_checkpointing)
            self.assertEqual(a100_plan.optimizer_type, "AdamW")
            a100_toml = tomllib.loads(a100_plan.train_config_path.read_text(encoding="utf-8"))
            self.assertFalse(a100_toml["training_arguments"]["gradient_checkpointing"])
            self.assertEqual(a100_toml["optimizer_arguments"]["optimizer_type"], "AdamW")
            self.assertEqual(a100_toml["optimizer_arguments"]["optimizer_args"], ["fused=True"])

            for vram in (24576, None):
                std_plan = build_train_plan(proj_dir, target_steps=200, gpu_vram_mib=vram)
                self.assertEqual((std_plan.batch_size, std_plan.grad_accum), (2, 2))
                self.assertTrue(std_plan.gradient_checkpointing)
                self.assertEqual(std_plan.optimizer_type, "AdamW8bit")
                std_toml = tomllib.loads(std_plan.train_config_path.read_text(encoding="utf-8"))
                self.assertTrue(std_toml["training_arguments"]["gradient_checkpointing"])
                self.assertEqual(std_toml["optimizer_arguments"]["optimizer_type"], "AdamW8bit")
                self.assertNotIn("optimizer_args", std_toml["optimizer_arguments"])

    def test_runtime_probe_and_toolchain_tarball_includes_runtime_probe(self) -> None:
        with patch("subprocess.check_output", return_value="NVIDIA A100-SXM4-40GB, 40960\nTesla T4, 15360\n"):
            self.assertEqual(runtime_probe.query_gpu_info(), ("NVIDIA A100-SXM4-40GB", 40960))
        with patch("subprocess.check_output", side_effect=subprocess.SubprocessError("no nvidia-smi")):
            self.assertEqual(runtime_probe.query_gpu_info(), ("unknown", 0))

        archive = colab_ops.build_lora_toolchain_tar_gz()
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
            names = tar.getnames()
        self.assertIn("src/comfy_studio/lora/remote/runtime_probe.py", names)


if __name__ == "__main__":
    unittest.main()
