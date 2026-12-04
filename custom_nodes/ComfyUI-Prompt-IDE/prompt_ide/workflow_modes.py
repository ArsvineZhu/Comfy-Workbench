from __future__ import annotations

import importlib
from collections.abc import Iterable, Mapping
from copy import deepcopy
from dataclasses import dataclass, fields
from math import isfinite

from ._types import JsonObject, PromptNodeMap, is_json_dict, is_object_list

MODE_CLASS = "PromptIDEWorkflowModes"
SHARED_NUMBERS = ("controlnet_strength", "ipadapter_strength", "lower_erase_ratio")


class WorkflowModeError(ValueError):
    def __init__(self, code: str, field: str, detail: str) -> None:
        super().__init__(f"{code}: {field}: {detail}")
        self.code = code
        self.field = field


@dataclass(frozen=True)
class ModeValues:
    use_scene: bool
    use_estimated_pose: bool
    use_controlnet: bool
    use_ipadapter: bool
    use_lower_erase: bool
    use_mask_erase: bool
    use_wash: bool
    use_upscale: bool
    use_face: bool
    main_denoise: float

    def outputs(self) -> tuple[bool | float, ...]:
        return tuple(self._slot_value(slot.name) for slot in fields(self))

    def _slot_value(self, name: str) -> bool | float:
        value: object = getattr(self, name)
        if not isinstance(value, bool | float):
            raise TypeError(f"Invalid mode field type for {name}")
        return value


def invalid(field: str, detail: str) -> WorkflowModeError:
    return WorkflowModeError("WORKFLOW_MODE_PARAMETER_INVALID", field, detail)


def option(inputs: Mapping[str, object], field: str, values: tuple[str, ...]) -> str:
    value = inputs.get(field)
    if not isinstance(value, str) or value not in values:
        raise invalid(field, f"请选择 {' / '.join(values)}")
    return value


def boolean(inputs: Mapping[str, object], field: str) -> bool:
    value = inputs.get(field)
    if not isinstance(value, bool):
        raise invalid(field, "需要布尔值")
    return value


def number(inputs: Mapping[str, object], field: str, *, ratio: bool = False) -> float:
    raw = inputs.get(field)
    if type(raw) is int:
        value = float(raw)
    elif type(raw) is float:
        value = raw
    else:
        raise invalid(field, "需要有限数值")
    try:
        if not isfinite(value):
            raise invalid(field, "需要有限数值")
    except OverflowError:
        raise invalid(field, "需要有限数值") from None
    if ratio and not 0 <= value <= 1:
        raise invalid(field, "范围为 0–1")
    return value


def compute_modes(inputs: Mapping[str, object]) -> ModeValues:
    scene = option(inputs, "source", ("scene", "empty")) == "scene"
    estimated = option(inputs, "pose_source", ("estimated", "drawn")) == "estimated"
    controlnet_strength = number(inputs, "controlnet_strength")
    ipadapter_strength = number(inputs, "ipadapter_strength")
    lower_erase_ratio = number(inputs, "lower_erase_ratio", ratio=True)
    denoise = number(inputs, "img2img_denoise", ratio=True)
    return ModeValues(
        use_scene=scene,
        use_estimated_pose=estimated,
        use_controlnet=boolean(inputs, "controlnet_enabled") and controlnet_strength != 0,
        use_ipadapter=boolean(inputs, "ipadapter_enabled") and ipadapter_strength != 0,
        use_lower_erase=lower_erase_ratio > 0,
        use_mask_erase=boolean(inputs, "mask_erase_enabled"),
        use_wash=boolean(inputs, "wash_enabled"),
        use_upscale=boolean(inputs, "upscale_enabled"),
        use_face=boolean(inputs, "face_enabled"),
        main_denoise=denoise if scene else 1.0,
    )


def link(value: object) -> tuple[str, int] | None:
    if is_object_list(value) and len(value) == 2:
        source = value[0]
        slot = value[1]
        if isinstance(source, str) and type(slot) is int:
            return source, slot
    return None


def _node_inputs(node: Mapping[str, object]) -> JsonObject:
    raw = node.get("inputs")
    return raw if is_json_dict(raw) else {}


def ancestors(prompt: Mapping[str, JsonObject], roots: Iterable[str]) -> set[str]:
    result: set[str] = set()
    pending = list(roots)
    while pending:
        node_id = pending.pop()
        if node_id in result or node_id not in prompt:
            continue
        result.add(node_id)
        edges = [edge[0] for value in _node_inputs(prompt[node_id]).values() if (edge := link(value))]
        pending.extend(edges)
    return result


