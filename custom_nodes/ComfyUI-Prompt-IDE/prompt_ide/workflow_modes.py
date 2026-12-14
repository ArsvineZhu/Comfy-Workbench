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
    if not isinstance(val := obj.get(key), str):
        raise ValueError(f"workflow_modes.json: expected string for '{key}'")
    return val


def _expect_str_tuple(obj: Mapping[str, object], key: str) -> tuple[str, ...]:
    if not is_object_list(raw := obj.get(key)) or not all(isinstance(elem, str) for elem in raw):
        raise ValueError(f"workflow_modes.json: expected string list for '{key}'")
    return tuple(elem for elem in raw if isinstance(elem, str))


def _load_spec() -> _WorkflowModesSpec:
    if not is_json_dict(raw := json.loads(SPEC_PATH.read_text(encoding="utf-8"))):
        raise ValueError("workflow_modes.json must be a JSON object")
    if "schemaVersion" in raw:
        raise ValueError("workflow_modes.json must not contain legacy 'schemaVersion'")
    if not is_object_list(raw_inputs := raw.get("inputs")):
        raise ValueError("workflow_modes.json: 'inputs' must be a list")
    input_rules: list[_InputRule] = []
    for item in raw_inputs:
        if not is_json_dict(item):
            raise ValueError("workflow_modes.json: input entry must be an object")
        allowed = _expect_str_tuple(item, "allowed") if "allowed" in item else ()
        input_rules.append(_InputRule(_expect_str(item, "name"), _expect_str(item, "kind"), allowed))

    if not is_object_list(raw_outputs := raw.get("outputs")):
        raise ValueError("workflow_modes.json: 'outputs' must be a list")
    output_rules: list[_OutputRule] = []
    for item in raw_outputs:
        if (
            not is_json_dict(item)
            or type(slot := item.get("slot")) is not int
            or not is_json_dict(expr := item.get("expr"))
        ):
            raise ValueError("workflow_modes.json: invalid output entry")
        output_rules.append(_OutputRule(slot, _expect_str(item, "name"), _expect_str(item, "kind"), expr))
    output_rules.sort(key=lambda rule: rule.slot)

    if not is_object_list(raw_rules := raw.get("postFoldRules")):
        raise ValueError("workflow_modes.json: 'postFoldRules' must be a list")
    post_fold_rules: list[_PostFoldRule] = []
    for item in raw_rules:
        if not is_json_dict(item):
            raise ValueError("workflow_modes.json: postFoldRules entry must be an object")
        set_in = item.get("setInputs")
        post_fold_rules.append(
            _PostFoldRule(
                _expect_str(item, "classType"),
                _expect_str(item, "whenInputFalse"),
                _expect_str(item, "dropLinkedInput"),
                set_in if is_json_dict(set_in) else {},
            )
        )
    return _WorkflowModesSpec(
        _expect_str(raw, "modeClass"),
        _expect_str(raw, "switchClass"),
        _expect_str(raw, "primitiveFloatClass"),
        _expect_str_tuple(raw, "sharedNumberInputs"),
        tuple(input_rules),
        tuple(output_rules),
        frozenset(r.slot for r in output_rules if r.kind == "bool"),
        tuple(post_fold_rules),
        frozenset(_expect_str_tuple(raw, "defaultOutputClasses")),
    )


_SPEC = _load_spec()
MODE_CLASS = _SPEC.mode_class
SHARED_NUMBERS = _SPEC.shared_number_inputs


class WorkflowModeError(ValueError):
    def __init__(self, code: str, field: str, detail: str) -> None:
        super().__init__(f"{code}: {field}: {detail}")
        self.code, self.field = code, field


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
        if not isinstance(value := getattr(self, name), bool | float):
            raise TypeError(f"Invalid mode field type for {name}")
        return value


def invalid(field: str, detail: str) -> WorkflowModeError:
    return WorkflowModeError("WORKFLOW_MODE_PARAMETER_INVALID", field, detail)


def option(inputs: Mapping[str, object], field: str, values: tuple[str, ...]) -> str:
    if not isinstance(value := inputs.get(field), str) or value not in values:
        raise invalid(field, f"请选择 {' / '.join(values)}")
    return value


