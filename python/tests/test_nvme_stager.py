from __future__ import annotations

import hashlib
import http.server
import json
import tempfile
import threading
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
            with self.assertRaises(ValueError):
                _ = nvme_stager.stage_models(cfg_drive_loras)
            (root / "workbench_tuning.json").write_text(json.dumps(_STAGER_TUNING), encoding="utf-8")
            self.assertEqual(nvme_stager.stage_models(cfg_drive_loras), 0)
            staged_lora = nvme_models / "loras" / "my_locon_v1.safetensors"
            staged_ckpt = nvme_models / "checkpoints" / "other_ckpt.safetensors"
            self.assertFalse(staged_lora.is_symlink())
            self.assertTrue(staged_lora.is_file())
            self.assertEqual(staged_lora.read_bytes(), b"locon-weights")
            self.assertTrue(staged_ckpt.is_symlink())

    def test_download_hf_multistream_fetches_ranges_and_refreshes_expired_cdn(self) -> None:
        payload = b"".join(bytes([idx % 251]) * 64 for idx in range(16))
        expected_sha = hashlib.sha256(payload).hexdigest()
        state = {"cdn_ver": 1, "expired_once": False}
        lock = threading.Lock()

        class RangeCdnHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                rng = self.headers.get("Range") or ""
                if self.path == "/resolve/model.safetensors":
                    with lock:
                        ver = state["cdn_ver"]
                    self.send_response(302)
                    self.send_header("Location", f"/cdn-v{ver}/model.safetensors")
                    self.end_headers()
                    return
                with lock:
                    if self.path == "/cdn-v1/model.safetensors" and rng != "bytes=0-0" and not state["expired_once"]:
                        state["expired_once"] = True
                        state["cdn_ver"] = 2
                        self.send_response(403)
                        self.end_headers()
                        return
                start_s, end_s = rng.removeprefix("bytes=").split("-", 1)
                start = int(start_s)
                end = int(end_s)
                chunk = payload[start : end + 1]
                self.send_response(206)
                self.send_header("Content-Length", str(len(chunk)))
                self.end_headers()
                self.wfile.write(chunk)

            def log_message(self, format: str, *args: object) -> None:
                _ = (format, args)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), RangeCdnHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                part_path = Path(tmp) / "model.safetensors.part"
                written = nvme_stager.download_hf_multistream(
                    f"http://127.0.0.1:{server.server_address[1]}/resolve/model.safetensors",
                    part_path,
                    len(payload),
                    expected_sha,
                    streams=3,
                    chunk_bytes=256,
                    io_block_bytes=128,
                    timeout=5.0,
                )
                self.assertEqual(written, len(payload))
                self.assertEqual(part_path.read_bytes(), payload)
                self.assertTrue(state["expired_once"])
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
