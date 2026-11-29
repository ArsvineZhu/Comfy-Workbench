"""Asset and work library operations over the shared JSON store."""

from __future__ import annotations

import base64
import binascii
import copy
import json
from collections.abc import Mapping
from typing import Literal
from uuid import uuid4

from .._types import JsonObject, is_json_dict, is_object_list
from ..storage import AtomicJsonStore, RestoreResult, StorageError, object_uuid
from .validation import validate

type RecordKind = Literal["asset", "work"]

stores: dict[RecordKind, AtomicJsonStore] = {
    "asset": AtomicJsonStore("assets", lambda record: validate(record, "StoredAsset")),
    "work": AtomicJsonStore("works", lambda record: validate(record, "StoredWork")),
}


def _str(mapping: Mapping[str, object], key: str) -> str:
    value = mapping.get(key)
    if not isinstance(value, str):
        raise StorageError("INVALID_DOCUMENT", f"记录缺少字符串字段 {key}。")
    return value


def _dict(mapping: Mapping[str, object], key: str) -> JsonObject:
    value = mapping.get(key)
    if not is_json_dict(value):
        raise StorageError("INVALID_DOCUMENT", f"记录缺少对象字段 {key}。")
    return value


def _list(mapping: Mapping[str, object], key: str) -> list[object]:
    value = mapping.get(key)
    if not is_object_list(value):
        raise StorageError("INVALID_DOCUMENT", f"记录缺少数组字段 {key}。")
    return value


def _payload(kind: RecordKind, value: Mapping[str, object]) -> tuple[JsonObject, str]:
    if kind == "asset":
        asset = validate(value.get("asset"), "PromptAsset")
        return asset, _str(asset, "id")
    freeze = validate(value.get("freeze"), "FrozenPromptDocument")
    document = _dict(freeze, "document")
    return freeze, _str(document, "id")


async def read(kind: RecordKind, object_id: str) -> JsonObject:
    return await stores[kind].read(object_id)


async def save(
    kind: RecordKind,
    object_id: str,
    value: Mapping[str, object],
    revision: str | None,
    create: bool,
) -> JsonObject:
    payload, payload_id = _payload(kind, value)
    if object_uuid(object_id) != object_uuid(payload_id):
        raise StorageError("INVALID_ASSET" if kind == "asset" else "INVALID_DOCUMENT", "路径 ID 与记录 ID 不一致。")
    fields: JsonObject = {"asset" if kind == "asset" else "freeze": payload}
    return await stores[kind].put(object_id, fields, expected_revision=revision, create=create)


def _cursor(data: tuple[str, str]) -> str:
    return base64.urlsafe_b64encode(json.dumps(data, separators=(",", ":")).encode("utf-8")).decode("ascii")


def _read_cursor(encoded: str) -> tuple[str, str]:
    try:
        value: object = json.loads(base64.b64decode(encoded, altchars=b"-_", validate=True))
        if not is_object_list(value) or len(value) != 2:
            raise ValueError("Invalid cursor shape")
        first = value[0]
        second = value[1]
        if not isinstance(first, str) or not isinstance(second, str):
            raise ValueError("Invalid cursor elements")
        return first, object_uuid(second)
    except (ValueError, TypeError, binascii.Error, StorageError) as error:
        raise StorageError("INVALID_CURSOR", "列表位置已失效，请从第一页重新加载。") from error


def _matches_asset(asset: Mapping[str, object], query: Mapping[str, str]) -> bool:
    groups = _list(_dict(asset, "content"), "groups")
    scope = query.get("scope")
    if scope:
        matched_scope = False
        for group in groups:
            if is_json_dict(group) and _dict(group, "scope").get("key") == scope:
                matched_scope = True
                break
        if not matched_scope:
            return False
    category = query.get("category")
    if category:
        facets: list[JsonObject] = []
        for group in groups:
            if not is_json_dict(group):
                continue
            facets.extend(facet for facet in _list(group, "categories") if is_json_dict(facet))
            for lane in _dict(group, "lanes").values():
                if not is_json_dict(lane):
                    continue
                for run in _list(lane, "runs"):
                    if not is_json_dict(run):
                        continue
                    items = run.get("items")
                    if is_object_list(items):
                        for item in items:
                            if is_json_dict(item):
                                facets.extend(facet for facet in _list(item, "categories") if is_json_dict(facet))
        if not any(facet.get("key") == category for facet in facets):
            return False
    return True


def _sort_key_id(item: JsonObject) -> str:
    value = item.get("id")
    return value if isinstance(value, str) else ""


def _sort_key_updated(item: JsonObject) -> str:
    value = item.get("updatedAt")
    return value if isinstance(value, str) else ""


async def list_records(kind: RecordKind, query: Mapping[str, str]) -> JsonObject:
    try:
        requested = int(query.get("limit", "50"))
        if requested < 1:
            raise ValueError("Invalid page size")
        limit = min(requested, 200)
    except (ValueError, TypeError) as error:
        raise StorageError("INVALID_QUERY", "每页数量必须是正整数。") from error
    cursor_param = query.get("cursor")
    position = _read_cursor(cursor_param) if cursor_param else None
    text = query.get("q", "").casefold()
    scan = await stores[kind].list()
    items: list[JsonObject] = []
    for record in scan["objects"]:
        if kind == "asset":
            payload = _dict(record, "asset")
            if not _matches_asset(payload, query):
                continue
            title = _str(payload, "title")
            description = _str(payload, "description")
            tags = [tag for tag in _list(payload, "tags") if isinstance(tag, str)]
            fields: JsonObject = {"title": title, "description": description, "tags": tags}
            searchable = [title, description, *tags]
        else:
            payload = _dict(_dict(record, "freeze"), "document")
            title = _str(payload, "title")
            fields = {"title": title}
            searchable = [title]
        object_id = _str(payload, "id")
        when = _str(record, "updatedAt")
        revision = _str(record, "revision")
        if position and (when > position[0] or (when == position[0] and object_id <= position[1])):
            continue
        if text and not any(text in term.casefold() for term in searchable):
            continue
        items.append({**fields, "id": object_id, "revision": revision, "updatedAt": when})
    items.sort(key=_sort_key_id)
    items.sort(key=_sort_key_updated, reverse=True)
    page = items[:limit]
    next_cursor = _cursor((_str(page[-1], "updatedAt"), _str(page[-1], "id"))) if len(items) > limit and page else None
    return {"items": page, "nextCursor": next_cursor, "unreadable": scan["unreadable"]}


