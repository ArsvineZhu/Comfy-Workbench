from collections.abc import Iterable, Mapping
from copy import deepcopy
from dataclasses import dataclass, fields
from math import isfinite


MODE_CLASS = "PromptIDEWorkflowModes"
SHARED_NUMBERS = ("controlnet_strength", "ipadapter_strength", "lower_erase_ratio")


class WorkflowModeError(ValueError):
    def __init__(self, code: str, field: str, detail: str):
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
        return tuple(getattr(self, slot.name) for slot in fields(self))


def invalid(field: str, detail: str) -> WorkflowModeError:
    return WorkflowModeError("WORKFLOW_MODE_PARAMETER_INVALID", field, detail)


def option(inputs: Mapping[str, object], field: str, values: tuple[str, ...]) -> str:
    value = inputs.get(field)
    if not isinstance(value, str) or value not in values:
        raise invalid(field, f"请选择 {' / '.join(values)}")
    return value


def boolean(inputs: Mapping[str, object], field: str) -> bool:
    value = inputs.get(field)
    if type(value) is not bool:
        raise invalid(field, "需要布尔值")
    return value


def number(inputs: Mapping[str, object], field: str, *, ratio: bool = False) -> float:
    value = inputs.get(field)
    if type(value) not in (int, float):
        raise invalid(field, "需要有限数值")
    try:
        value = float(value)
    except OverflowError:
        raise invalid(field, "需要有限数值") from None
    if not isfinite(value):
        raise invalid(field, "需要有限数值")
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
    if isinstance(value, list) and len(value) == 2:
        source, slot = value
        if isinstance(source, str) and type(slot) is int:
            return source, slot
    return None


def ancestors(prompt: dict[str, dict], roots: Iterable[str]) -> set[str]:
    result: set[str] = set()
    pending = list(roots)
    while pending:
        node_id = pending.pop()
        if node_id in result or node_id not in prompt:
            continue
        result.add(node_id)
        for value in prompt[node_id].get("inputs", {}).values():
            if edge := link(value):
                pending.append(edge[0])
    return result


def normalize_production_prompt(
    prompt: dict[str, dict],
    partial_execution_targets: list[str] | None = None,
) -> dict[str, dict]:
    mode_ids = [node_id for node_id, node in prompt.items() if node.get("class_type") == MODE_CLASS]
    if not mode_ids:
        return prompt
    if len(mode_ids) != 1:
        raise WorkflowModeError("WORKFLOW_MODES_AMBIGUOUS", "modes", "当前工作流包含多个生成模式节点")

    import nodes

    mode_id = mode_ids[0]
    mode_inputs = dict(prompt[mode_id].get("inputs", {}))
    controlled = {
        node_id: edge[1]
        for node_id, node in prompt.items()
        if node.get("class_type") == "ComfySwitchNode"
        and (edge := link(node.get("inputs", {}).get("switch")))
        and edge[0] == mode_id
    }
    candidate_roots = {mode_id}
    for field in SHARED_NUMBERS:
        edge = link(mode_inputs.get(field))
        if edge:
            source, slot = edge
            primitive = prompt.get(source, {})
            if slot != 0 or primitive.get("class_type") != "PrimitiveFloat":
                raise invalid(field, "需要字面量或核心 PrimitiveFloat 输出")
            mode_inputs[field] = primitive.get("inputs", {}).get("value")
            candidate_roots.add(source)
    outputs = compute_modes(mode_inputs).outputs()

    for node_id, slot in controlled.items():
        if not 0 <= slot < 9:
            raise invalid(f"{node_id}.switch", "开关需要生成模式的 BOOLEAN 输出")
        inputs = prompt[node_id]["inputs"]
        selected = "on_true" if outputs[slot] else "on_false"
        selected_edge = link(inputs.get(selected))
        if not selected_edge or selected_edge[0] not in prompt:
            raise WorkflowModeError("WORKFLOW_MODE_INPUT_MISSING", f"{node_id}.{selected}", "选中的分支未连接")
        for branch in ("on_true", "on_false"):
            if edge := link(inputs.get(branch)):
                candidate_roots.add(edge[0])

    candidates = ancestors(prompt, candidate_roots)
    normalized = deepcopy(prompt)
    for node_id, node in normalized.items():
        for name, value in node.get("inputs", {}).items():
            edge = link(value)
            if edge and edge[0] == mode_id:
                if not 0 <= edge[1] < len(outputs):
                    raise invalid(f"{node_id}.{name}", "生成模式输出不存在")
                node["inputs"][name] = outputs[edge[1]]
    for node_id, slot in controlled.items():
        discard = "on_false" if outputs[slot] else "on_true"
        normalized[node_id]["inputs"].pop(discard, None)

    del normalized[mode_id]
    preserve = set(normalized) - candidates
    if partial_execution_targets is None:
        preserve.update(
            node_id for node_id, node in normalized.items()
            if getattr(nodes.NODE_CLASS_MAPPINGS.get(node.get("class_type")), "OUTPUT_NODE", False)
        )
    else:
        preserve.update(partial_execution_targets)
    preserve.update(
        node_id for node_id, node in normalized.items()
        if node.get("class_type") not in nodes.NODE_CLASS_MAPPINGS
    )
    needed = ancestors(normalized, preserve)
    return {
        node_id: node for node_id, node in normalized.items()
        if node_id not in candidates or node_id in needed
    }
