from __future__ import annotations

import importlib
import json
from collections.abc import Iterable, Mapping
from copy import deepcopy
from dataclasses import dataclass, fields
from math import isfinite
from pathlib import Path

from ._types import JsonObject, PromptNodeMap, is_json_dict, is_object_list

SPEC_PATH = Path(__file__).with_name("workflow_modes.json")


@dataclass(frozen=True)
class _InputRule:
    name: str
    kind: str
    allowed: tuple[str, ...]


@dataclass(frozen=True)
class _OutputRule:
    slot: int
    name: str
    kind: str
    expr: JsonObject


@dataclass(frozen=True)
class _PostFoldRule:
    class_type: str
    when_input_false: str
    drop_linked_input: str
    set_inputs: JsonObject


@dataclass(frozen=True)
class _WorkflowModesSpec:
    mode_class: str
    switch_class: str
    primitive_float_class: str
    shared_number_inputs: tuple[str, ...]
    inputs: tuple[_InputRule, ...]
    outputs: tuple[_OutputRule, ...]
    bool_slots: frozenset[int]
    post_fold_rules: tuple[_PostFoldRule, ...]
    default_output_classes: frozenset[str]


def _expect_str(obj: Mapping[str, object], key: str) -> str:
    val = obj.get(key)
    if not isinstance(val, str):
        raise ValueError(f"workflow_modes.json: expected string for '{key}'")
    return val


def _expect_str_tuple(obj: Mapping[str, object], key: str) -> tuple[str, ...]:
    raw = obj.get(key)
    if not is_object_list(raw):
        raise ValueError(f"workflow_modes.json: expected list for '{key}'")
    items: list[str] = []
    for elem in raw:
        if not isinstance(elem, str):
            raise ValueError(f"workflow_modes.json: expected string element in '{key}'")
        items.append(elem)
    return tuple(items)


def _load_spec() -> _WorkflowModesSpec:
    raw: object = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
    if not is_json_dict(raw):
        raise ValueError("workflow_modes.json must be a JSON object")

    raw_inputs = raw.get("inputs")
    if not is_object_list(raw_inputs):
        raise ValueError("workflow_modes.json: 'inputs' must be a list")
    input_rules: list[_InputRule] = []
    for item in raw_inputs:
        if not is_json_dict(item):
            raise ValueError("workflow_modes.json: input entry must be an object")
        allowed = _expect_str_tuple(item, "allowed") if "allowed" in item else ()
        input_rules.append(_InputRule(_expect_str(item, "name"), _expect_str(item, "kind"), allowed))

    raw_outputs = raw.get("outputs")
    if not is_object_list(raw_outputs):
        raise ValueError("workflow_modes.json: 'outputs' must be a list")
    output_rules: list[_OutputRule] = []
    for item in raw_outputs:
        if not is_json_dict(item):
            raise ValueError("workflow_modes.json: output entry must be an object")
        slot = item.get("slot")
        expr = item.get("expr")
        if type(slot) is not int or not is_json_dict(expr):
            raise ValueError("workflow_modes.json: invalid output entry")
        output_rules.append(_OutputRule(slot, _expect_str(item, "name"), _expect_str(item, "kind"), expr))
    output_rules.sort(key=lambda rule: rule.slot)

    raw_rules = raw.get("postFoldRules")
    if not is_object_list(raw_rules):
        raise ValueError("workflow_modes.json: 'postFoldRules' must be a list")
    post_fold_rules: list[_PostFoldRule] = []
    for item in raw_rules:
        if not is_json_dict(item):
            raise ValueError("workflow_modes.json: postFoldRules entry must be an object")
        set_inputs = item.get("setInputs")
        post_fold_rules.append(
            _PostFoldRule(
                class_type=_expect_str(item, "classType"),
                when_input_false=_expect_str(item, "whenInputFalse"),
                drop_linked_input=_expect_str(item, "dropLinkedInput"),
                set_inputs=set_inputs if is_json_dict(set_inputs) else {},
            )
        )

    return _WorkflowModesSpec(
        mode_class=_expect_str(raw, "modeClass"),
        switch_class=_expect_str(raw, "switchClass"),
        primitive_float_class=_expect_str(raw, "primitiveFloatClass"),
        shared_number_inputs=_expect_str_tuple(raw, "sharedNumberInputs"),
        inputs=tuple(input_rules),
        outputs=tuple(output_rules),
        bool_slots=frozenset(rule.slot for rule in output_rules if rule.kind == "bool"),
        post_fold_rules=tuple(post_fold_rules),
        default_output_classes=frozenset(_expect_str_tuple(raw, "defaultOutputClasses")),
    )