def boolean(inputs: Mapping[str, object], field: str) -> bool:
    if not isinstance(value := inputs.get(field), bool):
        raise invalid(field, "需要布尔值")
    return value


def number(inputs: Mapping[str, object], field: str, *, ratio: bool = False) -> float:
    raw = inputs.get(field)
    if type(raw) not in {int, float}:
        raise invalid(field, "需要有限数值")
    try:
        value = float(raw) if isinstance(raw, int | float) else 0.0
        if not isfinite(value):
            raise invalid(field, "需要有限数值")
    except OverflowError:
        raise invalid(field, "需要有限数值") from None
    if ratio and not 0 <= value <= 1:
        raise invalid(field, "范围为 0–1")
    return value


def _eval_output_expr(
    expr: Mapping[str, object], parsed: Mapping[str, str | bool | float], computed: Mapping[str, bool | float]
) -> bool | float:
    op = _expect_str(expr, "op")
    if op == "eq":
        return parsed[_expect_str(expr, "input")] == _expect_str(expr, "value")
    if op == "and_nonzero":
        return bool(parsed[_expect_str(expr, "flag")]) and parsed[_expect_str(expr, "number")] != 0
    if op == "gt":
        num, threshold = parsed[_expect_str(expr, "input")], expr.get("value")
        if not isinstance(num, float) or not isinstance(threshold, int | float):
            raise ValueError("Invalid gt expression in workflow_modes.json")
        return num > float(threshold)
    if op == "input":
        if not isinstance(val := parsed[_expect_str(expr, "input")], bool | float):
            raise ValueError("Invalid input expression in workflow_modes.json")
        return val
    if op == "if_output_else":
        if not isinstance(else_val := expr.get("elseValue"), int | float):
            raise ValueError("Invalid if_output_else expression in workflow_modes.json")
        if not bool(computed[_expect_str(expr, "condition")]):
            return float(else_val)
        if not isinstance(then_val := parsed[_expect_str(expr, "thenInput")], float):
            raise ValueError("Invalid thenInput expression in workflow_modes.json")
        return then_val
    raise ValueError(f"Unknown workflow_modes.json expression op: {op}")


def compute_modes(inputs: Mapping[str, object]) -> ModeValues:
    parsed: dict[str, str | bool | float] = {}
    for rule in _SPEC.inputs:
        if rule.kind == "enum":
            parsed[rule.name] = option(inputs, rule.name, rule.allowed)
        elif rule.kind == "bool":
            parsed[rule.name] = boolean(inputs, rule.name)
        elif rule.kind in {"ratio", "number"}:
            parsed[rule.name] = number(inputs, rule.name, ratio=rule.kind == "ratio")
        else:
            raise ValueError(f"Unknown input kind in workflow_modes.json: {rule.kind}")
    computed: dict[str, bool | float] = {}
    for out_rule in _SPEC.outputs:
        computed[out_rule.name] = _eval_output_expr(out_rule.expr, parsed, computed)
    return ModeValues(
        bool(computed["use_scene"]),
        bool(computed["use_estimated_pose"]),
        bool(computed["use_controlnet"]),
        bool(computed["use_ipadapter"]),
        bool(computed["use_lower_erase"]),
        bool(computed["use_mask_erase"]),
        bool(computed["use_wash"]),
        bool(computed["use_upscale"]),
        bool(computed["use_face"]),
        float(computed["main_denoise"]),
    )


def link(value: object) -> tuple[str, int] | None:
    if is_object_list(value) and len(value) == 2 and isinstance(value[0], str) and type(value[1]) is int:
        return value[0], value[1]
    return None


def _node_inputs(node: Mapping[str, object]) -> JsonObject:
    return raw if is_json_dict(raw := node.get("inputs")) else {}


def ancestors(prompt: Mapping[str, JsonObject], roots: Iterable[str]) -> set[str]:
    result, pending = set[str](), list(roots)
    while pending:
        node_id = pending.pop()
        if node_id not in result and node_id in prompt:
            result.add(node_id)
            pending.extend(edge[0] for value in _node_inputs(prompt[node_id]).values() if (edge := link(value)))
    return result


