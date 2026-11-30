from __future__ import annotations

import unittest
from typing import override

import torch

from prompt_ide.workflow_nodes import PromptIDEImagePlacement


class ImagePlacementTests(unittest.TestCase):
    background: torch.Tensor
    sample: torch.Tensor
    placement: PromptIDEImagePlacement

    @override
    def setUp(self) -> None:
        self.background = torch.zeros((2, 4, 5, 3), dtype=torch.float32)
        self.sample = torch.arange(36, dtype=torch.float64).reshape((1, 3, 4, 3))
        self.placement = PromptIDEImagePlacement()

    def test_center_and_batch_repeat(self) -> None:
        (output,) = self.placement.place(self.background, self.sample, 1, 1)
        self.assertEqual(output.shape, self.background.shape)
        self.assertEqual(output.dtype, self.background.dtype)
        for index in range(2):
            self.assertTrue(torch.equal(output[index, 1:, 1:], self.sample[0].float()))
        self.assertFalse(self.background.any())

    def test_negative_xy_crops_without_changing_canvas(self) -> None:
        (output,) = self.placement.place(self.background, self.sample, -2, -1)
        self.assertTrue(torch.equal(output[0, :2, :2], self.sample[0, 1:, 2:].float()))
        self.assertEqual(output.shape, self.background.shape)
        self.assertFalse(output[:, 2:].any())
        self.assertFalse(output[:, :, 2:].any())

    def test_outside_canvas_remains_background(self) -> None:
        for x, y in [(8, 0), (-4, 0), (0, -3), (0, 4)]:
            with self.subTest(x=x, y=y):
                (output,) = self.placement.place(self.background, self.sample, x, y)
                self.assertTrue(torch.equal(output, self.background))
                self.assertIsNot(output, self.background)
