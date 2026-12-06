"""Character colors are extracted locally and cached with their image."""

from __future__ import annotations

import base64
import io
from math import dist
from unittest.mock import patch

from PIL import Image, ImageDraw

from _studio_test_helpers import StudioTestCase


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


class CharacterColorsTests(StudioTestCase):
    def test_extraction_persists_per_asset(self) -> None:
        asset = self.call("/api/vision/workspace", {"imageBase64": base64.b64encode(character_image()).decode()})[
            "asset"
        ]
        endpoint = f"/api/vision/character-colors/{asset['sha256']}"
        self.assertEqual(self.call(endpoint), {"colors": None})
        self.assertEqual(self.call(endpoint, {}), {"colors": ["#DC4630"]})
        self.assertEqual(self.call(endpoint), {"colors": ["#DC4630"]})
        with patch("comfy_studio.api.routes_core.extract_character_colors", side_effect=ValueError("No usable pixels")):
            self.assertNotEqual(self.call_status(endpoint, {}), 200)
        self.assertEqual(self.call(endpoint), {"colors": ["#DC4630"]})
        other = self.import_sample_image()
        self.assertEqual(self.call(f"/api/vision/character-colors/{other['sha256']}"), {"colors": None})
        self.call(f"/api/vision/workspace/{asset['sha256']}", method="DELETE")
        self.assertEqual(self.call(endpoint), {"colors": ["#DC4630"]})

    def test_opaque_image_excludes_the_background(self) -> None:
        asset = self.call(
            "/api/vision/workspace", {"imageBase64": base64.b64encode(opaque_character_image()).decode()}
        )["asset"]
        self.assertEqual(
            self.call(f"/api/vision/character-colors/{asset['sha256']}", {}),
            {"colors": ["#DB4630", "#50A0D7"]},
        )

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
        asset = self.call("/api/vision/workspace", {"imageBase64": base64.b64encode(data.getvalue()).decode()})["asset"]
        colors = self.call(f"/api/vision/character-colors/{asset['sha256']}", {})["colors"]
        values = [tuple(bytes.fromhex(color[1:])) for color in colors]
        for expected in ((174, 64, 200), (40, 185, 90)):
            self.assertTrue(any(dist(value, expected) < 20 for value in values), colors)
        self.assertFalse(any(dist(value, (45, 130, 205)) < 20 for value in values), colors)
