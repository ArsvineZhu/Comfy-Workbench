"""Unit tests for the standalone Colab NVMe stager."""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import sys
import tempfile
import threading
import types
import unittest
from http.server import BaseHTTPRequestHandler
from unittest import mock

from comfy_kit.cloud.remote import nvme_stager
from helpers import start_http_server, stop_http_server


class TestNvmeStager(unittest.TestCase):
    def test_skeleton_promotion_preserves_cold_symlinks_and_idempotency(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            drive_models = root / "drive_models"
            nvme_models = root / "nvme_models"
            (drive_models / "checkpoints").mkdir(parents=True)
            hot_bytes = b"hot-model-payload\n" * 64
            cold_bytes = b"cold-model-payload\n" * 64
            (drive_models / "checkpoints/hot.safetensors").write_bytes(hot_bytes)
            (drive_models / "checkpoints/cold.safetensors").write_bytes(cold_bytes)

            nvme_models.mkdir(parents=True)
            dangling = nvme_models / "checkpoints"
            dangling.mkdir()
            (dangling / "gone.safetensors").symlink_to(drive_models / "checkpoints/missing.safetensors")

            cfg: dict[str, object] = {
                "drive_models": str(drive_models),
                "nvme_models": str(nvme_models),
                "stage_profile": "cunnylite",
                "stage_source": "drive",
                "stage_models": [
                    {
                        "id": "hot",
                        "rel": "checkpoints/hot.safetensors",
                        "url": "",
                        "source": "hf",
                        "bytes": len(hot_bytes),
                        "sha256": hashlib.sha256(hot_bytes).hexdigest(),
                        "tier": 0,
                    }
                ],
            }
            self.assertEqual(nvme_stager.stage_models(cfg), 0)

            hot_dst = nvme_models / "checkpoints/hot.safetensors"
            cold_dst = nvme_models / "checkpoints/cold.safetensors"
            self.assertTrue(nvme_stager.is_real_nvme_file(hot_dst, len(hot_bytes)))
            self.assertEqual(hot_dst.read_bytes(), hot_bytes)
            self.assertTrue(cold_dst.is_symlink())
            self.assertEqual(cold_dst.read_bytes(), cold_bytes)
            self.assertFalse((dangling / "gone.safetensors").exists())
            self.assertEqual(list((root / nvme_stager.STAGING_DIR_NAME).glob("*.part")), [])

            status = json.loads((root / nvme_stager.STATUS_FILENAME).read_text(encoding="utf-8"))
            self.assertEqual((status["state"], status["promoted_drive"]), ("done", 1))

            self.assertEqual(nvme_stager.stage_models(cfg), 0)
            status2 = json.loads((root / nvme_stager.STATUS_FILENAME).read_text(encoding="utf-8"))
            self.assertEqual((status2["cached_files"], status2["promoted_drive"]), (1, 0))

    def test_multistream_range_download_strips_auth_and_guards_cdn_refresh(self) -> None:
        payload = bytes((i * 37 + 10) % 256 if i % 11 != 0 else 10 for i in range(160_000))
        digest = hashlib.sha256(payload).hexdigest()
        saw_cdn_auth: list[str] = []
        recorded_ranges: list[str] = []
        hub_hits = 0
        lock = threading.Lock()
        first_403_barrier = threading.Barrier(2, timeout=2.0)
        tripped_403: set[str] = set()

        class CdnHandler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                auth = self.headers.get("Authorization")
                if auth:
                    with lock:
                        saw_cdn_auth.append(auth)
                    self.send_error(403, "Unexpected auth header")
                    return
                rng = self.headers.get("Range") or ""
                if self.path == "/cdn/v1" and rng != "bytes=0-0":
                    # Hold two concurrent worker threads on stale v1 so both hit 403 at once.
                    first_403_barrier.wait()
                    self.send_error(403, "Expired signed URL")
                    return
                spec = rng.removeprefix("bytes=")
                with lock:
                    recorded_ranges.append(spec)
                s_str, e_str = spec.split("-", 1)
                start, end = int(s_str), int(e_str)
                body = payload[start : end + 1]
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {start}-{end}/{len(payload)}")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:
                _ = (format, args)

        cdn_srv, cdn_thread, cdn_base = start_http_server(CdnHandler)

        class HubHandler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                nonlocal hub_hits
                if self.headers.get("Authorization") != "Bearer hf_test_secret":
                    self.send_error(401, "Missing hub bearer token")
                    return
                with lock:
                    hub_hits += 1
                    ver = "v1" if hub_hits == 1 else "v2"
                    tripped_403.add(ver)
                self.send_response(302)
                self.send_header("Location", f"{cdn_base}/cdn/{ver}")
                self.end_headers()

            def log_message(self, format: str, *args: object) -> None:
                _ = (format, args)

        hub_srv, hub_thread, hub_base = start_http_server(HubHandler)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                part = pathlib.Path(tmp) / "model.part"
                written = nvme_stager.download_hf_multistream(
                    f"{hub_base}/org/repo/resolve/main/model.safetensors",
                    part,
                    len(payload),
                    digest,
                    hf_token="hf_test_secret",
                    streams=2,
                    chunk_bytes=80_000,
                    timeout=5.0,
                )
                self.assertEqual(written, len(payload))
                self.assertEqual(part.read_bytes(), payload)
                self.assertEqual(saw_cdn_auth, [])
                # Initial probe + one coordinated refresh (two workers on v1 must refresh once total).
                self.assertEqual(hub_hits, 2)
                self.assertGreaterEqual(len(recorded_ranges), 2)
        finally:
            stop_http_server(hub_srv, hub_thread)
            stop_http_server(cdn_srv, cdn_thread)

    def test_hf_fallback_to_drive_and_concurrent_headroom_reservation(self) -> None:
        good_a = b"drive-fallback-429-" * 32
        good_b = b"drive-fallback-badsha-" * 32

        class FlakyHandler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                if self.path == "/fail429":
                    self.send_error(429, "Rate limited")
                    return
                bad = b"X" * len(good_b)
                self.send_response(200)
                self.send_header("Content-Length", str(len(bad)))
                self.end_headers()
                self.wfile.write(bad)

            def log_message(self, format: str, *args: object) -> None:
                _ = (format, args)

        srv, thread, base_url = start_http_server(FlakyHandler)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = pathlib.Path(tmp)
                drive_models = root / "drive_models"
                nvme_models = root / "nvme_models"
                (drive_models / "loras").mkdir(parents=True)
                (drive_models / "loras/a.safetensors").write_bytes(good_a)
                (drive_models / "loras/b.safetensors").write_bytes(good_b)

                cfg: dict[str, object] = {
                    "drive_models": str(drive_models),
                    "nvme_models": str(nvme_models),
                    "stage_profile": "cunnylite",
                    "stage_source": "hf",
                    "stage_models": [
                        {
                            "id": "a",
                            "rel": "loras/a.safetensors",
                            "url": f"{base_url}/fail429",
                            "source": "hf",
                            "bytes": len(good_a),
                            "sha256": hashlib.sha256(good_a).hexdigest(),
                            "tier": 0,
                        },
                        {
                            "id": "b",
                            "rel": "loras/b.safetensors",
                            "url": f"{base_url}/badsha",
                            "source": "hf",
                            "bytes": len(good_b),
                            "sha256": hashlib.sha256(good_b).hexdigest(),
                            "tier": 0,
                        },
                    ],
                }
                self.assertEqual(nvme_stager.stage_models(cfg), 0)
                self.assertEqual((nvme_models / "loras/a.safetensors").read_bytes(), good_a)
                self.assertEqual((nvme_models / "loras/b.safetensors").read_bytes(), good_b)
                status = json.loads((root / nvme_stager.STATUS_FILENAME).read_text(encoding="utf-8"))
                self.assertEqual((status["fallback_files"], status["promoted_drive"]), (2, 2))

                # Concurrent 1.5 GiB Drive copies under 10 GiB free (8 GiB headroom): only 1 fits at once.
                drive_res = root / "drive_res"
                nvme_res = root / "nvme_res"
                (drive_res / "checkpoints").mkdir(parents=True)
                (drive_res / "checkpoints/first.safetensors").write_bytes(b"A" * 16)
                (drive_res / "checkpoints/second.safetensors").write_bytes(b"B" * 16)
                gib = 1024**3
                large_bytes = int(1.5 * gib)
                cfg_res: dict[str, object] = {
                    "drive_models": str(drive_res),
                    "nvme_models": str(nvme_res),
                    "stage_profile": "cunnylite",
                    "stage_source": "drive",
                    "stage_models": [
                        {
                            "id": "first",
                            "rel": "checkpoints/first.safetensors",
                            "source": "drive",
                            "bytes": large_bytes,
                            "tier": 0,
                        },
                        {
                            "id": "second",
                            "rel": "checkpoints/second.safetensors",
                            "source": "drive",
                            "bytes": large_bytes,
                            "tier": 0,
                        },
                    ],
                }
                fake_usage = types.SimpleNamespace(total=50 * gib, used=40 * gib, free=10 * gib)
                entered = threading.Event()
                low_disk_seen = threading.Event()
                allow_exit = threading.Event()
                orig_write_status = nvme_stager.write_status

                def _slow_copy(src: pathlib.Path, part_path: pathlib.Path, expected_bytes: int = 0) -> int:
                    entered.set()
                    allow_exit.wait(timeout=2.0)
                    part_path.parent.mkdir(parents=True, exist_ok=True)
                    part_path.write_bytes(src.read_bytes())
                    return expected_bytes

                def _wrapped_write_status(status_path: pathlib.Path, data: dict[str, object]) -> None:
                    orig_write_status(status_path, data)
                    skipped = data.get("skipped_low_disk")
                    if isinstance(skipped, int) and skipped >= 1:
                        low_disk_seen.set()

                with (
                    mock.patch("shutil.disk_usage", return_value=fake_usage),
                    mock.patch.object(nvme_stager, "copy_from_drive", side_effect=_slow_copy),
                    mock.patch.object(nvme_stager, "write_status", side_effect=_wrapped_write_status),
                ):
                    t = threading.Thread(target=lambda: nvme_stager.stage_models(cfg_res))
                    t.start()
                    self.assertTrue(entered.wait(timeout=2.0))
                    self.assertTrue(low_disk_seen.wait(timeout=2.0))
                    allow_exit.set()
                    t.join(timeout=3.0)

                low_status = json.loads((root / nvme_stager.STATUS_FILENAME).read_text(encoding="utf-8"))
                self.assertEqual((low_status["skipped_low_disk"], low_status["promoted_drive"]), (1, 1))
                targets = (nvme_res / "checkpoints/first.safetensors", nvme_res / "checkpoints/second.safetensors")
                self.assertEqual(sum(1 for p in targets if p.is_symlink()), 1)
                self.assertEqual(sum(1 for p in targets if p.is_file() and not p.is_symlink()), 1)
        finally:
            stop_http_server(srv, thread)

    def test_nvme_stager_lock_and_main_usage(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lock_path = pathlib.Path(tmp) / nvme_stager.LOCK_FILENAME
            fd = nvme_stager.acquire_lock(lock_path)
            self.assertIsNotNone(fd)
            assert fd is not None
            try:
                if sys.platform != "win32":
                    self.assertIsNone(nvme_stager.acquire_lock(lock_path))
            finally:
                os.close(fd)
        self.assertEqual(nvme_stager.main([]), 2)


if __name__ == "__main__":
    unittest.main()
