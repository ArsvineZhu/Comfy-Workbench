from __future__ import annotations

import unittest

import torch

from prompt_ide.workflow_nodes import PromptIDEImageDesaturate


class TestPromptIDEImageDesaturate(unittest.TestCase):
    def test_desaturate_zero_produces_rec709_luminance_and_preserves_alpha(self) -> None:
        node = PromptIDEImageDesaturate()
        image = torch.tensor([[[[1.0, 0.2, 0.4, 0.75]]]], dtype=torch.float32)

        (out,) = node.desaturate(image=image, saturation=0.0)

        self.assertEqual(out.shape, image.shape)
        self.assertEqual(out.dtype, torch.float32)
        expected_luma = 1.0 * 0.2126 + 0.2 * 0.7152 + 0.4 * 0.0722
        self.assertAlmostEqual(float(out[0, 0, 0, 0]), expected_luma, places=5)
        self.assertAlmostEqual(float(out[0, 0, 0, 1]), expected_luma, places=5)
        self.assertAlmostEqual(float(out[0, 0, 0, 2]), expected_luma, places=5)
        self.assertAlmostEqual(float(out[0, 0, 0, 3]), 0.75, places=5)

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