async def restore(undo_token: str) -> RestoreResult:
    try:
        return await stores["asset"].restore(undo_token)
    except StorageError as error:
        if error.code != "NOT_FOUND":
            raise
    return await stores["work"].restore(undo_token)


def _uuid_list(raw: object) -> list[str]:
    if not is_object_list(raw):
        raise StorageError("INVALID_JSON", "请选择需要导出的资产和作品 ID。")
    return [object_uuid(object_id) for object_id in raw]


async def export_bundle(request: Mapping[str, object]) -> JsonObject:
    asset_ids = _uuid_list(request.get("assetIds"))
    work_ids = _uuid_list(request.get("workIds"))
    assets = [await read("asset", object_id) for object_id in asset_ids]
    works = [await read("work", object_id) for object_id in work_ids]
    return {
        "kind": "prompt-ide.bundle",
        "assets": [{"asset": item["asset"], "revision": item["revision"]} for item in assets],
        "works": [item["freeze"] for item in works],
    }


async def _write_import(
    kind: RecordKind,
    object_id: str,
    fields: JsonObject,
    policy: Literal["copy", "skip"],
) -> tuple[str, JsonObject] | None:
    store = stores[kind]
    try:
        return object_id, await store.put(object_id, fields, expected_revision=None, create=True)
    except StorageError as error:
        if error.code != "REVISION_MISMATCH":
            raise
    if policy == "skip":
        return None
    next_id = str(uuid4())
    if kind == "asset":
        _dict(fields, "asset")["id"] = next_id
    else:
        freeze = _dict(fields, "freeze")
        _dict(freeze, "document")["id"] = next_id
        freeze["freezeId"] = str(uuid4())
    return next_id, await store.put(next_id, fields, expected_revision=None, create=True)


async def import_bundle(request: Mapping[str, object]) -> JsonObject:
    policy_raw = request.get("collisions")
    if policy_raw == "copy":
        policy: Literal["copy", "skip"] = "copy"
    elif policy_raw == "skip":
        policy = "skip"
    else:
        raise StorageError("INVALID_JSON", "请选择复制或跳过同 ID 对象。")

    bundle = copy.deepcopy(validate(request.get("bundle"), "ImportBundle"))
    assets_raw = _list(bundle, "assets")
    works_raw = _list(bundle, "works")
    assets = [entry for entry in assets_raw if is_json_dict(entry)]
    works = [entry for entry in works_raw if is_json_dict(entry)]
    asset_ids = [object_uuid(_dict(entry, "asset").get("id")) for entry in assets]
    work_ids = [object_uuid(_dict(freeze, "document").get("id")) for freeze in works]
    if len(set(asset_ids)) != len(asset_ids) or len(set(work_ids)) != len(work_ids):
        raise StorageError("INVALID_DOCUMENT", "包内有重复的资产或作品 ID。")

    imported: list[JsonObject] = []
    skipped: list[JsonObject] = []
    mapped: dict[str, tuple[object, JsonObject, JsonObject]] = {}
    kind: RecordKind = "asset"
    source_id = ""
    try:
        for snapshot in assets:
            asset_obj = _dict(snapshot, "asset")
            source_id = _str(asset_obj, "id")
            original = copy.deepcopy(asset_obj)
            written = await _write_import(kind, source_id, {"asset": asset_obj}, policy)
            if written:
                mapped[source_id] = (snapshot.get("revision"), original, written[1])
                imported.append({"kind": kind, "sourceId": source_id, "id": written[0]})
            else:
                skipped.append({"kind": kind, "id": source_id})

        kind = "work"
        for freeze in works:
            document = _dict(freeze, "document")
            source_id = _str(document, "id")
            for block in _list(document, "blocks"):
                if not is_json_dict(block) or block.get("kind") != "asset":
                    continue
                fixed = _dict(block, "pinned")
                asset = _dict(fixed, "asset")
                asset_id = _str(asset, "id")
                replacement = mapped.get(asset_id)
                if replacement is None:
                    continue
                previous_revision, previous_asset, stored = replacement
                if fixed.get("revision") == previous_revision and asset == previous_asset:
                    fixed["revision"] = stored["revision"]
                asset["id"] = _str(_dict(stored, "asset"), "id")
            written = await _write_import(kind, source_id, {"freeze": freeze}, policy)
            if written:
                imported.append({"kind": kind, "sourceId": source_id, "id": written[0]})
            else:
                skipped.append({"kind": kind, "id": source_id})
    except StorageError as error:
        raise StorageError(
            error.code,
            error.message,
            {**error.details, "imported": imported, "skipped": skipped, "failed": {"kind": kind, "id": source_id}},
            error.retryable,
        ) from error
    return {"imported": imported, "skipped": skipped}
