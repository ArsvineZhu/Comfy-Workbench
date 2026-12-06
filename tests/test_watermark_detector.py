"""Map detector boxes to the displayed image and suppress duplicates."""

import unittest

import numpy as np

from comfy_studio.vision.watermark import decode_predictions


class WatermarkDetectorTests(unittest.TestCase):
    def test_letterboxed_image_coordinates_and_duplicate_boxes(self) -> None:
        predictions = np.array(
            [[[320, 320, 40], [320, 320, 20], [160, 160, 10], [80, 80, 10], [0.9, 0.8, 0.1]]], dtype=np.float32
        )
        boxes = decode_predictions(predictions, width=200, height=100, canvas=640, threshold=0.25)
        self.assertEqual(len(boxes), 1)
        self.assertEqual(boxes[0]["x"], 0.375)
        self.assertEqual(boxes[0]["y"], 0.375)
        self.assertEqual(boxes[0]["w"], 0.25)
        self.assertEqual(boxes[0]["h"], 0.25)
        self.assertAlmostEqual(boxes[0]["confidence"], 0.9, places=3)