def normalize_production_prompt(
    prompt: PromptNodeMap,
    partial_execution_targets: list[str] | None = None,
) -> PromptNodeMap:
    mode_ids = [node_id for node_id, node in prompt.items() if node.get("class_type") == MODE_CLASS]
    if not mode_ids:
        return prompt
    if len(mode_ids) != 1:
        raise WorkflowModeError("WORKFLOW_MODES_AMBIGUOUS", "modes", "当前工作流包含多个生成模式节点")

    nodes_mod = importlib.import_module("nodes")

    mode_id = mode_ids[0]
    mode_inputs: JsonObject = dict(_node_inputs(prompt[mode_id]))
    controlled: dict[str, int] = {}
    literal_switches: dict[str, bool] = {}
    for node_id, node in prompt.items():
        if node.get("class_type") == "ComfySwitchNode":
            switch_value = _node_inputs(node).get("switch")
            edge = link(switch_value)
            if edge and edge[0] == mode_id:
                controlled[node_id] = edge[1]
            elif type(switch_value) is bool:
                literal_switches[node_id] = switch_value

    candidate_roots = {mode_id}
    for field in SHARED_NUMBERS:
        edge = link(mode_inputs.get(field))
        if edge:
            source, slot = edge
            primitive = prompt.get(source)
            if slot != 0 or primitive is None or primitive.get("class_type") != "PrimitiveFloat":
                raise invalid(field, "需要字面量或核心 PrimitiveFloat 输出")
            mode_inputs[field] = _node_inputs(primitive).get("value")
            candidate_roots.add(source)
    outputs = compute_modes(mode_inputs).outputs()

    resolved_switches: dict[str, bool] = dict(literal_switches)
    for node_id, slot in controlled.items():
        if not 0 <= slot < 9:
            raise invalid(f"{node_id}.switch", "开关需要生成模式的 BOOLEAN 输出")
        resolved_switches[node_id] = bool(outputs[slot])

    for node_id, active in resolved_switches.items():
        inputs = _node_inputs(prompt[node_id])
        selected = "on_true" if active else "on_false"
        selected_edge = link(inputs.get(selected))
        if not selected_edge or selected_edge[0] not in prompt:
            raise WorkflowModeError("WORKFLOW_MODE_INPUT_MISSING", f"{node_id}.{selected}", "选中的分支未连接")
        for branch in ("on_true", "on_false"):
            if edge := link(inputs.get(branch)):
                candidate_roots.add(edge[0])

    normalized: PromptNodeMap = deepcopy(prompt)
    for node_id, node in normalized.items():
        node_in = node.get("inputs")
        if not is_json_dict(node_in):
            continue
        for name, value in list(node_in.items()):
            edge = link(value)
            if edge and edge[0] == mode_id:
                if not 0 <= edge[1] < len(outputs):
                    raise invalid(f"{node_id}.{name}", "生成模式输出不存在")
                node_in[name] = outputs[edge[1]]
        if node.get("class_type") == "PromptIDESkinLightingGrade" and node_in.get("reference_enabled") is False:
            ref_edge = link(node_in.pop("reference_image", None))
            if ref_edge and ref_edge[0] in prompt:
                candidate_roots.add(ref_edge[0])
            node_in["reference_match"] = 0.0
    candidates = ancestors(prompt, candidate_roots)
    for node_id, active in resolved_switches.items():
        discard = "on_false" if active else "on_true"
        node_in = normalized[node_id].get("inputs")
        if is_json_dict(node_in):
            node_in.pop(discard, None)

    del normalized[mode_id]
    mappings_obj: object = getattr(nodes_mod, "NODE_CLASS_MAPPINGS", None)
    node_mappings: JsonObject = mappings_obj if is_json_dict(mappings_obj) else {}
    preserve = set(normalized) - candidates
    if partial_execution_targets is None:
        for node_id, node in normalized.items():
            class_type = node.get("class_type")
            cls_obj = node_mappings.get(class_type) if isinstance(class_type, str) else None
            if bool(getattr(cls_obj, "OUTPUT_NODE", False)):
                preserve.add(node_id)
    else:
        preserve.update(partial_execution_targets)
    for node_id, node in normalized.items():
        class_type = node.get("class_type")
        if not isinstance(class_type, str) or class_type not in node_mappings:
            preserve.add(node_id)
    needed = ancestors(normalized, preserve)
    return {
        node_id: node for node_id, node in normalized.items()
        if node_id not in candidates or node_id in needed
    }
