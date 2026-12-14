"""Pure-Python structural validation and regime blending tests for `prompt_ide.color_profiles` and `lora_nodes`."""

from __future__ import annotations

import json
import pathlib
import sys
import tempfile
import types
import unittest
from collections.abc import Mapping
from copy import deepcopy
from unittest.mock import patch

from prompt_ide._types import is_json_dict, is_object_list
from prompt_ide.color_profiles import (
    blend_regime_targets,
    compute_regime_weights,
    list_profile_names,
    load_color_profile,
    parse_color_profile,
)
from prompt_ide.lora_nodes import PromptIDELoraBlockWeight, partition_unet_patches


def _valid_profile_payload() -> dict[str, object]:
    return {
        "name": "anime_cel_v3",
        "strategy": "semantic",
        "regimes": [
            {
                "id": "sunlit_day",
                "label": "Sunlit Day",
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
                    "luma": [72.0, 79.0, 84.0, 89.0, 94.0],
                    "chroma": [20.0, 17.0, 14.0, 11.0, 8.0],
                    "hueDeg": [350.0, 355.0, 0.0, 5.0, 10.0],
                },
                "filmic": {
                    "shadowFloor": 0.35,
                    "highlightRolloff": 0.25,
                    "sunHalation": 0.50,
                },
            },
            {
                "id": "night_dim",
                "label": "Night Dim",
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
                    "luma": [42.0, 48.0, 54.0, 60.0, 66.0],
                    "chroma": [11.0, 12.0, 11.0, 9.5, 8.0],
                    "hueDeg": [10.0, 5.0, 0.0, 355.0, 350.0],
                },
                "filmic": {
                    "shadowFloor": 0.0,
                    "highlightRolloff": 0.10,
                    "sunHalation": 0.0,
                },
            },
        ],
    }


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


def _first_regime_dict(payload: dict[str, object], index: int = 0) -> dict[str, object]:
    raw_regimes = payload["regimes"]
    assert is_object_list(raw_regimes)
    entry = raw_regimes[index]
    assert is_json_dict(entry)
    return entry


class ColorProfilesAndLoraPureTests(unittest.TestCase):
    def test_versionless_profile_loads_and_caches_without_version_field(self) -> None:
        payload = _valid_profile_payload()
        self.assertNotIn("version", payload)
        with tempfile.TemporaryDirectory() as tmp:
            prof_dir = pathlib.Path(tmp)
            path = prof_dir / "anime_cel_v3.json"
            _ = path.write_text(json.dumps(payload), encoding="utf-8")
            with patch.dict("os.environ", {"PROMPT_IDE_COLOR_PROFILES_DIR": str(prof_dir)}):
                self.assertEqual(list_profile_names(), ["anime_cel_v3"])
                loaded = load_color_profile("anime_cel_v3")
                self.assertIsNotNone(loaded)
                assert loaded is not None
                self.assertEqual(loaded.name, "anime_cel_v3")
                self.assertEqual(loaded.strategy, "semantic")
                self.assertEqual([r.id for r in loaded.regimes], ["sunlit_day", "night_dim"])

                forced = compute_regime_weights(
                    loaded.regimes,
                    (24.0, 32.0, 0.0, 0.0, -14.0, 52.0, 14.0),
                    "sunlit_day",
                )
                self.assertEqual(forced, [1.0, 0.0])
                _, _, blended_hue = blend_regime_targets(loaded.regimes, [0.5, 0.5])
                for h_val in blended_hue:
                    self.assertTrue(h_val < 1e-6 or h_val > 360.0 - 1e-6)

    def test_structural_validation_rejects_malformed_profile_fields(self) -> None:
        base = _valid_profile_payload()
        self.assertIsNotNone(parse_color_profile(base, "fallback"))

        self.assertIsNone(parse_color_profile({**base, "regimes": []}, "fallback"))

        missing_centroid = deepcopy(base)
        cent = _first_regime_dict(missing_centroid)["centroid"]
        assert is_json_dict(cent)
        del cent["skinContrast"]
        self.assertIsNone(parse_color_profile(missing_centroid, "fallback"))

        bad_anchors = deepcopy(base)
        anchors = _first_regime_dict(bad_anchors)["skinAnchors"]
        assert is_json_dict(anchors)
        anchors["luma"] = [70.0, 75.0, 80.0, 85.0]
        self.assertIsNone(parse_color_profile(bad_anchors, "fallback"))

        bool_filmic = deepcopy(base)
        filmic = _first_regime_dict(bool_filmic)["filmic"]
        assert is_json_dict(filmic)
        filmic["shadowFloor"] = True
        self.assertIsNone(parse_color_profile(bool_filmic, "fallback"))

        dup_id = deepcopy(base)
        _first_regime_dict(dup_id, 1)["id"] = "sunlit_day"
        self.assertIsNone(parse_color_profile(dup_id, "fallback"))

    def test_lora_block_partition_and_scaling_pure_python(self) -> None:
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

        def _get_path(_folder: str, name: str) -> str:
            return f"/loras/{name}"

        def _load_torch_file(_path: str, _safe: bool = True) -> dict[object, object]:
            return {"raw": 1}

        def _convert_lora(data: Mapping[object, object]) -> dict[object, object]:
            return dict(data)

        def _keys_unet(_m: object, km: dict[object, object]) -> dict[object, object]:
            return {**km, "unet": "k"}

        def _keys_clip(_c: object, km: dict[object, object]) -> dict[object, object]:
            return {**km, "clip": "k"}

        def _load_lora(_conv: object, _km: object) -> dict[object, object]:
            return loaded

        node = PromptIDELoraBlockWeight()
        model = _DummyPatchTarget("unet")
        clip = _DummyPatchTarget("clip")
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
        self.assertIsInstance(out_m, _DummyPatchTarget)
        self.assertIsInstance(out_c, _DummyPatchTarget)
        if isinstance(out_m, _DummyPatchTarget) and isinstance(out_c, _DummyPatchTarget):
            scales = {next(iter(grp.values())): round(strength, 4) for grp, strength in out_m.added}
            self.assertEqual(scales, {"in_p": 0.8, "mid_p": 0.4, "out_p": 0.2, "other_p": 0.8})
            self.assertEqual(out_c.added, [({"cond_stage_model.clip_l.transformer.text_model.weight": "clip_p"}, 0.5)])


if __name__ == "__main__":
    _ = unittest.main()
