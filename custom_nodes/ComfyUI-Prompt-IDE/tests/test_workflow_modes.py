from __future__ import annotations

import json
import sys
import unittest
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

if str(_ROOT := Path(__file__).resolve().parents[1]) not in sys.path:
    sys.path.insert(0, str(_ROOT))
if True:
    from prompt_ide._types import JsonObject, PromptNodeMap, is_json_dict, is_object_list
    from prompt_ide.workflow_modes import SPEC_PATH, WorkflowModeError, compute_modes, normalize_production_prompt

DEFAULT: JsonObject = json.loads(
    '{"source":"scene","pose_source":"estimated","controlnet_enabled":true,"ipadapter_ena'
    'bled":true,"mask_erase_enabled":true,"wash_enabled":true,"upscale_enabled":true,"fac'
    'e_enabled":true,"img2img_denoise":0.75,"controlnet_strength":0.8,"ipadapter_strength'
    '":0.4,"lower_erase_ratio":0.15}'
)


def node(class_type: str, **inputs: object) -> JsonObject:
    return {"class_type": class_type, "inputs": dict(inputs)}


def _inputs(prompt: PromptNodeMap, node_id: str) -> JsonObject:
    raw = prompt[node_id].get("inputs")
    if not is_json_dict(raw):
        raise AssertionError(f"Expected inputs dict for node {node_id}")
    return raw


def fixture() -> PromptNodeMap:
    graph: PromptNodeMap = {
        "m": node("PromptIDEWorkflowModes", **DEFAULT),
        "float": node("PrimitiveFloat", value=0.8),
        "scene": node("LoadImage", image="scene.png"),
        "encode": node("VAEEncode", pixels=["scene", 0]),
        "empty": node("EmptyLatentImage"),
        "prepare:latent": node("ComfySwitchNode", switch=["m", 0], on_false=["empty", 0], on_true=["encode", 0]),
        "pose": node("LoadImage", image="pose.png"),
        "animepose": node("AnimePoseEstimator", image=["pose", 0]),
        "drawn": node("LoadImage", image="drawn.png"),
        "prepare:pose": node("ComfySwitchNode", switch=["m", 1], on_false=["drawn", 0], on_true=["animepose", 0]),
        "erase": node("ImageCompositeMasked", destination=["prepare:pose", 0]),
        "prepare:erase": node("ComfySwitchNode", switch=["m", 4], on_false=["prepare:pose", 0], on_true=["erase", 0]),
        "cn": node("ControlNetLoader", control_net_name="control.safetensors"),
        "control": node(
            "ControlNetApplyAdvanced", control_net=["cn", 0], image=["prepare:erase", 0], strength=["float", 0]
        ),
        "text": node("CLIPTextEncode", text="portrait"),
        "conditions:switch": node("ComfySwitchNode", switch=["m", 2], on_false=["text", 0], on_true=["control", 0]),
        "model": node("CheckpointLoaderSimple"),
        "ipa": node("IPAdapterModelLoader", ipadapter_file="ipa.safetensors"),
        "ipa:apply": node("IPAdapterAdvanced", model=["model", 0], ipadapter=["ipa", 0]),
        "ipa:switch": node("ComfySwitchNode", switch=["m", 3], on_false=["model", 0], on_true=["ipa:apply", 0]),
        "sample": node(
            "KSampler",
            model=["ipa:switch", 0],
            latent_image=["prepare:latent", 0],
            positive=["conditions:switch", 0],
            denoise=["m", 9],
        ),
        "image": node("VAEDecode", samples=["sample", 0]),
        "wash": node("KSampler", latent_image=["image", 0]),
        "wash:switch": node("ComfySwitchNode", switch=["m", 6], on_false=["image", 0], on_true=["wash", 0]),
        "upscale": node("UltimateSDUpscale", image=["wash:switch", 0]),
        "upscale:switch": node("ComfySwitchNode", switch=["m", 7], on_false=["wash:switch", 0], on_true=["upscale", 0]),
        "face": node("FaceDetailer", image=["upscale:switch", 0]),
        "face:switch": node("ComfySwitchNode", switch=["m", 8], on_false=["upscale:switch", 0], on_true=["face", 0]),
        "output": node("PreviewImage", images=["face:switch", 0]),
    }
    _inputs(graph, "m")["controlnet_strength"] = ["float", 0]
    return graph


