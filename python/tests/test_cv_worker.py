"""Offline tests for isolated cv_worker (character colors + GrabCut <5-color hang guard)."""

from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from typing import cast

from PIL import Image, ImageDraw

from workbench_worker.cv_worker import build_cv_server


class CvWorkerTests(unittest.TestCase):
    def test_extract_character_colors_and_grabcut_small_palette_guard(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # 1. Synthetic character-like RGBA image with hair/outfit accents.
            char_img = root / "char.png"
            img = Image.new("RGBA", (160, 160), (0, 0, 0, 0))
            draw = ImageDraw.Draw(img)
            draw.rectangle((30, 20, 130, 80), fill=(40, 80, 210, 255))
            draw.rectangle((40, 80, 120, 145), fill=(215, 50, 90, 255))
            img.save(char_img, format="PNG")

            # 2. Opaque 2-color image that triggers the <5 unique colors GrabCut hang guard.
            two_color_img = root / "two_color.png"
            small_pal = Image.new("RGB", (120, 120), (20, 60, 180))
            ImageDraw.Draw(small_pal).rectangle((30, 30, 90, 90), fill=(220, 40, 80))
            small_pal.save(two_color_img, format="PNG")

            in_r, in_w = os.pipe()
            out_r, out_w = os.pipe()
            s_in, c_in = os.fdopen(in_r, "rb", buffering=0), os.fdopen(in_w, "wb", buffering=0)
            c_out, s_out = os.fdopen(out_r, "rb", buffering=0), os.fdopen(out_w, "wb", buffering=0)
            server = build_cv_server(stdin=s_in, stdout=s_out)
            thread = threading.Thread(target=lambda: server.serve_forever(protect_stdio=False), daemon=True)
            thread.start()

            def call(req_id: int, params: dict[str, object]) -> dict[str, object]:
                c_in.write(
                    (
                        json.dumps(
                            {"jsonrpc": "2.0", "id": req_id, "method": "cv.extract_character_colors", "params": params}
                        )
                        + "\n"
                    ).encode("utf-8")
                )
                c_in.flush()
                return cast("dict[str, object]", json.loads(c_out.readline().decode("utf-8")))

            try:
                res1 = call(
                    1,
                    {
                        "imagePath": str(char_img),
                        "maxColors": 3,
                        "familyThreshold": 22.0,
                        "jnd": 2.3,
                    },
                )
                colors1 = cast("list[str]", cast("dict[str, object]", res1["result"])["colors"])
                self.assertGreaterEqual(len(colors1), 1)
                self.assertTrue(all(c.startswith("#") and len(c) == 7 for c in colors1))

                res2 = call(
                    2,
                    {
                        "imagePath": str(two_color_img),
                        "maxColors": 2,
                        "familyThreshold": 22.0,
                        "jnd": 2.3,
                    },
                )
                colors2 = cast("list[str]", cast("dict[str, object]", res2["result"])["colors"])
                self.assertGreaterEqual(len(colors2), 1)

                res3 = call(
                    3,
                    {
                        "imagePath": str(root / "missing.png"),
                        "maxColors": 3,
                        "familyThreshold": 22.0,
                        "jnd": 2.3,
                    },
                )
                err_data = cast("dict[str, object]", cast("dict[str, object]", res3["error"])["data"])
                self.assertEqual(err_data["errorCode"], "INVALID_INPUT")
            finally:
                c_in.close()
                thread.join(timeout=5.0)
                c_out.close()
                s_in.close()
                s_out.close()


if __name__ == "__main__":
    unittest.main()
