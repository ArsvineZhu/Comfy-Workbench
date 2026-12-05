"""Configurable semantic conflict detection rules stored in SQLite StudioStore."""

from __future__ import annotations

import copy
from collections.abc import Mapping

from comfy_studio.studio.store import StudioStore
from comfy_studio.studio.types import JsonObject, StudioApiError, is_json_dict, is_object_list

_KV_KEY = "lint_rules"

DEFAULT_LINT_RULES: JsonObject = {
    "version": 1,
    "exemptPatterns": ["BREAK", "AND", "<lora:*>", "embedding:*"],
    "rules": [
        {
            "id": "framing-shot",
            "label": "景别构图互斥",
            "kind": "mutually-exclusive",
            "severity": "warning",
            "tags": ["full body", "cowboy shot", "upper body", "portrait", "close-up", "wide shot", "very wide shot"],
            "message": "多个景别/构图词同时生效可能稀释构图控制",
            "enabled": True,
        },
        {
            "id": "camera-angle",
            "label": "机位视角互斥",
            "kind": "mutually-exclusive",
            "severity": "warning",
            "tags": ["from above", "from below", "from behind", "from side", "straight-on", "dutch angle"],
            "message": "同一画面同时指定多个主拍摄角度可能冲突",
            "enabled": True,
        },
        {
            "id": "eye-gaze",
            "label": "视线状态互斥",
            "kind": "mutually-exclusive",
            "severity": "warning",
            "tags": ["looking at viewer", "looking away", "looking back", "looking up", "looking down", "eyes closed"],
            "message": "多个视线方向或闭眼词条同时出现",
            "enabled": True,
        },
        {
            "id": "lighting-time",
            "label": "时段与光照互斥",
            "kind": "mutually-exclusive",
            "severity": "warning",
            "tags": ["day", "night", "sunset", "sunrise", "twilight", "darkness"],
            "message": "昼夜时段词条互斥",
            "enabled": True,
        },
        {
            "id": "girl-count",
            "label": "女孩数量互斥",
            "kind": "mutually-exclusive",
            "severity": "error",
            "tags": ["1girl", "2girls", "3girls", "multiple girls"],
            "message": "人数标签互相矛盾",
            "enabled": True,
        },
        {
            "id": "solo-vs-multi",
            "label": "单人与多人互斥",
            "kind": "contradiction",
            "severity": "error",
            "left": ["solo"],
            "right": ["2girls", "3girls", "multiple girls", "2boys", "multiple boys", "group", "crowd"],
            "message": "solo 与多人标签互相矛盾",
            "enabled": True,
        },
        {
            "id": "main-posture",
            "label": "主姿态互斥",
            "kind": "mutually-exclusive",
            "severity": "warning",
            "tags": ["standing", "sitting", "lying", "kneeling", "squatting", "on back", "on stomach"],
            "message": "多个主要身体姿态同时启用可能产生畸变",
            "enabled": True,
        },
        {
            "id": "environment-indoor-outdoor",
            "label": "室内外环境互斥",
            "kind": "contradiction",
            "severity": "warning",
            "left": ["indoors", "bedroom", "classroom", "office"],
            "right": ["outdoors", "sky", "blue sky", "forest", "beach", "street"],
            "message": "室内场景与室外元素词条同时生效",
            "enabled": True,
        },
        {
            "id": "footwear-conflict",
            "label": "鞋袜状态互斥",
            "kind": "contradiction",
            "severity": "warning",
            "left": ["barefoot", "no shoes"],
            "right": ["boots", "high heels", "sneakers", "loafers", "mary janes", "shoes"],
            "message": "赤脚与穿鞋词条同时生效",
            "enabled": True,
        },
        {
            "id": "hair-length-conflict",
            "label": "发型长度互斥",
            "kind": "mutually-exclusive",
            "severity": "warning",
            "tags": ["short hair", "medium hair", "long hair", "very long hair", "absurdly long hair"],
            "message": "多个头发长度标签相互冲突",
            "enabled": True,
        },
        {
            "id": "simple-vs-detailed-bg",
            "label": "纯色与复杂背景互斥",
            "kind": "contradiction",
            "severity": "warning",
            "left": ["simple background", "white background", "black background", "grey background"],
            "right": ["detailed background", "scenery", "landscape", "cityscape"],
            "message": "极简纯色背景与精细背景词条矛盾",
            "enabled": True,
        },
    ],
}


def _clean_str_list(raw: object) -> list[str]:
    if not is_object_list(raw):
        return []
    return [item.strip() for item in raw if isinstance(item, str) and item.strip()]


def validate_lint_rules(raw: object) -> JsonObject:
    if not is_json_dict(raw):
        raise StudioApiError("INVALID_REQUEST", "冲突规则必须为 JSON 对象。")
    rules_raw = raw.get("rules")
    if not is_object_list(rules_raw):
        raise StudioApiError("INVALID_REQUEST", "缺少 rules 数组。")
    clean_rules: list[JsonObject] = []
    seen_ids: set[str] = set()
    for idx, item in enumerate(rules_raw):
        if not is_json_dict(item):
            raise StudioApiError("INVALID_REQUEST", f"第 {idx + 1} 条规则不是对象。")
        rule_id = item.get("id")
        label = item.get("label")
        kind = item.get("kind")
        if not isinstance(rule_id, str) or not rule_id.strip() or rule_id in seen_ids:
            raise StudioApiError("INVALID_REQUEST", f"第 {idx + 1} 条规则缺少唯一 id。")
        seen_ids.add(rule_id)
        if not isinstance(label, str) or not label.strip():
            raise StudioApiError("INVALID_REQUEST", f"规则 {rule_id} 缺少标题。")
        if kind not in {"mutually-exclusive", "contradiction"}:
            raise StudioApiError("INVALID_REQUEST", f"规则 {rule_id} 的 kind 无效。")
        sev = item.get("severity")
        severity = sev if sev in {"warning", "error"} else "warning"
        enabled = bool(item.get("enabled", True))
        msg_raw = item.get("message")
        clean_rule: JsonObject = {
            "id": rule_id.strip(),
            "label": label.strip(),
            "kind": kind,
            "severity": severity,
            "enabled": enabled,
        }
        if isinstance(msg_raw, str) and msg_raw.strip():
            clean_rule["message"] = msg_raw.strip()
        if kind == "mutually-exclusive":
            tags = _clean_str_list(item.get("tags"))
            if len(tags) < 2:
                raise StudioApiError("INVALID_REQUEST", f"互斥规则 {rule_id} 至少需要 2 个词条。")
            clean_rule["tags"] = tags
        else:
            left = _clean_str_list(item.get("left"))
            right = _clean_str_list(item.get("right"))
            if not left or not right:
                raise StudioApiError("INVALID_REQUEST", f"对立规则 {rule_id} 的左右集合均不能为空。")
            clean_rule["left"] = left
            clean_rule["right"] = right
        clean_rules.append(clean_rule)
    return {"version": 1, "exemptPatterns": _clean_str_list(raw.get("exemptPatterns")), "rules": clean_rules}


def load_lint_rules(store: StudioStore) -> JsonObject:
    raw = store.get_kv(_KV_KEY)
    if raw is None:
        return copy.deepcopy(DEFAULT_LINT_RULES)
    try:
        return validate_lint_rules(raw)
    except StudioApiError:
        return copy.deepcopy(DEFAULT_LINT_RULES)


def save_lint_rules(store: StudioStore, payload: Mapping[str, object]) -> JsonObject:
    validated = validate_lint_rules(dict(payload))
    store.put_kv(_KV_KEY, validated)
    return validated
