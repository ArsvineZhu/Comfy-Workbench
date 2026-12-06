from __future__ import annotations

import os
from pathlib import Path
from typing import ClassVar

from _studio_test_helpers import FakeComfyServer, StudioTestCase, sample_png_bytes
from comfy_studio.studio.types import StudioApiError


class StudioTransportTests(StudioTestCase):
    def test_binary_upload_reuses_existing_asset_and_repairs_missing_blob(self) -> None:
        comfy_root = self.setup_mock_comfy_root()
        data = sample_png_bytes((48, 32))
        route = "/api/studio/media/upload?filename=%E6%96%B0%E5%9B%BE.png"
        first = self.call(route, data)
        blob = self.server.context.image_path(str(first["sha256"]))
        staged = comfy_root / "input" / str(first["relativePath"])
        for path in (blob, staged):
            os.utime(path, (1_700_000_000, 1_700_000_000))
        timestamp = (blob.stat().st_mtime_ns, staged.stat().st_mtime_ns)

        second = self.call(route, data)
        self.assertEqual(second["sha256"], first["sha256"])
        self.assertEqual((blob.stat().st_mtime_ns, staged.stat().st_mtime_ns), timestamp)

        blob.write_bytes(b"truncated")
        third = self.call(route, data)
        self.assertEqual(third["sha256"], first["sha256"])
        self.assertEqual(blob.read_bytes(), data)
        blob.unlink()
        self.call(route, data)
        self.assertEqual(blob.read_bytes(), data)

    def test_downloads_share_a_connection_and_leave_complete_output_on_failure(self) -> None:
        data = sample_png_bytes()

        class ComfyWithKeepAlive(FakeComfyServer):
            protocol_version = "HTTP/1.1"
            connections: ClassVar[list[int]] = []

            def do_GET(self) -> None:
                self.connections.append(self.client_address[1])
                self.send_response(200)
                self.send_header("Content-Type", "image/png")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                if "truncated.png" in self.path:
                    self.wfile.write(data[:8])
                    self.close_connection = True
                else:
                    self.wfile.write(data)

        url = self.start_http_server(ComfyWithKeepAlive)
        bridge = self.server.context.comfy_bridge
        scratch = Path(self.tmp.name) / "scratch"
        destination = scratch / "output.png"
        self.assertEqual(bridge.fetch_view("output.png", base_url=url)[0], data)
        bridge.download_view("output.png", "", "output", destination, base_url=url)
        self.assertEqual(destination.read_bytes(), data)
        self.assertEqual(len(set(ComfyWithKeepAlive.connections)), 1)

        with self.assertRaises(StudioApiError):
            bridge.download_view("truncated.png", "", "output", destination, base_url=url)
        self.assertEqual(destination.read_bytes(), data)
        self.assertEqual(list(scratch.iterdir()), [destination])
        self.assertEqual(bridge.fetch_view("output.png", base_url=url)[0], data)
