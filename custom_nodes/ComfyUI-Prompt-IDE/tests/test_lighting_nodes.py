"""Unit tests for color space math, LoRA block weighting, skin parsing, and grading nodes."""

from __future__ import annotations

import json
import math
import pathlib
import sys
import tempfile
import types
import unittest
from collections.abc import Mapping
from unittest.mock import patch

try:
    import torch
except ModuleNotFoundError as exc:
    raise unittest.SkipTest("torch is required for lighting and grading tensor tests") from exc

from prompt_ide.color import (
    compress_chroma_to_linear_srgb,
    lab_to_linear_rgb,
    linear_rgb_to_lab,
    linear_to_srgb,
    srgb_to_linear,
)
from prompt_ide.grading_nodes import (
    PromptIDESkinLightingGrade,
    SkinGradeParams,
    grade_skin_rgb,
)
from prompt_ide.lora_nodes import PromptIDELoraBlockWeight, partition_unet_patches
from prompt_ide.skin_parser import compute_auto_skin_mask, is_clipseg_parser_dir
from prompt_ide.style_nodes import PromptIDEStyleRefSanitize, sanitize_style_reference_rgb


def _srgb_from_lab(l_val: float, a_val: float, b_val: float) -> torch.Tensor:
    lin = lab_to_linear_rgb(torch.tensor([l_val, a_val, b_val], dtype=torch.float32)).clamp(0.0, 1.0)
    return linear_to_srgb(lin)


class _DummyPatchTarget:
    def __init__(self, marker: object) -> None:
        self.model = marker
        self.cond_stage_model = marker
        self.added: list[tuple[Mapping[object, object], float]] = []

    def clone(self) -> _DummyPatchTarget:
        return _DummyPatchTarget(self.model)

    def add_patches(
        self,
        patches: Mapping[object, object],
        strength_patch: float = 1.0,
        strength_model: float = 1.0,
    ) -> object:
        _ = strength_model
        self.added.append((patches, strength_patch))
        return []