def normalize_production_prompt(
    prompt: PromptNodeMap, partial_execution_targets: list[str] | None = None
) -> PromptNodeMap:
    mode_ids = [node_id for node_id, node in prompt.items() if node.get("class_type") == MODE_CLASS]
    if not mode_ids:
        return prompt
    if len(mode_ids) != 1:
        raise WorkflowModeError("WORKFLOW_MODES_AMBIGUOUS", "modes", "当前工作流包含多个生成模式节点")
    nodes_mod, mode_id = importlib.import_module("nodes"), mode_ids[0]
    mode_inputs: JsonObject = dict(_node_inputs(prompt[mode_id]))
    controlled, literal_switches = dict[str, int](), dict[str, bool]()
    for node_id, node in prompt.items():
        if node.get("class_type") == _SPEC.switch_class:
            sw = _node_inputs(node).get("switch")
            if (edge := link(sw)) and edge[0] == mode_id:
                controlled[node_id] = edge[1]
            elif type(sw) is bool:
                literal_switches[node_id] = sw

    candidate_roots = {mode_id}
    for field in SHARED_NUMBERS:
        if edge := link(mode_inputs.get(field)):
            source, slot = edge
            if (
                slot != 0
                or (prim := prompt.get(source)) is None
                or prim.get("class_type") != _SPEC.primitive_float_class
            ):
                raise invalid(field, "需要字面量或核心 PrimitiveFloat 输出")
            mode_inputs[field] = _node_inputs(prim).get("value")
            candidate_roots.add(source)
    outputs = compute_modes(mode_inputs).outputs()

    resolved_switches: dict[str, bool] = dict(literal_switches)
    for node_id, slot in controlled.items():
        if slot not in _SPEC.bool_slots:
            raise invalid(f"{node_id}.switch", "开关需要生成模式的 BOOLEAN 输出")
        resolved_switches[node_id] = bool(outputs[slot])

    for node_id, active in resolved_switches.items():
        inputs, selected = _node_inputs(prompt[node_id]), "on_true" if active else "on_false"
        if not (selected_edge := link(inputs.get(selected))) or selected_edge[0] not in prompt:
            raise WorkflowModeError("WORKFLOW_MODE_INPUT_MISSING", f"{node_id}.{selected}", "选中的分支未连接")
        for branch in ("on_true", "on_false"):
            if edge := link(inputs.get(branch)):
                candidate_roots.add(edge[0])

    normalized: PromptNodeMap = deepcopy(prompt)
    for node_id, node in normalized.items():
        if not is_json_dict(node_in := node.get("inputs")):
            continue
        for name, value in list(node_in.items()):
            if (edge := link(value)) and edge[0] == mode_id:
                if not 0 <= edge[1] < len(outputs):
                    raise invalid(f"{node_id}.{name}", "生成模式输出不存在")
                node_in[name] = outputs[edge[1]]
        for rule in _SPEC.post_fold_rules:
            if node.get("class_type") == rule.class_type and node_in.get(rule.when_input_false) is False:
                if (ref_edge := link(node_in.pop(rule.drop_linked_input, None))) and ref_edge[0] in prompt:
                    candidate_roots.add(ref_edge[0])
                for key, val in rule.set_inputs.items():
                    node_in[key] = deepcopy(val)

    candidates = ancestors(prompt, candidate_roots)
    for node_id, active in resolved_switches.items():
        if is_json_dict(node_in := normalized[node_id].get("inputs")):
            node_in.pop("on_false" if active else "on_true", None)

    del normalized[mode_id]
    node_mappings: JsonObject = m if is_json_dict(m := getattr(nodes_mod, "NODE_CLASS_MAPPINGS", None)) else {}
    preserve = set(normalized) - candidates
    if partial_execution_targets is None:
        for node_id, node in normalized.items():
            cls_obj = node_mappings.get(ct) if isinstance(ct := node.get("class_type"), str) else None
            if bool(getattr(cls_obj, "OUTPUT_NODE", False)):
                preserve.add(node_id)
    else:
        preserve.update(partial_execution_targets)
    for node_id, node in normalized.items():
        if not isinstance(ct := node.get("class_type"), str) or ct not in node_mappings:
            preserve.add(node_id)
    needed = ancestors(normalized, preserve)
    return {node_id: node for node_id, node in normalized.items() if node_id not in candidates or node_id in needed}
