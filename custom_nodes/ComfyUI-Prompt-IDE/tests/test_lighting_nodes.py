from __future__ import annotations

import json
import math
import pathlib
import tempfile
import unittest

import torch

from prompt_ide.lighting_nodes import (
    PromptIDESkinLightingGrade,
    PromptIDEStyleRefSanitize,
    compress_chroma_to_linear_srgb,
    grade_skin_rgb,
    is_clipseg_parser_dir,
    lab_to_linear_rgb,
    linear_rgb_to_lab,
    partition_unet_patches,
    sanitize_style_reference_rgb,
)
from prompt_ide.workflow_nodes import linear_to_srgb, srgb_to_linear


def _rgb_to_lab_single(r: float, g: float, b: float) -> torch.Tensor:
    lin = srgb_to_linear(torch.tensor([[[r, g, b]]], dtype=torch.float64))
    return linear_rgb_to_lab(lin)[0, 0]


class TestLightingNodes(unittest.TestCase):
    def test_partition_unet_patches_splits_in_mid_out_other_and_clip(self) -> None:
        loaded: dict[object, object] = {
            "diffusion_model.input_blocks.1.0.weight": "in_p",
            ("diffusion_model.middle_block.0.weight", (0, 0)): "mid_p",
            "diffusion_model.output_blocks.4.1.weight": "out_p",
            "diffusion_model.out.2.weight": "other_p",
            "cond_stage_model.clip_l.transformer.text_model.weight": "clip_p",
        }
        buckets = partition_unet_patches(loaded)
        self.assertEqual(list(buckets["in"].values()), ["in_p"])
        self.assertEqual(list(buckets["mid"].values()), ["mid_p"])
        self.assertEqual(list(buckets["out"].values()), ["out_p"])
        self.assertEqual(list(buckets["other"].values()), ["other_p"])
        self.assertEqual(list(buckets["clip"].values()), ["clip_p"])

    def test_disabled_or_zero_strength_returns_exact_input(self) -> None:
        node = PromptIDESkinLightingGrade()
        img = torch.rand((1, 16, 16, 4), dtype=torch.float32)

        out_off, mask_off = node.grade(
            image=img,
            enabled=False,
            strength=0.8,
            shadow_lift=0.5,
            shadow_warmth=0.5,
            shadow_chroma=0.4,
            sss_edge=0.3,
            protect_l=15.0,
            line_protect=0.85,
            parser_backend="color_gate",
        )
        self.assertTrue(torch.equal(out_off, img))
        self.assertEqual(float(mask_off.max().item()), 0.0)

        out_zero, _ = node.grade(
            image=img,
            enabled=True,
            strength=0.0,
            shadow_lift=0.5,
            shadow_warmth=0.5,
            shadow_chroma=0.4,
            sss_edge=0.3,
            protect_l=15.0,
            line_protect=0.85,
            parser_backend="color_gate",
        )
        self.assertTrue(torch.equal(out_zero, img))

    def test_gamut_compression_preserves_lightness_and_hue(self) -> None:
        target = torch.tensor([[75.0, 130.0 * math.cos(math.radians(35.0)), 130.0 * math.sin(math.radians(35.0))]], dtype=torch.float64)
        linear, factors = compress_chroma_to_linear_srgb(target, steps=24)
        self.assertLess(float(factors[0].item()), 0.5)
        self.assertTrue(bool(torch.all((linear >= 0.0) & (linear <= 1.0))))
        roundtrip = linear_rgb_to_lab(linear)[0]
        self.assertAlmostEqual(float(roundtrip[0].item()), 75.0, places=3)
        hue_out = math.degrees(math.atan2(float(roundtrip[2].item()), float(roundtrip[1].item()))) % 360.0
        self.assertAlmostEqual(hue_out, 35.0, places=2)

    def test_protects_near_black_thin_lines_green_hair_and_cool_white(self) -> None:
        h, w = 48, 48
        # Build synthetic frame with 4 distinct material quadrants + 2px dark line across skin.
        img = torch.zeros((h, w, 3), dtype=torch.float32)

        def _srgb_from_lab(L: float, a: float, b: float) -> torch.Tensor:
            lin = lab_to_linear_rgb(torch.tensor([L, a, b], dtype=torch.float32)).clamp(0.0, 1.0)
            return linear_to_srgb(lin)

        # Crushed olive-brown skin shadow (L*=38, a*=3, b*=12, h_ab ~ 76 deg) in top-left & bottom-left
        crushed_skin = _srgb_from_lab(38.0, 3.0, 12.0)
        bright_skin = _srgb_from_lab(88.0, 9.0, 7.0)
        green_hair = _srgb_from_lab(64.0, -7.0, 4.0)
        cool_white = _srgb_from_lab(76.0, 0.5, -4.5)
        near_black = _srgb_from_lab(8.0, 0.0, 0.0)

        img[:24, :24] = crushed_skin
        img[24:, :24] = bright_skin
        img[:24, 24:] = green_hair
        img[24:, 24:] = cool_white

        # Put a near-black block (L*=8 <= 15) and a 2px dark anti-aliased line (L*=26) in skin
        img[4:10, 4:10] = near_black
        dark_line = _srgb_from_lab(26.0, 4.0, 8.0)
        img[14:16, 2:22] = dark_line

        graded, _ = grade_skin_rgb(
            img,
            strength=1.0,
            shadow_lift=0.8,
            shadow_warmth=0.8,
            shadow_chroma=0.6,
            sss_edge=0.4,
            protect_l=15.0,
            line_protect=0.95,
            parser_backend="color_gate",
            tone_preset="coral_sss",
            sun_halation=0.0,
            shadow_floor=0.0,
            highlight_rolloff=0.0,
        )

        # Green hair & cool white cloth untouched
        self.assertLess(float((graded[:24, 24:] - img[:24, 24:]).abs().max().item()), 1e-4)
        self.assertLess(float((graded[24:, 24:] - img[24:, 24:]).abs().max().item()), 1e-4)
        # Near-black region L*<=15 untouched
        self.assertLess(float((graded[4:10, 4:10] - img[4:10, 4:10]).abs().max().item()), 1e-4)

        out_lab = linear_rgb_to_lab(srgb_to_linear(graded))
        # Open skin shadow lifted & shifted warmer toward coral (+a*)
        skin_l_after = float(out_lab[18, 12, 0].item())
        skin_a_after = float(out_lab[18, 12, 1].item())
        self.assertGreater(skin_l_after, 48.0)
        self.assertGreater(skin_a_after, 8.0)

        # Thin dark line (L*=26) stays far darker than surrounding lifted skin due to black-hat protection
        line_l_after = float(out_lab[14:16, 12, 0].mean().item())
        self.assertLess(line_l_after, 30.0)
        # Keep helper referenced for static check
        self.assertGreater(float(_rgb_to_lab_single(1.0, 1.0, 1.0)[0].item()), 99.9)

    def test_is_clipseg_parser_dir_identifies_clipseg_only(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            clip_dir = root / "clipseg_rd64_refined"
            unknown_dir = root / "other"
            for d in (clip_dir, unknown_dir):
                d.mkdir()
            (clip_dir / "config.json").write_text(
                json.dumps({"model_type": "clipseg", "architectures": ["CLIPSegForImageSegmentation"]}),
                encoding="utf-8",
            )
            (unknown_dir / "config.json").write_text(json.dumps({"model_type": "resnet"}), encoding="utf-8")

            self.assertTrue(is_clipseg_parser_dir(clip_dir))
            self.assertFalse(is_clipseg_parser_dir(unknown_dir))
            self.assertFalse(is_clipseg_parser_dir(root / "missing"))

    def test_style_ref_sanitize_uniformly_tames_all_vivid_accents_while_preserving_skin_and_air(self) -> None:
        def _srgb_from_lab(l_val: float, a_val: float, b_val: float) -> torch.Tensor:
            return linear_to_srgb(lab_to_linear_rgb(torch.tensor([l_val, a_val, b_val], dtype=torch.float32)).clamp(0.0, 1.0))

        h, w = 48, 32
        img = torch.zeros((h, w, 3), dtype=torch.float32)
        vivid_blue = torch.tensor([0.0, 47.0 / 255.0, 167.0 / 255.0], dtype=torch.float32)
        vivid_emerald = _srgb_from_lab(60.0, -48.0, 36.0)
        vivid_magenta = _srgb_from_lab(50.0, 62.0, -35.0)
        vivid_crimson = _srgb_from_lab(52.0, 65.0, 40.0)
        subtle_cool = _srgb_from_lab(74.0, 0.0, -4.0)
        warm_skin = torch.tensor([0.92, 0.76, 0.68], dtype=torch.float32)

        img[:16, :16] = vivid_blue
        img[:16, 16:] = vivid_emerald
        img[16:32, :16] = vivid_magenta
        img[16:32, 16:] = vivid_crimson
        img[32:48, :16] = subtle_cool
        img[32:48, 16:] = warm_skin

        sanitized = sanitize_style_reference_rgb(img, mode="strip_accents", accent_suppress=0.95, dark_chroma_cap=0.35)
        out_lab = linear_rgb_to_lab(srgb_to_linear(sanitized))
        out_chroma = torch.hypot(out_lab[..., 1], out_lab[..., 2])

        self.assertLess(float(out_chroma[4:12, 4:12].mean().item()), 8.5)
        self.assertLess(float(out_chroma[4:12, 20:28].mean().item()), 8.5)
        self.assertLess(float(out_chroma[20:28, 4:12].mean().item()), 8.5)
        self.assertLess(float(out_chroma[20:28, 20:28].mean().item()), 30.0)
        self.assertLess(float(out_lab[36:44, 4:12, 2].mean().item()), -2.0)

        in_skin_lab = linear_rgb_to_lab(srgb_to_linear(img[36:44, 20:28]))
        out_skin_lab = out_lab[36:44, 20:28]
        self.assertLess(float((out_skin_lab - in_skin_lab).abs().max().item()), 0.6)

        node = PromptIDEStyleRefSanitize()
        batch_in = img.unsqueeze(0)
        (orig_out,) = node.sanitize(batch_in, mode="original", accent_suppress=1.0, dark_chroma_cap=0.35)
        self.assertTrue(torch.equal(orig_out, batch_in))

    def test_sun_halation_and_filmic_floor_lift_match_optical_constraints(self) -> None:
        def _srgb_from_lab(l_val: float, a_val: float, b_val: float) -> torch.Tensor:
            return linear_to_srgb(lab_to_linear_rgb(torch.tensor([l_val, a_val, b_val], dtype=torch.float32)).clamp(0.0, 1.0))

        h, w = 64, 64
        img = torch.zeros((h, w, 3), dtype=torch.float32)
        mid_grey = _srgb_from_lab(64.0, 0.0, 0.0)
        sun_white = _srgb_from_lab(97.0, 0.5, 1.5)
        near_black = _srgb_from_lab(4.0, 0.0, 0.0)
        green_hair = _srgb_from_lab(64.0, -7.0, 4.0)
        dark_line = _srgb_from_lab(24.0, 0.0, 0.0)

        img[:, :] = mid_grey
        img[20:44, 20:44] = sun_white
        img[0:10, 0:10] = near_black
        img[50:62, 50:62] = green_hair
        img[14:16, 20:44] = dark_line

        graded, _ = grade_skin_rgb(
            img,
            strength=1.0,
            shadow_lift=0.45,
            shadow_warmth=0.45,
            shadow_chroma=0.35,
            sss_edge=0.30,
            protect_l=15.0,
            line_protect=0.90,
            parser_backend="color_gate",
            tone_preset="corpus_sunlit",
            sun_halation=0.70,
            shadow_floor=0.40,
            highlight_rolloff=0.30,
        )
        out_lab = linear_rgb_to_lab(srgb_to_linear(graded))
        # Immediately outside sunlit square (distance 3px, row 17) receives warm apricot bloom (+a*, +b*)
        halo_a = float(out_lab[17:19, 24:40, 1].mean().item())
        halo_b = float(out_lab[17:19, 24:40, 2].mean().item())
        self.assertGreater(halo_a, 0.7)
        self.assertGreater(halo_b, 0.8)

        # Far green hair & thin dark line stay protected; L*=4 dark black lifts cleanly & stays below thin dark line
        self.assertLess(float(out_lab[52:60, 52:60, 1].mean().item()), -5.5)
        dark_l = float(out_lab[2:8, 2:8, 0].mean().item())
        line_l = float(out_lab[14:16, 28:36, 0].mean().item())
        self.assertGreater(dark_l, 7.0)
        self.assertGreater(line_l, dark_l + 10.0)
        self.assertLess(line_l, 27.0)

        # Already-lifted frame (P1 >= 24) should not have its dark floor over-lifted by adaptive shadow_floor
        lifted_frame = _srgb_from_lab(24.0, 0.0, 0.0).view(1, 1, 3).expand(32, 32, 3).clone()
        no_lift_out, _ = grade_skin_rgb(
            lifted_frame,
            strength=1.0,
            parser_backend="color_gate",
            tone_preset="corpus_sunlit",
            sun_halation=0.0,
            shadow_floor=0.30,
            highlight_rolloff=0.0,
        )
        no_lift_l = float(linear_rgb_to_lab(srgb_to_linear(no_lift_out))[0, 0, 0].item())
        self.assertLess(abs(no_lift_l - 24.0), 0.1)

    def test_reference_match_rejects_dark_stocking_reference(self) -> None:
        def _srgb_from_lab(l_val: float, a_val: float, b_val: float) -> torch.Tensor:
            return linear_to_srgb(lab_to_linear_rgb(torch.tensor([l_val, a_val, b_val], dtype=torch.float32)).clamp(0.0, 1.0))

        src = _srgb_from_lab(78.0, 10.0, 9.0).view(1, 1, 3).expand(48, 48, 3).clone()
        # Synthetic sheer dark stocking reference (L*=50 < 65 median guard)
        dark_ref = _srgb_from_lab(50.0, 6.0, 6.0).view(1, 1, 3).expand(48, 48, 3).clone()

        out_no_ref, _ = grade_skin_rgb(
            src,
            strength=0.8,
            parser_backend="color_gate",
            tone_preset="corpus_sunlit",
            sun_halation=0.0,
            shadow_floor=0.0,
            highlight_rolloff=0.0,
        )
        out_with_dark_ref, _ = grade_skin_rgb(
            src,
            strength=0.8,
            parser_backend="color_gate",
            reference_hwc=dark_ref,
            reference_match=0.8,
            tone_preset="corpus_sunlit",
            sun_halation=0.0,
            shadow_floor=0.0,
            highlight_rolloff=0.0,
        )
        self.assertTrue(torch.allclose(out_no_ref, out_with_dark_ref, atol=1e-5))