class TestLightingNodes(unittest.TestCase):
    def test_partition_unet_patches_and_load_lora_block_scaling(self) -> None:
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

        node = PromptIDELoraBlockWeight()
        model = _DummyPatchTarget("unet")
        clip = _DummyPatchTarget("clip")
        same_m, same_c = node.load_lora(model, clip, "test.safetensors", 0.0, 0.0)
        self.assertIs(same_m, model)
        self.assertIs(same_c, clip)

        load_calls: list[str] = []

        def _get_path(_folder: str, name: str) -> str:
            return f"/loras/{name}"

        def _load_torch_file(path: str, _safe: bool = True) -> dict[object, object]:
            load_calls.append(path)
            return {"raw": 1}

        def _convert_lora(data: Mapping[object, object]) -> dict[object, object]:
            return dict(data)

        def _keys_unet(_m: object, km: dict[object, object]) -> dict[object, object]:
            return {**km, "unet": "k"}

        def _keys_clip(_c: object, km: dict[object, object]) -> dict[object, object]:
            return {**km, "clip": "k"}

        def _load_lora(_conv: object, _km: object) -> dict[object, object]:
            return loaded

        folder_paths_mod = types.SimpleNamespace(get_full_path_or_raise=_get_path)
        comfy_utils_mod = types.SimpleNamespace(load_torch_file=_load_torch_file)
        comfy_lora_convert_mod = types.SimpleNamespace(convert_lora=_convert_lora)
        comfy_lora_mod = types.SimpleNamespace(
            model_lora_keys_unet=_keys_unet,
            model_lora_keys_clip=_keys_clip,
            load_lora=_load_lora,
        )
        fake_modules = {
            "folder_paths": folder_paths_mod,
            "comfy": types.SimpleNamespace(
                utils=comfy_utils_mod, lora=comfy_lora_mod, lora_convert=comfy_lora_convert_mod
            ),
            "comfy.utils": comfy_utils_mod,
            "comfy.lora": comfy_lora_mod,
            "comfy.lora_convert": comfy_lora_convert_mod,
        }
        with patch.dict(sys.modules, fake_modules):
            out_m, out_c = node.load_lora(
                model, clip, "hero.safetensors", 0.8, 0.5, in_weight=1.0, mid_weight=0.5, out_weight=0.25
            )
            _ = node.load_lora(
                model, clip, "hero.safetensors", 0.8, 0.5, in_weight=1.0, mid_weight=0.5, out_weight=0.25
            )

        self.assertEqual(len(load_calls), 1)
        self.assertIsInstance(out_m, _DummyPatchTarget)
        self.assertIsInstance(out_c, _DummyPatchTarget)
        if isinstance(out_m, _DummyPatchTarget) and isinstance(out_c, _DummyPatchTarget):
            scales = {next(iter(grp.values())): round(strength, 4) for grp, strength in out_m.added}
            self.assertEqual(scales, {"in_p": 0.8, "mid_p": 0.4, "out_p": 0.2, "other_p": 0.8})
            self.assertEqual(out_c.added, [({"cond_stage_model.clip_l.transformer.text_model.weight": "clip_p"}, 0.5)])

    def test_disabled_or_zero_strength_returns_exact_input(self) -> None:
        node = PromptIDESkinLightingGrade()
        img = torch.rand((1, 16, 16, 4), dtype=torch.float32)

        out_off, mask_off = node.grade(img, False, 0.8, 0.5, 0.5, 0.4, 0.3, 15.0, 0.85, parser_backend="color_gate")
        self.assertTrue(torch.equal(out_off, img))
        self.assertEqual(float(mask_off.max().item()), 0.0)

        out_zero, _ = node.grade(img, True, 0.0, 0.5, 0.5, 0.4, 0.3, 15.0, 0.85, parser_backend="color_gate")
        self.assertTrue(torch.equal(out_zero, img))

    def test_gamut_compression_preserves_lightness_and_hue(self) -> None:
        target = torch.tensor(
            [[75.0, 130.0 * math.cos(math.radians(35.0)), 130.0 * math.sin(math.radians(35.0))]],
            dtype=torch.float64,
        )
        linear, factors = compress_chroma_to_linear_srgb(target, steps=24)
        self.assertLess(float(factors[0].item()), 0.5)
        self.assertTrue(bool(torch.all((linear >= 0.0) & (linear <= 1.0))))
        roundtrip = linear_rgb_to_lab(linear)[0]
        self.assertAlmostEqual(float(roundtrip[0].item()), 75.0, places=3)
        hue_out = math.degrees(math.atan2(float(roundtrip[2].item()), float(roundtrip[1].item()))) % 360.0
        self.assertAlmostEqual(hue_out, 35.0, places=2)

    def test_protects_near_black_thin_lines_green_hair_and_cool_white(self) -> None:
        img = torch.zeros((48, 48, 3), dtype=torch.float32)
        img[:24, :24] = _srgb_from_lab(38.0, 3.0, 12.0)
        img[24:, :24] = _srgb_from_lab(88.0, 9.0, 7.0)
        img[:24, 24:] = _srgb_from_lab(64.0, -7.0, 4.0)
        img[24:, 24:] = _srgb_from_lab(76.0, 0.5, -4.5)
        img[4:10, 4:10] = _srgb_from_lab(8.0, 0.0, 0.0)
        img[14:16, 2:22] = _srgb_from_lab(26.0, 4.0, 8.0)

        graded, _ = grade_skin_rgb(
            img,
            params=SkinGradeParams(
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
            ),
        )
        self.assertLess(float((graded[:24, 24:] - img[:24, 24:]).abs().max().item()), 1e-4)
        self.assertLess(float((graded[24:, 24:] - img[24:, 24:]).abs().max().item()), 1e-4)
        self.assertLess(float((graded[4:10, 4:10] - img[4:10, 4:10]).abs().max().item()), 1e-4)

        out_lab = linear_rgb_to_lab(srgb_to_linear(graded))
        self.assertGreater(float(out_lab[18, 12, 0].item()), 48.0)
        self.assertGreater(float(out_lab[18, 12, 1].item()), 8.0)
        self.assertLess(float(out_lab[14:16, 12, 0].mean().item()), 30.0)

    def test_clipseg_parser_detection_and_missing_parser_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            clip_dir = root / "clipseg_rd64_refined"
            unknown_dir = root / "other"
            clip_dir.mkdir()
            unknown_dir.mkdir()
            _ = (clip_dir / "config.json").write_text(
                json.dumps({"model_type": "clipseg", "architectures": ["CLIPSegForImageSegmentation"]}),
                encoding="utf-8",
            )
            _ = (unknown_dir / "config.json").write_text(json.dumps({"model_type": "resnet"}), encoding="utf-8")

            self.assertTrue(is_clipseg_parser_dir(clip_dir))
            self.assertFalse(is_clipseg_parser_dir(unknown_dir))
            self.assertFalse(is_clipseg_parser_dir(root / "missing"))

            sample = _srgb_from_lab(72.0, 12.0, 14.0).view(1, 1, 3).expand(8, 8, 3).clone()
            lab = linear_rgb_to_lab(srgb_to_linear(sample))
            with (
                patch.dict(sys.modules, {"folder_paths": types.SimpleNamespace(models_dir=root)}),
                self.assertLogs("prompt_ide.skin_parser", level="WARNING") as logs,
            ):
                mask = compute_auto_skin_mask(sample, lab, parser_backend="clipseg")
            self.assertTrue(any("color_gate" in msg for msg in logs.output))
            self.assertGreater(float(mask.mean().item()), 0.5)

    def test_style_ref_sanitize_modes_and_rgba_preservation(self) -> None:
        img = torch.zeros((48, 32, 3), dtype=torch.float32)
        img[:16, :16] = torch.tensor([0.0, 47.0 / 255.0, 167.0 / 255.0], dtype=torch.float32)
        img[:16, 16:] = _srgb_from_lab(60.0, -48.0, 36.0)
        img[16:32, :16] = _srgb_from_lab(50.0, 62.0, -35.0)
        img[16:32, 16:] = _srgb_from_lab(52.0, 65.0, 40.0)
        img[32:48, :16] = _srgb_from_lab(74.0, 0.0, -4.0)
        img[32:48, 16:] = torch.tensor([0.92, 0.76, 0.68], dtype=torch.float32)

        sanitized = sanitize_style_reference_rgb(img, mode="strip_accents", accent_suppress=0.95, dark_chroma_cap=0.35)
        out_lab = linear_rgb_to_lab(srgb_to_linear(sanitized))
        out_chroma = torch.hypot(out_lab[..., 1], out_lab[..., 2])
        self.assertLess(float(out_chroma[4:12, 4:12].mean().item()), 8.5)
        self.assertLess(float(out_chroma[4:12, 20:28].mean().item()), 8.5)
        self.assertLess(float(out_chroma[20:28, 4:12].mean().item()), 8.5)
        self.assertLess(float(out_chroma[20:28, 20:28].mean().item()), 30.0)
        self.assertLess(float(out_lab[36:44, 4:12, 2].mean().item()), -2.0)

        in_skin_lab = linear_rgb_to_lab(srgb_to_linear(img[36:44, 20:28]))
        self.assertLess(float((out_lab[36:44, 20:28] - in_skin_lab).abs().max().item()), 0.6)

        node = PromptIDEStyleRefSanitize()
        batch_rgba = torch.cat((img.unsqueeze(0), torch.full((1, 48, 32, 1), 0.6)), dim=-1)
        (orig_out,) = node.sanitize(batch_rgba, mode="original")
        self.assertTrue(torch.equal(orig_out, batch_rgba))

        (gray_out,) = node.sanitize(batch_rgba, mode="grayscale")
        self.assertTrue(torch.allclose(gray_out[..., 0], gray_out[..., 1], atol=1e-5))
        self.assertTrue(torch.allclose(gray_out[..., 3], batch_rgba[..., 3], atol=1e-6))

    def test_sun_halation_and_filmic_floor_lift_match_optical_constraints(self) -> None:
        img = torch.zeros((64, 64, 3), dtype=torch.float32)
        img[:, :] = _srgb_from_lab(64.0, 0.0, 0.0)
        img[20:44, 20:44] = _srgb_from_lab(97.0, 0.5, 1.5)
        img[0:10, 0:10] = _srgb_from_lab(4.0, 0.0, 0.0)
        img[50:62, 50:62] = _srgb_from_lab(64.0, -7.0, 4.0)
        img[14:16, 20:44] = _srgb_from_lab(24.0, 0.0, 0.0)

        graded, _ = grade_skin_rgb(
            img,
            params=SkinGradeParams(
                strength=1.0,
                line_protect=0.90,
                parser_backend="color_gate",
                sun_halation=0.70,
                shadow_floor=0.40,
                highlight_rolloff=0.30,
            ),
        )
        out_lab = linear_rgb_to_lab(srgb_to_linear(graded))
        self.assertGreater(float(out_lab[17:19, 24:40, 1].mean().item()), 0.7)
        self.assertGreater(float(out_lab[17:19, 24:40, 2].mean().item()), 0.8)
        self.assertLess(float(out_lab[52:60, 52:60, 1].mean().item()), -5.5)

        dark_l = float(out_lab[2:8, 2:8, 0].mean().item())
        line_l = float(out_lab[14:16, 28:36, 0].mean().item())
        self.assertGreater(dark_l, 7.0)
        self.assertGreater(line_l, dark_l + 10.0)
        self.assertLess(line_l, 27.0)

        lifted_frame = _srgb_from_lab(24.0, 0.0, 0.0).view(1, 1, 3).expand(32, 32, 3).clone()
        no_lift_out, _ = grade_skin_rgb(
            lifted_frame,
            params=SkinGradeParams(
                strength=1.0,
                parser_backend="color_gate",
                sun_halation=0.0,
                shadow_floor=0.30,
                highlight_rolloff=0.0,
            ),
        )
        self.assertLess(abs(float(linear_rgb_to_lab(srgb_to_linear(no_lift_out))[0, 0, 0].item()) - 24.0), 0.1)

    def test_reference_match_rejects_dark_reference_and_aligns_bright_skin(self) -> None:
        src = torch.zeros((48, 48, 3), dtype=torch.float32)
        src[:24, :] = _srgb_from_lab(55.0, 8.0, 12.0)
        src[24:, :] = _srgb_from_lab(86.0, 9.0, 8.0)

        dark_ref = _srgb_from_lab(50.0, 6.0, 6.0).view(1, 1, 3).expand(48, 48, 3).clone()
        base_params = SkinGradeParams(
            strength=0.8,
            parser_backend="color_gate",
            reference_match=0.0,
            sun_halation=0.0,
            shadow_floor=0.0,
            highlight_rolloff=0.0,
        )
        out_no_ref, _ = grade_skin_rgb(src, params=base_params)
        out_dark_ref, _ = grade_skin_rgb(
            src,
            params=SkinGradeParams(
                strength=0.8,
                parser_backend="color_gate",
                reference_match=0.8,
                sun_halation=0.0,
                shadow_floor=0.0,
                highlight_rolloff=0.0,
            ),
            reference_hwc=dark_ref,
        )
        self.assertTrue(torch.allclose(out_no_ref, out_dark_ref, atol=1e-5))

        bright_ref = torch.zeros((48, 48, 3), dtype=torch.float32)
        bright_ref[:24, :] = _srgb_from_lab(72.0, 18.0, 18.0)
        bright_ref[24:, :] = _srgb_from_lab(92.0, 10.0, 9.0)
        out_bright_ref, _ = grade_skin_rgb(
            src,
            params=SkinGradeParams(
                strength=0.8,
                parser_backend="color_gate",
                reference_match=0.9,
                sun_halation=0.0,
                shadow_floor=0.0,
                highlight_rolloff=0.0,
            ),
            reference_hwc=bright_ref,
        )
        self.assertFalse(torch.allclose(out_no_ref, out_bright_ref, atol=1e-3))

        node = PromptIDESkinLightingGrade()
        batch_src = src.unsqueeze(0)
        batch_ref = bright_ref.unsqueeze(0)
        disabled_out, _ = node.grade(
            batch_src,
            True,
            0.8,
            0.45,
            0.45,
            0.35,
            0.30,
            15.0,
            0.85,
            parser_backend="color_gate",
            reference_image=batch_ref,
            reference_match=0.9,
            tone_preset="corpus_sunlit",
            sun_halation=0.0,
            shadow_floor=0.0,
            highlight_rolloff=0.0,
            reference_enabled=False,
        )
        self.assertTrue(torch.allclose(disabled_out[0], out_no_ref, atol=1e-5))

    def test_calibration_profile_auto_routing_and_night_cool_skin_detection(self) -> None:
        from prompt_ide.color_profiles import list_profile_names

        profile_payload = {
            "name": "test_style",
            "strategy": "semantic",
            "regimes": [
                {
                    "id": "sunlit_day",
                    "label": "室外强光",
                    "sampleCount": 30,
                    "lowConfidence": False,
                    "centroid": {
                        "bgL50": 88.0,
                        "bgL90": 95.0,
                        "highlightRatio": 0.25,
                        "ambientA": 0.0,
                        "ambientB": 2.0,
                        "skinL50": 84.0,
                        "skinContrast": 18.0,
                    },
                    "skinAnchors": {
                        "quantiles": [0.10, 0.30, 0.51, 0.73, 0.92],
                        "luma": [72.0, 79.0, 84.0, 89.0, 94.0],
                        "chroma": [20.0, 17.0, 14.0, 11.0, 8.0],
                        "hueDeg": [38.0, 40.0, 42.0, 43.0, 44.0],
                        "swatches": ["#C08E78", "#D8A992", "#EEBEAA", "#F6D3C3", "#FCE6DC"],
                    },
                    "filmic": {
                        "blackFloorL": 12.0,
                        "highlightCeilingL": 97.0,
                        "shadowFloor": 0.35,
                        "highlightRolloff": 0.25,
                        "sunHalation": 0.50,
                    },
                },
                {
                    "id": "night_dim",
                    "label": "夜晚暗光",
                    "sampleCount": 20,
                    "lowConfidence": False,
                    "centroid": {
                        "bgL50": 24.0,
                        "bgL90": 32.0,
                        "highlightRatio": 0.0,
                        "ambientA": 0.0,
                        "ambientB": -14.0,
                        "skinL50": 52.0,
                        "skinContrast": 14.0,
                    },
                    "skinAnchors": {
                        "quantiles": [0.10, 0.30, 0.51, 0.73, 0.92],
                        "luma": [42.0, 48.0, 54.0, 60.0, 66.0],
                        "chroma": [11.0, 12.0, 11.0, 9.5, 8.0],
                        "hueDeg": [34.0, 36.0, 38.0, 40.0, 42.0],
                        "swatches": ["#6B5449", "#7C6257", "#8D7165", "#9D8175", "#AE9286"],
                    },
                    "filmic": {
                        "blackFloorL": 4.0,
                        "highlightCeilingL": 98.0,
                        "shadowFloor": 0.0,
                        "highlightRolloff": 0.10,
                        "sunHalation": 0.0,
                    },
                },
            ],
        }

        with tempfile.TemporaryDirectory() as tmp:
            prof_dir = pathlib.Path(tmp)
            _ = (prof_dir / "test_style.json").write_text(json.dumps(profile_payload), encoding="utf-8")

            with patch.dict("os.environ", {"PROMPT_IDE_COLOR_PROFILES_DIR": str(prof_dir)}):
                self.assertIn("test_style", list_profile_names())
                self.assertTrue(PromptIDESkinLightingGrade.VALIDATE_INPUTS("test_style"))

                night = torch.zeros((1, 48, 48, 3), dtype=torch.float32)
                night[0, :, :] = _srgb_from_lab(24.0, 0.0, -14.0)
                night[0, 12:24, 12:36] = _srgb_from_lab(46.0, 3.0, -4.0)
                night[0, 24:36, 12:36] = _srgb_from_lab(58.0, 3.5, -2.5)

                node = PromptIDESkinLightingGrade()
                night_auto, night_mask = node.grade(
                    night,
                    True,
                    0.85,
                    0.45,
                    0.45,
                    0.35,
                    0.0,
                    15.0,
                    0.85,
                    parser_backend="color_gate",
                    sun_halation=0.0,
                    shadow_floor=0.0,
                    highlight_rolloff=0.0,
                    calibration_profile="test_style",
                    lighting_mode="auto",
                )
                self.assertGreater(float(night_mask[0, 16:32, 16:32].mean().item()), 0.35)
                night_auto_lab = linear_rgb_to_lab(srgb_to_linear(night_auto[0]))
                self.assertLess(float(night_auto_lab[16:32, 16:32, 0].mean().item()), 65.0)
                self.assertGreater(
                    float(night_auto_lab[16:32, 16:32, 2].mean().item()),
                    -1.0,
                )

                night_forced_day, _ = node.grade(
                    night,
                    True,
                    0.85,
                    0.45,
                    0.45,
                    0.35,
                    0.0,
                    15.0,
                    0.85,
                    parser_backend="color_gate",
                    sun_halation=0.0,
                    shadow_floor=0.0,
                    highlight_rolloff=0.0,
                    calibration_profile="test_style",
                    lighting_mode="sunlit_day",
                )
                forced_lab = linear_rgb_to_lab(srgb_to_linear(night_forced_day[0]))
                self.assertGreater(
                    float(forced_lab[16:32, 16:32, 0].mean().item()),
                    float(night_auto_lab[16:32, 16:32, 0].mean().item()) + 10.0,
                )

                day = torch.zeros((1, 48, 48, 3), dtype=torch.float32)
                day[0, :, :] = _srgb_from_lab(88.0, 0.0, 2.0)
                day[0, 12:24, 12:36] = _srgb_from_lab(68.0, 10.0, 12.0)
                day[0, 24:36, 12:36] = _srgb_from_lab(86.0, 9.0, 8.0)
                day_auto, _ = node.grade(
                    day,
                    True,
                    0.85,
                    0.45,
                    0.45,
                    0.35,
                    0.0,
                    15.0,
                    0.85,
                    parser_backend="color_gate",
                    sun_halation=0.0,
                    shadow_floor=0.0,
                    highlight_rolloff=0.0,
                    calibration_profile="test_style",
                    lighting_mode="auto",
                )
                day_lab = linear_rgb_to_lab(srgb_to_linear(day_auto[0]))
                self.assertGreater(float(day_lab[16:32, 16:32, 0].mean().item()), 74.0)