def _nodes_modules(graph: PromptNodeMap) -> dict[str, object]:
    registry = {
        value["class_type"]: SimpleNamespace(OUTPUT_NODE=value["class_type"] == "PreviewImage")
        for value in graph.values()
    }
    return {"nodes": SimpleNamespace(NODE_CLASS_MAPPINGS=registry)}


class WorkflowModesTests(unittest.TestCase):
    graph: PromptNodeMap

    def setUp(self) -> None:
        self.graph = fixture()
        active_patch = patch.dict(sys.modules, _nodes_modules(self.graph))
        _ = active_patch.start()
        self.addCleanup(active_patch.stop)

    def test_empty_and_disabled_features(self) -> None:
        inputs = _inputs(self.graph, "m")
        inputs.update(
            source="empty",
            controlnet_enabled=False,
            ipadapter_strength=0,
            wash_enabled=False,
            upscale_enabled=False,
            face_enabled=False,
        )
        saved = deepcopy(self.graph)
        result = normalize_production_prompt(self.graph)
        self.assertEqual(self.graph, saved)
        for unused in ("m", "scene", "encode", "cn", "pose", "drawn", "ipa", "wash", "upscale", "face"):
            self.assertNotIn(unused, result)
        self.assertEqual(_inputs(result, "sample")["denoise"], 1.0)
        self.assertEqual(_inputs(result, "wash:switch"), {"switch": False, "on_false": ["image", 0]})
        self.assertEqual(_inputs(result, "upscale:switch"), {"switch": False, "on_false": ["wash:switch", 0]})
        self.assertEqual(_inputs(result, "face:switch"), {"switch": False, "on_false": ["upscale:switch", 0]})

    def test_drawn_with_zero_erase_and_unknown_branch(self) -> None:
        _inputs(self.graph, "m").update(pose_source="drawn", lower_erase_ratio=0)
        self.graph["unknown"] = node("UnavailableThirdPartyNode", image=["pose", 0])
        result = normalize_production_prompt(self.graph, ["output"])
        self.assertTrue(("drawn" in result) and ("pose" in result))
        self.assertTrue((("unknown" in result) and ("animepose" not in result)) and ("erase" not in result))
        self.assertEqual(_inputs(result, "prepare:erase")["on_false"], ["prepare:pose", 0])

    def test_zero_controlnet_strength_and_disabled_ipadapter(self) -> None:
        _inputs(self.graph, "float")["value"] = 0
        _inputs(self.graph, "m")["ipadapter_enabled"] = False
        result = normalize_production_prompt(self.graph)
        for unused in ("float", "cn", "control", "pose", "ipa", "ipa:apply"):
            self.assertNotIn(unused, result)
        self.assertEqual(_inputs(result, "conditions:switch"), {"switch": False, "on_false": ["text", 0]})
        self.assertEqual(_inputs(result, "ipa:switch"), {"switch": False, "on_false": ["model", 0]})

    def test_main_sampler_keeps_inputs_after_face_disabled(self) -> None:
        original = normalize_production_prompt(self.graph)
        _inputs(self.graph, "m")["face_enabled"] = False
        updated = normalize_production_prompt(self.graph)
        for name in ("sample", "image", "model", "ipa:switch", "conditions:switch", "prepare:latent", "prepare:pose"):
            self.assertEqual(original[name], updated[name])
        self.assertNotIn("face", updated)

    def test_bad_parameter_and_missing_branch_are_actionable(self) -> None:
        with self.assertRaisesRegex(WorkflowModeError, "lower_erase_ratio"):
            _ = compute_modes({**DEFAULT, "lower_erase_ratio": 1.1})
        bad_link_graph = deepcopy(self.graph)
        _inputs(bad_link_graph, "m")["controlnet_strength"] = ["   ", 0]
        with self.assertRaisesRegex(WorkflowModeError, "controlnet_strength"):
            _ = normalize_production_prompt(bad_link_graph)
        del _inputs(self.graph, "pose")["image"]
        del _inputs(self.graph, "prepare:pose")["on_true"]
        with self.assertRaisesRegex(WorkflowModeError, "WORKFLOW_MODE_INPUT_MISSING.*on_true"):
            _ = normalize_production_prompt(self.graph)

    def test_no_modes_keeps_unrelated_prompt(self) -> None:
        custom: PromptNodeMap = {"id": node("UnknownNode", samples="value")}
        self.assertIs(normalize_production_prompt(custom), custom)

    def test_dual_ipadapter_keeps_style_path_when_empty_and_character_ipa_disabled(self) -> None:
        graph = deepcopy(self.graph)
        graph["9"] = node("ImageScale", image=["scene", 0])
        graph["119"] = node("PromptIDEImageDesaturate", image=["9", 0])
        graph["120"] = node("ImageBlur", image=["119", 0])
        graph["encode"] = node("VAEEncode", pixels=["120", 0])
        graph["35"] = node("LoadImage", image="char_ref.png")
        graph["34"] = node("CLIPVisionLoader", clip_name="clip_vision.safetensors")
        _inputs(graph, "ipa:apply")["image"] = ["35", 0]
        _inputs(graph, "ipa:apply")["clip_vision"] = ["34", 0]
        graph["121"] = node(
            "IPAdapterAdvanced",
            model=["ipa:switch", 0],
            ipadapter=["ipa", 0],
            clip_vision=["34", 0],
            image=["scene", 0],
            weight=0.65,
            weight_type="style transfer",
        )
        graph["122"] = node("ComfySwitchNode", switch=True, on_false=["ipa:switch", 0], on_true=["121", 0])
        _inputs(graph, "sample")["model"] = ["122", 0]
        _inputs(graph, "m").update(source="empty", ipadapter_enabled=False)
        with patch.dict(sys.modules, _nodes_modules(graph)):
            result = normalize_production_prompt(graph)
        for required in ("scene", "ipa", "34", "121", "122", "ipa:switch", "sample"):
            self.assertIn(required, result)
        for pruned in ("9", "119", "120", "encode", "35", "ipa:apply"):
            self.assertNotIn(pruned, result)
        self.assertEqual(_inputs(result, "ipa:switch"), {"switch": False, "on_false": ["model", 0]})
        self.assertEqual(_inputs(result, "121")["image"], ["scene", 0])
        self.assertEqual(_inputs(result, "sample")["denoise"], 1.0)

    def test_literal_boolean_switches_prune_disabled_lighting_and_grade_dependencies(self) -> None:
        graph = deepcopy(self.graph)
        graph["35"] = node("LoadImage", image="char_ref.png")
        graph["34"] = node("CLIPVisionLoader", clip_name="clip_vision.safetensors")
        _inputs(graph, "ipa:apply")["image"] = ["35", 0]
        _inputs(graph, "ipa:apply")["clip_vision"] = ["34", 0]
        graph["121"] = node(
            "IPAdapterAdvanced",
            model=["ipa:switch", 0],
            ipadapter=["ipa", 0],
            clip_vision=["34", 0],
            image=["scene", 0],
            weight=0.65,
            weight_type="style transfer",
        )
        graph["122"] = node("ComfySwitchNode", switch=False, on_false=["ipa:switch", 0], on_true=["121", 0])
        graph["post_ipa"] = node(
            "IPAdapterAdvanced",
            model=["model", 0],
            ipadapter=["ipa", 0],
            clip_vision=["34", 0],
            image=["scene", 0],
            weight=0.45,
            weight_type="style transfer",
        )
        graph["post_switch"] = node("ComfySwitchNode", switch=False, on_false=["model", 0], on_true=["post_ipa", 0])
        _inputs(graph, "sample")["model"] = ["122", 0]
        _inputs(graph, "upscale")["model"] = ["post_switch", 0]
        _inputs(graph, "m").update(source="empty", ipadapter_enabled=False, wash_enabled=False, face_enabled=False)
        with patch.dict(sys.modules, _nodes_modules(graph)):
            result = normalize_production_prompt(graph)
        for pruned in ("scene", "encode", "35", "ipa", "34", "ipa:apply", "121", "post_ipa"):
            self.assertNotIn(pruned, result)
        self.assertEqual(_inputs(result, "122"), {"switch": False, "on_false": ["ipa:switch", 0]})
        self.assertEqual(_inputs(result, "post_switch"), {"switch": False, "on_false": ["model", 0]})

    def test_empty_mode_prunes_scene_gated_ipa_and_skin_reference_image(self) -> None:
        graph = deepcopy(self.graph)
        graph["35"] = node("LoadImage", image="char_ref.png")
        graph["34"] = node("CLIPVisionLoader", clip_name="clip_vision.safetensors")
        _inputs(graph, "ipa:apply")["image"] = ["35", 0]
        _inputs(graph, "ipa:apply")["clip_vision"] = ["34", 0]
        graph["121"] = node(
            "IPAdapterAdvanced",
            model=["ipa:switch", 0],
            ipadapter=["ipa", 0],
            clip_vision=["34", 0],
            image=["scene", 0],
            weight=0.65,
            weight_type="style transfer",
        )
        graph["122"] = node("ComfySwitchNode", switch=True, on_false=["ipa:switch", 0], on_true=["121", 0])
        graph["scene_gate"] = node("ComfySwitchNode", switch=["m", 0], on_false=["ipa:switch", 0], on_true=["122", 0])
        graph["grade"] = node(
            "PromptIDESkinLightingGrade",
            image=["image", 0],
            reference_image=["scene", 0],
            reference_match=0.25,
            reference_enabled=["m", 0],
        )
        _inputs(graph, "sample")["model"] = ["scene_gate", 0]
        _inputs(graph, "upscale")["image"] = ["grade", 0]
        _inputs(graph, "m").update(source="empty", ipadapter_enabled=False, wash_enabled=False, face_enabled=False)
        with patch.dict(sys.modules, _nodes_modules(graph)):
            result = normalize_production_prompt(graph)
        for pruned in ("scene", "encode", "35", "ipa", "34", "ipa:apply", "121", "122"):
            self.assertNotIn(pruned, result)
        self.assertEqual(_inputs(result, "scene_gate"), {"switch": False, "on_false": ["ipa:switch", 0]})
        self.assertNotIn("reference_image", _inputs(result, "grade"))
        self.assertEqual(_inputs(result, "grade")["reference_match"], 0.0)
        self.assertFalse(_inputs(result, "grade")["reference_enabled"])

    def test_shared_golden_corpus_and_spec_sync(self) -> None:
        raw_spec: object = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
        self.assertTrue(is_json_dict(raw_spec))
        assert is_json_dict(raw_spec)
        self.assertNotIn("schemaVersion", raw_spec)
        repo_root = Path(__file__).resolve().parents[3]
        go_spec = repo_root / "internal" / "domain" / "workflows" / "spec" / "workflow_modes.json"
        if go_spec.is_file():
            self.assertEqual(SPEC_PATH.read_text(encoding="utf-8"), go_spec.read_text(encoding="utf-8"))
        golden_path = repo_root / "tests" / "fixtures" / "workflow_modes_golden.json"
        if not golden_path.is_file():
            return
        raw_doc: object = json.loads(golden_path.read_text(encoding="utf-8"))
        self.assertTrue(is_json_dict(raw_doc))
        if not is_json_dict(raw_doc):
            return
        cases = raw_doc.get("cases")
        self.assertTrue(is_object_list(cases))
        if not is_object_list(cases):
            return
        for case in cases:
            self.assertTrue(is_json_dict(case))
            if not is_json_dict(case):
                continue
            name = str(case.get("name", "unnamed"))
            raw_prompt = case.get("prompt")
            raw_expected = case.get("expected")
            if not is_json_dict(raw_prompt) or not is_json_dict(raw_expected):
                raise AssertionError(f"Invalid golden case: {name}")
            prompt: PromptNodeMap = {
                node_id: node_val for node_id, node_val in raw_prompt.items() if is_json_dict(node_val)
            }
            registry = {
                value["class_type"]: SimpleNamespace(OUTPUT_NODE=value["class_type"] in {"PreviewImage", "SaveImage"})
                for value in prompt.values()
                if isinstance(value.get("class_type"), str)
            }
            with (
                self.subTest(case=name),
                patch.dict(sys.modules, {"nodes": SimpleNamespace(NODE_CLASS_MAPPINGS=registry)}),
            ):
                actual = normalize_production_prompt(prompt)
                self.assertEqual(actual, raw_expected)
