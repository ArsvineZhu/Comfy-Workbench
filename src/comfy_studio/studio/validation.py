"""Zero-dependency structural validators matching Studio v2 document contracts."""

from __future__ import annotations

import math
import re
from uuid import UUID

from .types import JsonObject, StudioApiError, is_json_dict, is_object_list

_ALLOWED_ORIGINS = {"manual", "search", "model-trigger", "import"}
_WARDROBE_MODES = {"inherit", "patch", "replace"}
_SHA256_RE = re.compile(r"[0-9a-f]{64}")


def is_valid_sha256(value: object) -> bool:
    return isinstance(value, str) and _SHA256_RE.fullmatch(value) is not None


def validate_uuid(raw: object, label: str = "id") -> str:
    if not isinstance(raw, str):
        raise StudioApiError("INVALID_DOCUMENT", f"{label} 必须是 UUID 字符串。")
    try:
        parsed = UUID(raw)
    except ValueError as exc:
        raise StudioApiError("INVALID_DOCUMENT", f"{label} 不是有效的 UUID。") from exc
    return str(parsed)


def _check_finite_json(value: object, path: str = "") -> None:
    if value is None or isinstance(value, bool | int):
        return
    if isinstance(value, str):
        _ = value.encode("utf-8")
        return
    if isinstance(value, float):
        if not math.isfinite(value):
            raise StudioApiError("INVALID_DOCUMENT", f"{path or 'value'} 包含非有限浮点数。")
        return
    if is_object_list(value):
        for idx, item in enumerate(value):
            _check_finite_json(item, f"{path}[{idx}]")
        return
    if is_json_dict(value):
        for key, item in value.items():
            _check_finite_json(item, f"{path}.{key}")
        return
    raise StudioApiError("INVALID_DOCUMENT", f"{path or 'value'} 包含不支持的 JSON 类型。")


def _require_keys(obj: JsonObject, required: set[str], allowed: set[str], label: str) -> None:
    missing = required - set(obj)
    if missing:
        raise StudioApiError("INVALID_DOCUMENT", f"{label} 缺少必填字段: {', '.join(sorted(missing))}")
    extra = set(obj) - allowed
    if extra:
        raise StudioApiError("INVALID_DOCUMENT", f"{label} 包含未定义字段: {', '.join(sorted(extra))}")


def _validate_origin(raw: object) -> None:
    if raw is None:
        return
    if not is_json_dict(raw):
        raise StudioApiError("INVALID_DOCUMENT", "origin 必须是对象。")
    kind = raw.get("kind")
    if not isinstance(kind, str) or kind not in _ALLOWED_ORIGINS:
        raise StudioApiError("INVALID_DOCUMENT", "origin.kind 无效。")
    if kind == "manual":
        _require_keys(raw, {"kind"}, {"kind"}, "ItemOrigin")
    elif kind == "search":
        _require_keys(raw, {"kind", "provider"}, {"kind", "provider", "query", "externalId"}, "ItemOrigin")
        if not isinstance(raw["provider"], str):
            raise StudioApiError("INVALID_DOCUMENT", "origin.provider 必须是字符串。")
    elif kind == "model-trigger":
        _require_keys(raw, {"kind", "modelName"}, {"kind", "modelName", "relativePath"}, "ItemOrigin")
        if not isinstance(raw["modelName"], str):
            raise StudioApiError("INVALID_DOCUMENT", "origin.modelName 必须是字符串。")
    else:
        _require_keys(raw, {"kind", "source"}, {"kind", "source", "field"}, "ItemOrigin")
        if not isinstance(raw["source"], str):
            raise StudioApiError("INVALID_DOCUMENT", "origin.source 必须是字符串。")


def _validate_token(raw: object) -> None:
    if not is_json_dict(raw):
        raise StudioApiError("INVALID_DOCUMENT", "TagToken 必须是对象。")
    _require_keys(raw, {"id", "raw", "enabled"}, {"id", "raw", "enabled", "redacted", "origin"}, "TagToken")
    _ = validate_uuid(raw["id"], "token.id")
    if not isinstance(raw["raw"], str) or type(raw["enabled"]) is not bool:
        raise StudioApiError("INVALID_DOCUMENT", "TagToken.raw 或 enabled 类型无效。")
    if "redacted" in raw and type(raw["redacted"]) is not bool:
        raise StudioApiError("INVALID_DOCUMENT", "TagToken.redacted 必须是布尔值。")
    _validate_origin(raw.get("origin"))


