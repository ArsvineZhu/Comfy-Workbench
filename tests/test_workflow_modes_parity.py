"""Behavioral parity tests between headless Prompt-IDE and ComfyStudio workflow mode normalizers."""

from __future__ import annotations

import importlib.util
import sys
import types
import unittest
from collections.abc import Callable, Mapping
from copy import deepcopy
from pathlib import Path
from typing import Protocol, cast
from unittest.mock import patch

from comfy_studio.studio.workflows import modes as studio_modes

ROOT = Path(__file__).resolve().parents[1]
PROMPT_IDE_PKG_DIR = ROOT / "custom_nodes" / "ComfyUI-Prompt-IDE" / "prompt_ide"


class _ModeOutputs(Protocol):
    use_scene: bool
    use_estimated_pose: bool
    use_controlnet: bool
    use_ipadapter: bool
    main_denoise: float

    def outputs(self) -> tuple[bool | float, ...]: ...


class _PromptIdeModesModule(Protocol):
    WorkflowModeError: type[Exception]
    compute_modes: Callable[[Mapping[str, object]], _ModeOutputs]
    normalize_production_prompt: Callable[
        [dict[str, dict[str, object]], list[str] | None],
        dict[str, dict[str, object]],
    ]


def _load_prompt_ide_modes() -> _PromptIdeModesModule:
    pkg_name = "_parity_prompt_ide"
    if f"{pkg_name}.workflow_modes" in sys.modules:
        return cast(_PromptIdeModesModule, sys.modules[f"{pkg_name}.workflow_modes"])

    pkg = types.ModuleType(pkg_name)
    pkg.__path__ = [str(PROMPT_IDE_PKG_DIR)]
    sys.modules[pkg_name] = pkg

    for mod_name in ("_types", "workflow_modes"):
        spec = importlib.util.spec_from_file_location(f"{pkg_name}.{mod_name}", PROMPT_IDE_PKG_DIR / f"{mod_name}.py")
        assert spec is not None and spec.loader is not None
        mod = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = mod
        spec.loader.exec_module(mod)
    return cast(_PromptIdeModesModule, sys.modules[f"{pkg_name}.workflow_modes"])


def _node(class_type: str, **inputs: object) -> dict[str, object]:
    return {"class_type": class_type, "inputs": dict(inputs)}


def _base_inputs() -> dict[str, object]:
    return {
        "source": "scene",
        "pose_source": "estimated",
        "controlnet_enabled": True,
        "ipadapter_enabled": True,
        "mask_erase_enabled": True,
        "wash_enabled": True,
        "upscale_enabled": True,
        "face_enabled": True,
        "img2img_denoise": 0.72,
        "controlnet_strength": 0.85,
        "ipadapter_strength": 0.45,
        "lower_erase_ratio": 0.2,
    }


def _sample_graph(mode_overrides: Mapping[str, object] | None = None) -> dict[str, dict[str, object]]:
    mode_in = {**_base_inputs(), **(mode_overrides or {})}
    return {
        "m": _node("PromptIDEWorkflowModes", **mode_in),
        "cn_strength": _node("PrimitiveFloat", value=mode_in["controlnet_strength"]),
        "scene": _node("LoadImage", image="scene.png"),
        "encode": _node("VAEEncode", pixels=["scene", 0]),
        "empty": _node("EmptyLatentImage"),
        "lat_sw": _node("ComfySwitchNode", switch=["m", 0], on_false=["empty", 0], on_true=["encode", 0]),
        "pose": _node("LoadImage", image="pose.png"),
        "animepose": _node("AnimePoseEstimator", image=["pose", 0]),
        "drawn": _node("LoadImage", image="drawn.png"),
        "pose_sw": _node("ComfySwitchNode", switch=["m", 1], on_false=["drawn", 0], on_true=["animepose", 0]),
        "erase": _node("ImageCompositeMasked", destination=["pose_sw", 0]),
        "erase_sw": _node("ComfySwitchNode", switch=["m", 4], on_false=["pose_sw", 0], on_true=["erase", 0]),
        "cn": _node("ControlNetLoader"),
        "control": _node("ControlNetApplyAdvanced", control_net=["cn", 0], image=["erase_sw", 0]),
        "text": _node("CLIPTextEncode", text="1girl"),
        "cond_sw": _node("ComfySwitchNode", switch=["m", 2], on_false=["text", 0], on_true=["control", 0]),
        "model": _node("CheckpointLoaderSimple"),
        "ipa": _node("IPAdapterModelLoader"),
        "ipa_apply": _node("IPAdapterAdvanced", model=["model", 0], ipadapter=["ipa", 0]),
        "ipa_sw": _node("ComfySwitchNode", switch=["m", 3], on_false=["model", 0], on_true=["ipa_apply", 0]),
        "lit_sw": _node("ComfySwitchNode", switch=False, on_false=["ipa_sw", 0], on_true=["ipa_apply", 0]),
        "sample": _node(
            "KSampler",
            model=["lit_sw", 0],
            latent_image=["lat_sw", 0],
            positive=["cond_sw", 0],
            denoise=["m", 9],
        ),
        "decode": _node("VAEDecode", samples=["sample", 0]),
        "grade": _node(
            "PromptIDESkinLightingGrade",
            image=["decode", 0],
            reference_image=["scene", 0],
            reference_match=0.3,
            reference_enabled=["m", 0],
        ),
        "wash": _node("KSampler", latent_image=["grade", 0]),
        "wash_sw": _node("ComfySwitchNode", switch=["m", 6], on_false=["grade", 0], on_true=["wash", 0]),
        "upscale": _node("UltimateSDUpscale", image=["wash_sw", 0]),
        "up_sw": _node("ComfySwitchNode", switch=["m", 7], on_false=["wash_sw", 0], on_true=["upscale", 0]),
        "face": _node("FaceDetailer", image=["up_sw", 0]),
        "face_sw": _node("ComfySwitchNode", switch=["m", 8], on_false=["up_sw", 0], on_true=["face", 0]),
        "out": _node("PreviewImage", images=["face_sw", 0]),
    }


