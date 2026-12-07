"""Character colors are extracted locally and cached with their image."""

from __future__ import annotations

import io
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from math import dist
from pathlib import Path
from unittest.mock import patch

from PIL import Image, ImageDraw

from _studio_test_helpers import StudioTestCase
from comfy_studio.services.character_colors import CharacterColorWorker


def character_image() -> bytes:
    image = Image.new("RGBA", (160, 200), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    draw.rectangle((32, 20, 127, 90), fill=(80, 160, 215, 255))
    draw.rectangle((24, 85, 135, 180), fill=(22, 34, 58, 255))
    draw.rectangle((65, 70, 95, 105), fill=(220, 70, 48, 255))
    data = io.BytesIO()
    image.save(data, format="PNG")
    return data.getvalue()


def opaque_character_image() -> bytes:
    image = Image.new("RGBA", (800, 1424), (220, 228, 233, 255))
    draw = ImageDraw.Draw(image)
    draw.ellipse((230, 110, 560, 480), fill=(80, 160, 215, 255))
    draw.polygon(((150, 1380), (245, 500), (555, 500), (690, 1380)), fill=(22, 34, 58, 255))
    draw.rectangle((330, 470, 460, 610), fill=(220, 70, 48, 255))
    data = io.BytesIO()
    image.save(data, format="PNG")
    return data.getvalue()


def has_nearby_color(colors: list[str], expected: tuple[int, int, int], tolerance: float = 20) -> bool:
    return any(dist(tuple(bytes.fromhex(color[1:])), expected) < tolerance for color in colors)


class CharacterColorsTests(StudioTestCase):
    def test_extraction_persists_per_asset(self) -> None:
        asset = self.call("/api/vision/workspace", character_image())["asset"]
        endpoint = f"/api/vision/character-colors/{asset['sha256']}"
        self.assertEqual(self.call(endpoint), {"colors": None})
        result = self.call(endpoint, {})
        colors = result["colors"]
        self.assertTrue(1 <= len(colors) <= 3)
        self.assertTrue(has_nearby_color(colors, (220, 70, 48)), colors)
        self.assertEqual(self.call(endpoint), result)
        other = self.import_sample_image()
        self.assertEqual(self.call(f"/api/vision/character-colors/{other['sha256']}"), {"colors": None})
        self.call(f"/api/vision/workspace/{asset['sha256']}", method="DELETE")
        self.assertEqual(self.call(endpoint), result)

    def test_stalled_extraction_keeps_other_pages_available_and_can_be_retried(self) -> None:
        comfy = self.setup_mock_comfy_root()
        _ = (comfy / "output" / "sample.png").write_bytes(character_image())
        asset = self.call("/api/vision/workspace", character_image())["asset"]
        endpoint = f"/api/vision/character-colors/{asset['sha256']}"
        saved = self.call(endpoint, {})
        self.server.context.character_colors.close()
        self.server.context.character_colors = CharacterColorWorker()
        started = Path(self.tmp.name) / "worker-started"
        command = [
            sys.executable,
            "-c",
            "from pathlib import Path; import sys, time; Path(sys.argv[1]).touch(); time.sleep(30)",
            str(started),
        ]
        with (
            patch("comfy_studio.services.character_colors._worker_command", return_value=command),
            patch("comfy_studio.services.character_colors._TIMEOUT_SECONDS", 4.0),
            ThreadPoolExecutor() as http,
        ):
            extraction = http.submit(self.request, endpoint, {})
            limit = time.monotonic() + 3
            while not started.exists() and time.monotonic() < limit:
                time.sleep(0.01)
            self.assertTrue(started.exists(), "The extraction worker did not start")
            self.assertEqual(self.call("/api/assets")["assets"][0]["sha256"], asset["sha256"])
            gallery = self.call("/api/studio/media/images?scope=output&source=stored")
            self.assertIn("sample.png", [item["relativePath"] for item in gallery["items"]])
            self.assertEqual(self.call("/api/lora/projects")["projects"], [])
            self.assertEqual(self.call(endpoint), saved)
            self.assertEqual(self.call_status(endpoint, {}), 409)
            self.assertFalse(extraction.done(), "These requests must finish before extraction times out")
            status, response, _ = extraction.result(timeout=9)
            self.assertEqual(status, 504)
            self.assertTrue(json.loads(response)["retryable"])
        self.assertEqual(self.call(endpoint, {}), saved)

    def test_opaque_image_excludes_the_background(self) -> None:
        asset = self.call("/api/vision/workspace", opaque_character_image())["asset"]
        colors = self.call(f"/api/vision/character-colors/{asset['sha256']}", {})["colors"]
        self.assertTrue(has_nearby_color(colors, (220, 70, 48)), colors)
        self.assertTrue(has_nearby_color(colors, (80, 160, 215)), colors)
        self.assertFalse(has_nearby_color(colors, (220, 228, 233)), colors)

    def test_flat_and_split_color_images_complete(self) -> None:
        for split in (False, True):
            with self.subTest(split=split):
                image = Image.new("RGB", (256, 256), (30, 80, 150))
                if split:
                    ImageDraw.Draw(image).rectangle((128, 0, 255, 255), fill=(230, 90, 55))
                data = io.BytesIO()
                image.save(data, format="PNG")
                asset = self.call("/api/vision/workspace", data.getvalue())["asset"]
                colors = self.call(f"/api/vision/character-colors/{asset['sha256']}", {})["colors"]
                self.assertTrue(1 <= len(colors) <= 3)
                expected_colors = [(30, 80, 150), (230, 90, 55)] if split else [(30, 80, 150)]
                for expected in expected_colors:
                    self.assertTrue(has_nearby_color(colors, expected), colors)

    def test_skin_only_subject_does_not_turn_background_into_character_colors(self) -> None:
        image = Image.new("RGB", (160, 256), (222, 226, 231))
        ImageDraw.Draw(image).ellipse((22, 13, 138, 243), fill=(228, 182, 162))
        data = io.BytesIO()
        image.save(data, format="PNG")
        asset = self.call("/api/vision/workspace", data.getvalue())["asset"]
        status, response, _ = self.request(f"/api/vision/character-colors/{asset['sha256']}", {})
        self.assertEqual(status, 400)
        self.assertTrue(json.loads(response)["error"])

    def test_multiple_distinct_accents_survive_a_colorful_background(self) -> None:
        image = Image.new("RGB", (256, 256), (45, 130, 205))
        draw = ImageDraw.Draw(image)
        draw.ellipse((60, 70, 196, 245), fill=(225, 225, 222))
        draw.polygon([(75, 145), (180, 145), (191, 236), (64, 236)], fill=(35, 38, 44))
        draw.ellipse((90, 80, 166, 155), fill=(235, 210, 192))
        draw.ellipse((6, 5, 110, 54), outline=(174, 64, 200), width=3)
        draw.ellipse((146, 5, 250, 54), outline=(40, 185, 90), width=3)
        data = io.BytesIO()
        image.save(data, format="PNG")
        asset = self.call("/api/vision/workspace", data.getvalue())["asset"]
        colors = self.call(f"/api/vision/character-colors/{asset['sha256']}", {})["colors"]
        for expected in ((174, 64, 200), (40, 185, 90)):
            self.assertTrue(has_nearby_color(colors, expected), colors)
        self.assertFalse(has_nearby_color(colors, (45, 130, 205)), colors)