def _validate_token_list(raw: object, label: str) -> None:
    if not is_object_list(raw):
        raise StudioApiError("INVALID_DOCUMENT", f"{label} 必须是数组。")
    for token in raw:
        _validate_token(token)


def _validate_model_slot(raw: object, label: str) -> None:
    if raw is None:
        return
    if not is_json_dict(raw):
        raise StudioApiError("INVALID_DOCUMENT", f"{label} 必须是对象或 null。")
    _require_keys(raw, {"name", "strength"}, {"name", "strength"}, label)
    if (
        not isinstance(raw["name"], str)
        or isinstance(raw["strength"], bool)
        or not isinstance(raw["strength"], int | float)
    ):
        raise StudioApiError("INVALID_DOCUMENT", f"{label} 字段类型无效。")


def _validate_control_map(raw: object, label: str) -> None:
    if not is_json_dict(raw):
        raise StudioApiError("INVALID_DOCUMENT", f"{label} 必须是键值对象。")
    for key, val in raw.items():
        if not key:
            raise StudioApiError("INVALID_DOCUMENT", f"{label} 的键必须是非空字符串。")
        if not isinstance(val, str | int | float | bool):
            raise StudioApiError("INVALID_DOCUMENT", f"{label}.{key} 必须是字符串、数字或布尔值。")
        if isinstance(val, float) and not math.isfinite(val):
            raise StudioApiError("INVALID_DOCUMENT", f"{label}.{key} 包含非有限浮点数。")


def _validate_sha_map(raw: object, label: str) -> None:
    if not is_json_dict(raw):
        raise StudioApiError("INVALID_DOCUMENT", f"{label} 必须是键值对象。")
    for key, val in raw.items():
        if not key:
            raise StudioApiError("INVALID_DOCUMENT", f"{label} 的键必须是非空字符串。")
        if not is_valid_sha256(val):
            raise StudioApiError("INVALID_DOCUMENT", f"{label}.{key} 必须是 64 位小写十六进制 SHA-256。")


def _validate_scene_workflow(raw: object, label: str) -> None:
    if not is_json_dict(raw):
        raise StudioApiError("INVALID_DOCUMENT", f"{label} 必须是对象。")
    _require_keys(
        raw,
        {"overrides"},
        {"workflowName", "overrides", "inputAssets", "randomSeed", "batchSize"},
        label,
    )
    wf_name = raw.get("workflowName")
    if wf_name is not None and not isinstance(wf_name, str):
        raise StudioApiError("INVALID_DOCUMENT", f"{label}.workflowName 必须是字符串或 null。")
    _validate_control_map(raw["overrides"], f"{label}.overrides")
    if raw.get("inputAssets") is not None:
        _validate_sha_map(raw["inputAssets"], f"{label}.inputAssets")
    random_seed = raw.get("randomSeed")
    if random_seed is not None and type(random_seed) is not bool:
        raise StudioApiError("INVALID_DOCUMENT", f"{label}.randomSeed 必须是布尔值或 null。")
    batch_size = raw.get("batchSize")
    if batch_size is not None and (type(batch_size) is not int or not (1 <= batch_size <= 16)):
        raise StudioApiError("INVALID_DOCUMENT", f"{label}.batchSize 必须是 1 到 16 之间的整数或 null。")


def _validate_scene_folders(raw: object) -> set[str]:
    if not is_object_list(raw):
        raise StudioApiError("INVALID_DOCUMENT", "sceneFolders 必须是数组。")
    ids: set[str] = set()
    for folder in raw:
        if not is_json_dict(folder):
            raise StudioApiError("INVALID_DOCUMENT", "场景文件夹必须是对象。")
        _require_keys(folder, {"id", "title"}, {"id", "title"}, "SceneFolder")
        folder_id = validate_uuid(folder["id"], "folder.id")
        if folder["id"] != folder_id or folder_id in ids:
            raise StudioApiError("INVALID_DOCUMENT", "场景文件夹 ID 重复或格式不正确。")
        title = folder["title"]
        if not isinstance(title, str) or not title.strip():
            raise StudioApiError("INVALID_DOCUMENT", "场景文件夹名称不能为空。")
        ids.add(folder_id)
    return ids


