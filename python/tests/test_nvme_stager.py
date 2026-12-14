"""Offline tests for remote NVMe model pre-warming and Drive LoRA promotion."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import NamedTuple
from unittest.mock import patch

from workbench_worker.colab.remote import nvme_stager


class _DiskUsage(NamedTuple):
    total: int
    used: int
    free: int


_STAGER_TUNING: dict[str, object] = {
    "minFreeHeadroomBytes": 8 * (1024**3),
    "hfDirectMinBytes": 500 * (1024**2),
    "driveCopyBufBytes": 8 * (1024**2),
    "hfChunkBytes": 64 * (1024**2),
    "hfIoBlockBytes": 1024 * 1024,
    "hfStreamsPerFile": 4,
    "hfFileWorkers": 2,
    "driveFileWorkers": 4,
    "httpTimeoutS": 30.0,
}


class NvmeStagerTests(unittest.TestCase):
    def test_stage_drive_loras_promotes_only_custom_loras_and_reads_workbench_tuning(self) -> None:
        fake_usage = _DiskUsage(total=64 * 1024**3, used=0, free=64 * 1024**3)
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.object(nvme_stager.shutil, "disk_usage", return_value=fake_usage),
        ):
            root = Path(tmp)
            drive_models = root / "drive" / "models"
            nvme_models = root / "nvme_models"
            (drive_models / "loras").mkdir(parents=True)
            (drive_models / "checkpoints").mkdir(parents=True)

            custom_lora = drive_models / "loras" / "my_locon_v1.safetensors"
            extra_ckpt = drive_models / "checkpoints" / "other_ckpt.safetensors"
            custom_lora.write_bytes(b"locon-weights")
            extra_ckpt.write_bytes(b"ckpt-weights")

            cfg_none_off: dict[str, object] = {
                "drive_models": str(drive_models),
                "nvme_models": str(nvme_models),
                "stage_profile": "none",
                "stage_drive_loras": False,
                "stage_source": "drive",
                "stage_models": [],
            }
            self.assertEqual(nvme_stager.stage_models(cfg_none_off), 0)
            self.assertTrue((nvme_models / "loras" / "my_locon_v1.safetensors").is_symlink())
            self.assertTrue((nvme_models / "checkpoints" / "other_ckpt.safetensors").is_symlink())

            cfg_drive_loras: dict[str, object] = {
                "drive_models": str(drive_models),
                "nvme_models": str(nvme_models),
                "stage_profile": "none",
                "stage_drive_loras": True,
                "stage_source": "drive",
                "stage_models": [],
            }
            # Without workbench_tuning.json or inline tuning, active staging rejects missing tuning values.
            with self.assertRaises(ValueError):
                _ = nvme_stager.stage_models(cfg_drive_loras)

            # Writing workbench_tuning.json in work_dir enables promotion cleanly.
            (root / "workbench_tuning.json").write_text(json.dumps(_STAGER_TUNING), encoding="utf-8")
            self.assertEqual(nvme_stager.stage_models(cfg_drive_loras), 0)
            staged_lora = nvme_models / "loras" / "my_locon_v1.safetensors"
            staged_ckpt = nvme_models / "checkpoints" / "other_ckpt.safetensors"
            self.assertFalse(staged_lora.is_symlink())
            self.assertTrue(staged_lora.is_file())
            self.assertEqual(staged_lora.read_bytes(), b"locon-weights")
            self.assertTrue(staged_ckpt.is_symlink())


if __name__ == "__main__":
    unittest.main()
