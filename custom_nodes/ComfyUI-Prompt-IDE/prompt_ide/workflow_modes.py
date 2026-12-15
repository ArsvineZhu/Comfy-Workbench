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
    if not is_object_list(raw := obj.get(key)) or not all(isinstance(e, str) for e in raw):
        raise ValueError(f"workflow_modes.json: expected string list for '{key}'")
    return tuple(e for e in raw if isinstance(e, str))


def _load_spec() -> _WorkflowModesSpec:
    if not is_json_dict(raw := json.loads(SPEC_PATH.read_text(encoding="utf-8"))):
        raise ValueError("workflow_modes.json must be a JSON object")
    if "schemaVersion" in raw:
        raise ValueError("workflow_modes.json must not contain legacy 'schemaVersion'")
    if (
        not is_object_list(raw_in := raw.get("inputs"))
        or not is_object_list(raw_out := raw.get("outputs"))
        or not is_object_list(raw_pf := raw.get("postFoldRules"))
    ):
        raise ValueError("workflow_modes.json: inputs/outputs/postFoldRules must be lists")
    if not all(is_json_dict(it) for it in (*raw_in, *raw_pf)):
        raise ValueError("workflow_modes.json: input/postFoldRules entries must be objects")
    in_rules = [
        _InputRule(
            _expect_str(it, "name"),
            _expect_str(it, "kind"),
            _expect_str_tuple(it, "allowed") if "allowed" in it else (),
        )
        for it in raw_in
        if is_json_dict(it)
    ]
    out_rules: list[_OutputRule] = []
    for it in raw_out:
        if not is_json_dict(it) or type(slot := it.get("slot")) is not int or not is_json_dict(expr := it.get("expr")):
            raise ValueError("workflow_modes.json: invalid output entry")
        out_rules.append(_OutputRule(slot, _expect_str(it, "name"), _expect_str(it, "kind"), expr))
    out_rules.sort(key=lambda r: r.slot)
    pf_rules = [
        _PostFoldRule(
            _expect_str(it, "classType"),
            _expect_str(it, "whenInputFalse"),
            _expect_str(it, "dropLinkedInput"),
            si if is_json_dict(si := it.get("setInputs")) else {},
        )
        for it in raw_pf
        if is_json_dict(it)
    ]
    mc = _expect_str(raw, "modeClass")
    sc = _expect_str(raw, "switchClass")
    pfc = _expect_str(raw, "primitiveFloatClass")
    sni = _expect_str_tuple(raw, "sharedNumberInputs")
    doc = frozenset(_expect_str_tuple(raw, "defaultOutputClasses"))
    bs = frozenset(r.slot for r in out_rules if r.kind == "bool")
    return _WorkflowModesSpec(mc, sc, pfc, sni, tuple(in_rules), tuple(out_rules), bs, tuple(pf_rules), doc)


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
        return tuple(getattr(self, slot.name) for slot in fields(self))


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
    if type(raw := inputs.get(field)) not in {int, float}:
        raise invalid(field, "需要有限数值")
    try:
        val = float(raw) if isinstance(raw, int | float) else 0.0
    except OverflowError:
        raise invalid(field, "需要有限数值") from None
    if not isfinite(val) or (ratio and not 0 <= val <= 1):
        raise invalid(field, "需要有限数值" if not isfinite(val) else "范围为 0–1")
    return val


def _eval_output_expr(
    expr: Mapping[str, object], parsed: Mapping[str, str | bool | float], computed: Mapping[str, bool | float]
) -> bool | float:
    op = _expect_str(expr, "op")
    if op == "eq":
        return parsed[_expect_str(expr, "input")] == _expect_str(expr, "value")
    if op == "and_nonzero":
        return bool(parsed[_expect_str(expr, "flag")]) and parsed[_expect_str(expr, "number")] != 0
    if op == "gt":
        num = parsed[_expect_str(expr, "input")]
        th = expr.get("value")
        if not isinstance(num, float) or not isinstance(th, int | float):
            raise ValueError("Invalid gt expression in workflow_modes.json")
        return num > float(th)
    if op == "input":
        if not isinstance(val := parsed[_expect_str(expr, "input")], bool | float):
            raise ValueError("Invalid input expression in workflow_modes.json")
        return val
    if op == "if_output_else":
        if not isinstance(ev := expr.get("elseValue"), int | float):
            raise ValueError("Invalid if_output_else expression in workflow_modes.json")
        if not bool(computed[_expect_str(expr, "condition")]):
            return float(ev)
        if not isinstance(tv := parsed[_expect_str(expr, "thenInput")], float):
            raise ValueError("Invalid thenInput expression in workflow_modes.json")
        return tv
    raise ValueError(f"Unknown workflow_modes.json expression op: {op}")