def validate_collection(value: object) -> JsonObject:
    _check_finite_json(value, "collection")
    if not is_json_dict(value):
        raise StudioApiError("INVALID_DOCUMENT", "PromptCollection 必须是 JSON 对象。")
    required = {
        "kind",
        "schemaVersion",
        "id",
        "title",
        "basePresetId",
        "workflowName",
        "modelBinding",
        "shared",
        "activeSceneId",
        "scenes",
        "lintEnabled",
        "defaultSceneSections",
    }
    _require_keys(value, required, required | {"workflowParams", "sceneFolders"}, "PromptCollection")
    if value["kind"] != "prompt-ide.collection" or value["schemaVersion"] != 2:
        raise StudioApiError("INVALID_DOCUMENT", "不支持的合集版本或类型。")
    _ = validate_uuid(value["id"], "collection.id")
    if not isinstance(value["title"], str) or type(value["lintEnabled"]) is not bool:
        raise StudioApiError("INVALID_DOCUMENT", "合集标题或开关字段无效。")
    if value["basePresetId"] is not None:
        _ = validate_uuid(value["basePresetId"], "collection.basePresetId")
    if value["workflowName"] is not None and not isinstance(value["workflowName"], str):
        raise StudioApiError("INVALID_DOCUMENT", "collection.workflowName 必须是字符串或 null。")
    if value["activeSceneId"] is not None:
        _ = validate_uuid(value["activeSceneId"], "collection.activeSceneId")
    if value.get("workflowParams") is not None:
        _validate_control_map(value["workflowParams"], "collection.workflowParams")

    binding = value["modelBinding"]
    if not is_json_dict(binding):
        raise StudioApiError("INVALID_DOCUMENT", "modelBinding 必须是对象。")
    for key in binding:
        if key not in {"checkpoint", "characterLora", "styleLora"}:
            raise StudioApiError("INVALID_DOCUMENT", f"modelBinding 包含未知字段 {key}。")
    if binding.get("checkpoint") is not None and not isinstance(binding["checkpoint"], str):
        raise StudioApiError("INVALID_DOCUMENT", "modelBinding.checkpoint 必须是字符串或 null。")
    _validate_model_slot(binding.get("characterLora"), "modelBinding.characterLora")
    _validate_model_slot(binding.get("styleLora"), "modelBinding.styleLora")

    shared = value["shared"]
    if not is_json_dict(shared):
        raise StudioApiError("INVALID_DOCUMENT", "shared 必须是对象。")
    layers = {"triggers", "style", "character", "wardrobe", "negative"}
    _require_keys(shared, layers, layers, "CollectionShared")
    for layer in layers:
        _validate_token_list(shared[layer], f"shared.{layer}")

    default_secs = value["defaultSceneSections"]
    if not is_object_list(default_secs) or not all(isinstance(s, str) and len(s) >= 1 for s in default_secs):
        raise StudioApiError("INVALID_DOCUMENT", "defaultSceneSections 必须是非空字符串数组。")

    folder_ids = _validate_scene_folders(value.get("sceneFolders", []))
    scenes = value["scenes"]
    if not is_object_list(scenes):
        raise StudioApiError("INVALID_DOCUMENT", "scenes 必须是数组。")
    for scene in scenes:
        if not is_json_dict(scene):
            raise StudioApiError("INVALID_DOCUMENT", "PromptScene 必须是对象。")
        _require_keys(
            scene,
            {"id", "title", "sections", "override", "negative", "updatedAt"},
            {"id", "title", "note", "folderId", "labels", "sections", "override", "negative", "updatedAt", "workflow"},
            "PromptScene",
        )
        _ = validate_uuid(scene["id"], "scene.id")
        if not isinstance(scene["title"], str) or not isinstance(scene["updatedAt"], str):
            raise StudioApiError("INVALID_DOCUMENT", "scene.title 或 updatedAt 无效。")
        if "note" in scene and not isinstance(scene["note"], str):
            raise StudioApiError("INVALID_DOCUMENT", "scene.note 必须是字符串。")
        folder_id = scene.get("folderId")
        if folder_id is not None and (not isinstance(folder_id, str) or folder_id not in folder_ids):
            raise StudioApiError("INVALID_DOCUMENT", "场景所属的文件夹不存在。")
        labels = scene.get("labels", [])
        if not is_object_list(labels) or not all(isinstance(label, str) and label.strip() for label in labels):
            raise StudioApiError("INVALID_DOCUMENT", "场景标签必须是非空字符串组成的数组。")
        if scene.get("workflow") is not None:
            _validate_scene_workflow(scene["workflow"], "scene.workflow")
        _validate_token_list(scene["negative"], "scene.negative")

        sections = scene["sections"]
        if not is_object_list(sections):
            raise StudioApiError("INVALID_DOCUMENT", "scene.sections 必须是数组。")
        for sec in sections:
            if not is_json_dict(sec):
                raise StudioApiError("INVALID_DOCUMENT", "TagSection 必须是对象。")
            _require_keys(sec, {"id", "title", "enabled", "tokens"}, {"id", "title", "enabled", "tokens"}, "TagSection")
            _ = validate_uuid(sec["id"], "section.id")
            if not isinstance(sec["title"], str) or not sec["title"] or type(sec["enabled"]) is not bool:
                raise StudioApiError("INVALID_DOCUMENT", "TagSection 字段无效。")
            _validate_token_list(sec["tokens"], "section.tokens")

        ov = scene["override"]
        if not is_json_dict(ov):
            raise StudioApiError("INVALID_DOCUMENT", "scene.override 必须是对象。")
        _require_keys(
            ov,
            {"wardrobeMode", "wardrobeTokens", "suppressedTokenIds"},
            {"wardrobeMode", "wardrobeTokens", "suppressedTokenIds"},
            "SceneOverride",
        )
        if ov["wardrobeMode"] not in _WARDROBE_MODES:
            raise StudioApiError("INVALID_DOCUMENT", "scene.override.wardrobeMode 无效。")
        _validate_token_list(ov["wardrobeTokens"], "scene.override.wardrobeTokens")
        suppressed = ov["suppressedTokenIds"]
        if not is_object_list(suppressed) or not all(validate_uuid(sid, "suppressedTokenId") for sid in suppressed):
            raise StudioApiError("INVALID_DOCUMENT", "suppressedTokenIds 必须是 UUID 数组。")
    return value