_SPEC = _load_spec()
MODE_CLASS = _SPEC.mode_class
SHARED_NUMBERS = _SPEC.shared_number_inputs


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


def _eval_output_expr(
    expr: Mapping[str, object],
    parsed: Mapping[str, str | bool | float],
    computed: Mapping[str, bool | float],
) -> bool | float:
    op = _expect_str(expr, "op")
    if op == "eq":
        return parsed[_expect_str(expr, "input")] == _expect_str(expr, "value")
    if op == "and_nonzero":
        flag = parsed[_expect_str(expr, "flag")]
        num = parsed[_expect_str(expr, "number")]
        return bool(flag) and num != 0
    if op == "gt":
        num = parsed[_expect_str(expr, "input")]
        threshold = expr.get("value")
        if not isinstance(num, float) or not isinstance(threshold, int | float):
            raise ValueError("Invalid gt expression in workflow_modes.json")
        return num > float(threshold)
    if op == "input":
        val = parsed[_expect_str(expr, "input")]
        if not isinstance(val, bool | float):
            raise ValueError("Invalid input expression in workflow_modes.json")
        return val
    if op == "if_output_else":
        cond = computed[_expect_str(expr, "condition")]
        else_val = expr.get("elseValue")
        if not isinstance(else_val, int | float):
            raise ValueError("Invalid if_output_else expression in workflow_modes.json")
        if bool(cond):
            then_val = parsed[_expect_str(expr, "thenInput")]
            if not isinstance(then_val, float):
                raise ValueError("Invalid thenInput expression in workflow_modes.json")
            return then_val
        return float(else_val)
    raise ValueError(f"Unknown workflow_modes.json expression op: {op}")


def compute_modes(inputs: Mapping[str, object]) -> ModeValues:
    parsed: dict[str, str | bool | float] = {}
    for rule in _SPEC.inputs:
        if rule.kind == "enum":
            parsed[rule.name] = option(inputs, rule.name, rule.allowed)
        elif rule.kind == "bool":
            parsed[rule.name] = boolean(inputs, rule.name)
        elif rule.kind == "ratio":
            parsed[rule.name] = number(inputs, rule.name, ratio=True)
        elif rule.kind == "number":
            parsed[rule.name] = number(inputs, rule.name)
        else:
            raise ValueError(f"Unknown input kind in workflow_modes.json: {rule.kind}")

    computed: dict[str, bool | float] = {}
    for out_rule in _SPEC.outputs:
        computed[out_rule.name] = _eval_output_expr(out_rule.expr, parsed, computed)

    return ModeValues(
        use_scene=bool(computed["use_scene"]),
        use_estimated_pose=bool(computed["use_estimated_pose"]),
        use_controlnet=bool(computed["use_controlnet"]),
        use_ipadapter=bool(computed["use_ipadapter"]),
        use_lower_erase=bool(computed["use_lower_erase"]),
        use_mask_erase=bool(computed["use_mask_erase"]),
        use_wash=bool(computed["use_wash"]),
        use_upscale=bool(computed["use_upscale"]),
        use_face=bool(computed["use_face"]),
        main_denoise=float(computed["main_denoise"]),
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
        if node.get("class_type") == _SPEC.switch_class:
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
            if slot != 0 or primitive is None or primitive.get("class_type") != _SPEC.primitive_float_class:
                raise invalid(field, "需要字面量或核心 PrimitiveFloat 输出")
            mode_inputs[field] = _node_inputs(primitive).get("value")
            candidate_roots.add(source)
    outputs = compute_modes(mode_inputs).outputs()

    resolved_switches: dict[str, bool] = dict(literal_switches)
    for node_id, slot in controlled.items():
        if slot not in _SPEC.bool_slots:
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
        for rule in _SPEC.post_fold_rules:
            if node.get("class_type") == rule.class_type and node_in.get(rule.when_input_false) is False:
                ref_edge = link(node_in.pop(rule.drop_linked_input, None))
                if ref_edge and ref_edge[0] in prompt:
                    candidate_roots.add(ref_edge[0])
                for key, val in rule.set_inputs.items():
                    node_in[key] = deepcopy(val)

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
    return {node_id: node for node_id, node in normalized.items() if node_id not in candidates or node_id in needed}