def compute_modes(inputs: Mapping[str, object]) -> ModeValues:
    parsed: dict[str, str | bool | float] = {}
    for r in _SPEC.inputs:
        if r.kind not in {"enum", "bool", "ratio", "number"}:
            raise ValueError(f"Unknown input kind in workflow_modes.json: {r.kind}")
        parsed[r.name] = (
            option(inputs, r.name, r.allowed)
            if r.kind == "enum"
            else (boolean(inputs, r.name) if r.kind == "bool" else number(inputs, r.name, ratio=r.kind == "ratio"))
        )
    c: dict[str, bool | float] = {}
    for out_r in _SPEC.outputs:
        c[out_r.name] = _eval_output_expr(out_r.expr, parsed, c)
    b0 = bool(c["use_scene"])
    b1 = bool(c["use_estimated_pose"])
    b2 = bool(c["use_controlnet"])
    b3 = bool(c["use_ipadapter"])
    b4 = bool(c["use_lower_erase"])
    b5 = bool(c["use_mask_erase"])
    b6 = bool(c["use_wash"])
    b7 = bool(c["use_upscale"])
    b8 = bool(c["use_face"])
    return ModeValues(b0, b1, b2, b3, b4, b5, b6, b7, b8, float(c["main_denoise"]))


def _parse_slot(raw: object) -> int | None:
    if type(raw) is int:
        return raw
    if type(raw) is float and isfinite(raw) and raw.is_integer():
        return int(raw)
    return None


def link(value: object) -> tuple[str, int] | None:
    if (
        is_object_list(value)
        and len(value) == 2
        and isinstance(node_id := value[0], str)
        and bool(node_id.strip())
        and (slot := _parse_slot(value[1])) is not None
    ):
        return (node_id, slot)
    return None


def _node_inputs(node: Mapping[str, object]) -> JsonObject:
    return raw if is_json_dict(raw := node.get("inputs")) else {}


def ancestors(prompt: Mapping[str, JsonObject], roots: Iterable[str]) -> set[str]:
    result = set[str]()
    pending = list(roots)
    while pending:
        nid = pending.pop()
        if nid not in result and nid in prompt:
            result.add(nid)
            pending.extend(e[0] for v in _node_inputs(prompt[nid]).values() if (e := link(v)))
    return result


def _evaluate_mode_outputs(prompt: PromptNodeMap, mode_id: str) -> tuple[tuple[bool | float, ...], set[str]]:
    mode_in: JsonObject = dict(_node_inputs(prompt[mode_id]))
    cand_roots = {mode_id}
    for field in SHARED_NUMBERS:
        if e := link(mode_in.get(field)):
            if e[1] != 0 or (prim := prompt.get(e[0])) is None or prim.get("class_type") != _SPEC.primitive_float_class:
                raise invalid(field, "需要字面量或核心 PrimitiveFloat 输出")
            mode_in[field] = _node_inputs(prim).get("value")
            cand_roots.add(e[0])
    return compute_modes(mode_in).outputs(), cand_roots