class WorkflowModesParityTests(unittest.TestCase):
    def test_modes_follow_scene_and_control_settings(self) -> None:
        for compute in (_load_prompt_ide_modes().compute_modes, studio_modes.compute_modes):
            scene = compute(_base_inputs())
            self.assertTrue(scene.use_scene)
            self.assertTrue(scene.use_estimated_pose)
            self.assertAlmostEqual(scene.main_denoise, 0.72)

            empty = compute({**_base_inputs(), "source": "empty", "pose_source": "drawn", "controlnet_strength": 0.0})
            self.assertFalse(empty.use_scene)
            self.assertFalse(empty.use_estimated_pose)
            self.assertFalse(empty.use_controlnet)
            self.assertTrue(empty.use_ipadapter)
            self.assertEqual(empty.main_denoise, 1.0)

    def test_compute_modes_outputs_match_across_variants(self) -> None:
        ide_modes = _load_prompt_ide_modes()
        cases: list[dict[str, object]] = [
            _base_inputs(),
            {**_base_inputs(), "source": "empty", "img2img_denoise": 0.4},
            {**_base_inputs(), "pose_source": "drawn", "lower_erase_ratio": 0.0, "mask_erase_enabled": False},
            {**_base_inputs(), "controlnet_strength": 0.0, "ipadapter_strength": 0.0},
            {**_base_inputs(), "controlnet_enabled": False, "ipadapter_enabled": False, "wash_enabled": False},
            {**_base_inputs(), "upscale_enabled": False, "face_enabled": False},
        ]
        for case in cases:
            with self.subTest(case=case):
                self.assertEqual(
                    ide_modes.compute_modes(case).outputs(),
                    studio_modes.compute_modes(case).outputs(),
                )

    def test_compute_modes_rejects_identical_invalid_inputs(self) -> None:
        ide_modes = _load_prompt_ide_modes()
        bad_cases: list[dict[str, object]] = [
            {**_base_inputs(), "source": "invalid"},
            {**_base_inputs(), "pose_source": "manual"},
            {**_base_inputs(), "wash_enabled": "yes"},
            {**_base_inputs(), "lower_erase_ratio": 1.2},
            {**_base_inputs(), "img2img_denoise": -0.1},
            {**_base_inputs(), "controlnet_strength": float("nan")},
        ]
        for case in bad_cases:
            with self.subTest(case=case):
                with self.assertRaises(ide_modes.WorkflowModeError):
                    _ = ide_modes.compute_modes(case)
                with self.assertRaises(studio_modes.WorkflowModeError):
                    _ = studio_modes.compute_modes(case)

    def test_normalize_production_prompt_matches_across_pruning_scenarios(self) -> None:
        ide_modes = _load_prompt_ide_modes()
        scenarios: list[dict[str, object]] = [
            {},
            {"source": "empty", "controlnet_enabled": False, "ipadapter_enabled": False},
            {"pose_source": "drawn", "lower_erase_ratio": 0.0, "wash_enabled": False, "face_enabled": False},
            {"controlnet_strength": 0.0, "upscale_enabled": False},
        ]
        for overrides in scenarios:
            with self.subTest(overrides=overrides):
                graph = _sample_graph(overrides)
                m_inputs = cast(dict[str, object], graph["m"]["inputs"])
                m_inputs["controlnet_strength"] = ["cn_strength", 0]
                registry = {
                    str(node["class_type"]): types.SimpleNamespace(OUTPUT_NODE=node["class_type"] == "PreviewImage")
                    for node in graph.values()
                }
                object_info: dict[str, dict[str, object]] = {
                    class_type: {"output_node": class_type == "PreviewImage"} for class_type in registry
                }
                fake_nodes = {"nodes": types.SimpleNamespace(NODE_CLASS_MAPPINGS=registry)}
                with patch.dict(sys.modules, fake_nodes):
                    ide_result = ide_modes.normalize_production_prompt(deepcopy(graph), None)
                studio_result = studio_modes.normalize_production_prompt(deepcopy(graph), object_info=object_info)
                self.assertEqual(ide_result, studio_result)


if __name__ == "__main__":
    unittest.main()