def validate_preset(value: object) -> JsonObject:
    _check_finite_json(value, "preset")
    if not is_json_dict(value):
        raise StudioApiError("INVALID_DOCUMENT", "PromptBasePreset 必须是 JSON 对象。")
    required = {"kind", "schemaVersion", "id", "title", "description", "styleTokens", "negativeTokens"}
    _require_keys(value, required, required | {"styleLora"}, "PromptBasePreset")
    if value["kind"] != "prompt-ide.preset" or value["schemaVersion"] != 2:
        raise StudioApiError("INVALID_DOCUMENT", "不支持的预设版本或类型。")
    _ = validate_uuid(value["id"], "preset.id")
    if not isinstance(value["title"], str) or not isinstance(value["description"], str):
        raise StudioApiError("INVALID_DOCUMENT", "预设标题或描述无效。")
    _validate_token_list(value["styleTokens"], "preset.styleTokens")
    _validate_token_list(value["negativeTokens"], "preset.negativeTokens")
    _validate_model_slot(value.get("styleLora"), "preset.styleLora")
    return value


def validate_bundle(value: object) -> JsonObject:
    _check_finite_json(value, "bundle")
    if not is_json_dict(value):
        raise StudioApiError("INVALID_DOCUMENT", "CollectionBundle 必须是 JSON 对象。")
    required = {"kind", "schemaVersion", "presets", "collections"}
    _require_keys(value, required, required, "CollectionBundle")
    if value["kind"] != "prompt-ide.bundle" or value["schemaVersion"] != 2:
        raise StudioApiError("INVALID_DOCUMENT", "不支持的数据包格式。")
    presets = value["presets"]
    collections = value["collections"]
    if not is_object_list(presets) or not is_object_list(collections):
        raise StudioApiError("INVALID_DOCUMENT", "数据包 presets 或 collections 必须是数组。")
    for stored in presets:
        if not is_json_dict(stored):
            raise StudioApiError("INVALID_DOCUMENT", "StoredPreset 必须是对象。")
        _require_keys(stored, {"preset", "revision", "updatedAt"}, {"preset", "revision", "updatedAt"}, "StoredPreset")
        _ = validate_preset(stored["preset"])
    for col in collections:
        _ = validate_collection(col)
    return value