def _resolve_switch_branches(
    prompt: PromptNodeMap, mode_id: str, outputs: tuple[bool | float, ...], cand_roots: set[str]
) -> dict[str, bool]:
    controlled = dict[str, int]()
    resolved_sw = dict[str, bool]()
    for nid, n in prompt.items():
        if n.get("class_type") == _SPEC.switch_class:
            sw = _node_inputs(n).get("switch")
            if (e := link(sw)) and e[0] == mode_id:
                controlled[nid] = e[1]
            elif type(sw) is bool:
                resolved_sw[nid] = sw
    for nid, slot in controlled.items():
        if slot not in _SPEC.bool_slots:
            raise invalid(f"{nid}.switch", "开关需要生成模式的 BOOLEAN 输出")
        resolved_sw[nid] = bool(outputs[slot])
    for nid, active in resolved_sw.items():
        ins = _node_inputs(prompt[nid])
        sel = "on_true" if active else "on_false"
        if not (se := link(ins.get(sel))) or se[0] not in prompt:
            raise WorkflowModeError("WORKFLOW_MODE_INPUT_MISSING", f"{nid}.{sel}", "选中的分支未连接")
        cand_roots.update(e[0] for b in ("on_true", "on_false") if (e := link(ins.get(b))))
    return resolved_sw


def _apply_post_fold_rules(
    node: Mapping[str, object], ni: JsonObject, prompt: PromptNodeMap, cand_roots: set[str]
) -> None:
    for r in _SPEC.post_fold_rules:
        if node.get("class_type") == r.class_type and ni.get(r.when_input_false) is False:
            if (re_e := link(ni.pop(r.drop_linked_input, None))) and re_e[0] in prompt:
                cand_roots.add(re_e[0])
            for k, v in r.set_inputs.items():
                ni[k] = deepcopy(v)


def _fold_mode_outputs(
    prompt: PromptNodeMap,
    mode_id: str,
    outputs: tuple[bool | float, ...],
    resolved_sw: Mapping[str, bool],
    cand_roots: set[str],
) -> tuple[PromptNodeMap, set[str]]:
    norm: PromptNodeMap = deepcopy(prompt)
    for nid, node in norm.items():
        if not is_json_dict(ni := node.get("inputs")):
            continue
        for name, val in list(ni.items()):
            if (e := link(val)) and e[0] == mode_id:
                if not 0 <= e[1] < len(outputs):
                    raise invalid(f"{nid}.{name}", "生成模式输出不存在")
                ni[name] = outputs[e[1]]
        _apply_post_fold_rules(node, ni, prompt, cand_roots)
    cands = ancestors(prompt, cand_roots)
    for nid, active in resolved_sw.items():
        if is_json_dict(ni := norm[nid].get("inputs")):
            ni.pop("on_false" if active else "on_true", None)
    del norm[mode_id]
    return norm, cands


def _prune_dead_branches(
    norm: PromptNodeMap,
    cands: set[str],
    nm: Mapping[str, object],
    partial_execution_targets: list[str] | None,
) -> PromptNodeMap:
    preserve = set(norm) - cands
    if partial_execution_targets is None:
        preserve.update(
            nid
            for nid, n in norm.items()
            if isinstance(ct := n.get("class_type"), str) and bool(getattr(nm.get(ct), "OUTPUT_NODE", False))
        )
    else:
        preserve.update(partial_execution_targets)
    preserve.update(nid for nid, n in norm.items() if not isinstance(ct := n.get("class_type"), str) or ct not in nm)
    needed = ancestors(norm, preserve)
    return {nid: n for nid, n in norm.items() if nid not in cands or nid in needed}


def normalize_production_prompt(
    prompt: PromptNodeMap, partial_execution_targets: list[str] | None = None
) -> PromptNodeMap:
    mode_ids = [nid for nid, n in prompt.items() if n.get("class_type") == MODE_CLASS]
    if not mode_ids:
        return prompt
    if len(mode_ids) != 1:
        raise WorkflowModeError("WORKFLOW_MODES_AMBIGUOUS", "modes", "当前工作流包含多个生成模式节点")
    nodes_mod = importlib.import_module("nodes")
    mode_id = mode_ids[0]
    outputs, cand_roots = _evaluate_mode_outputs(prompt, mode_id)
    resolved_sw = _resolve_switch_branches(prompt, mode_id, outputs, cand_roots)
    norm, cands = _fold_mode_outputs(prompt, mode_id, outputs, resolved_sw, cand_roots)
    nm: JsonObject = m if is_json_dict(m := getattr(nodes_mod, "NODE_CLASS_MAPPINGS", None)) else {}
    return _prune_dead_branches(norm, cands, nm, partial_execution_targets)
