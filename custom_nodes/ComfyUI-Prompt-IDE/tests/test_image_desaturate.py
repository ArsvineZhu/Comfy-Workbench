from __future__ import annotations

import unittest

try:
    import torch
except ModuleNotFoundError as exc:
    raise unittest.SkipTest("torch is required for PromptIDEImageDesaturate tensor tests") from exc

from prompt_ide.color import REC709_LUMA_WEIGHTS, srgb_to_linear
from prompt_ide.workflow_nodes import PromptIDEImageDesaturate


class TestPromptIDEImageDesaturate(unittest.TestCase):
    def test_desaturate_zero_preserves_linear_srgb_luminance_and_alpha(self) -> None:
        node = PromptIDEImageDesaturate()
        image = torch.tensor(
            [
                [
                    [
                        [1.0, 0.2, 0.4, 0.75],
                        [1.0, 0.0, 0.0, 1.0],
                        [0.0, 0.0, 1.0, 0.5],
                    ]
                ]
            ],
            dtype=torch.float32,
        )

        (out,) = node.desaturate(image=image, saturation=0.0)

        self.assertEqual(out.shape, image.shape)
        self.assertEqual(out.dtype, torch.float32)
        wr, wg, wb = REC709_LUMA_WEIGHTS
        src_linear = srgb_to_linear(image[..., :3])
        src_y = src_linear[..., 0] * wr + src_linear[..., 1] * wg + src_linear[..., 2] * wb
        out_linear = srgb_to_linear(out[..., :3])
        out_y = out_linear[..., 0] * wr + out_linear[..., 1] * wg + out_linear[..., 2] * wb

        # All RGB channels must match and decode to the exact Rec.709 linear luminance.
        self.assertTrue(torch.allclose(out[..., 0], out[..., 1], atol=1e-6))
        self.assertTrue(torch.allclose(out[..., 1], out[..., 2], atol=1e-6))
        self.assertTrue(torch.allclose(out_y, src_y, atol=1e-5))
        self.assertAlmostEqual(float(out_y[0, 0, 1]), wr, places=5)
        self.assertAlmostEqual(float(out_y[0, 0, 2]), wb, places=5)
        self.assertTrue(torch.allclose(out[..., 3], image[..., 3], atol=1e-6))

    def test_desaturate_one_preserves_original_rgb(self) -> None:
        node = PromptIDEImageDesaturate()
        image = torch.rand((2, 4, 4, 3), dtype=torch.float32)

        (out,) = node.desaturate(image=image, saturation=1.0)

        self.assertTrue(torch.allclose(out, image, atol=1e-6))

    def test_desaturate_rejects_invalid_shape(self) -> None:
        node = PromptIDEImageDesaturate()
        bad = torch.zeros((4, 4, 3), dtype=torch.float32)

        with self.assertRaises(ValueError):
            _ = node.desaturate(image=bad, saturation=0.0)
