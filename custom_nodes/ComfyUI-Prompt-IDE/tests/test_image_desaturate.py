from __future__ import annotations

import unittest

import torch

from prompt_ide.workflow_nodes import PromptIDEImageDesaturate, srgb_to_linear


class TestPromptIDEImageDesaturate(unittest.TestCase):
    def test_desaturate_zero_preserves_linear_srgb_luminance_and_alpha(self) -> None:
        node = PromptIDEImageDesaturate()
        image = torch.tensor(
            [[[
                [1.0, 0.2, 0.4, 0.75],
                [1.0, 0.0, 0.0, 1.0],
                [0.0, 0.0, 1.0, 0.5],
            ]]],
            dtype=torch.float32,
        )

        (out,) = node.desaturate(image=image, saturation=0.0)

        self.assertEqual(out.shape, image.shape)
        self.assertEqual(out.dtype, torch.float32)
        src_linear = srgb_to_linear(image[..., :3])
        src_y = src_linear[..., 0] * 0.2126 + src_linear[..., 1] * 0.7152 + src_linear[..., 2] * 0.0722
        out_linear = srgb_to_linear(out[..., :3])
        out_y = out_linear[..., 0] * 0.2126 + out_linear[..., 1] * 0.7152 + out_linear[..., 2] * 0.0722

        # All RGB channels must match and decode to the exact Rec.709 linear luminance.
        self.assertTrue(torch.allclose(out[..., 0], out[..., 1], atol=1e-6))
        self.assertTrue(torch.allclose(out[..., 1], out[..., 2], atol=1e-6))
        self.assertTrue(torch.allclose(out_y, src_y, atol=1e-5))
        # Pure red and pure blue stay perceptually accurate (~0.4981 and ~0.2980 in sRGB) instead of crushed gamma values.
        self.assertAlmostEqual(float(out_y[0, 0, 1]), 0.2126, places=5)
        self.assertAlmostEqual(float(out_y[0, 0, 2]), 0.0722, places=5)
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
