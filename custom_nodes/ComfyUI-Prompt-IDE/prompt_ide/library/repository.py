"""Asset and work library operations over the shared JSON store."""

import base64
import binascii
import copy
import json
from uuid import uuid4

from ..storage import AtomicJsonStore, StorageError, object_uuid
from .validation import validate


stores = {
    "asset": AtomicJsonStore("assets", lambda record: validate(record, "StoredAsset")),
    "work": AtomicJsonStore("works", lambda record: validate(record, "StoredWork")),
}


def _payload(kind: str, value: dict) -> tuple[dict, str]:
    if kind == "asset":
        asset = validate(value.get("asset"), "PromptAsset")
        return asset, asset["id"]
    freeze = validate(value.get("freeze"), "FrozenPromptDocument")
    return freeze, freeze["document"]["id"]


async def read(kind: str, object_id: str) -> dict:
    return await stores[kind].read(object_id)


async def save(kind: str, object_id: str, value: dict, revision: str | None, create: bool) -> dict:
    payload, payload_id = _payload(kind, value)
    if object_uuid(object_id) != object_uuid(payload_id):
        raise StorageError("INVALID_ASSET" if kind == "asset" else "INVALID_DOCUMENT", "路径 ID 与记录 ID 不一致。")
    fields = {"asset" if kind == "asset" else "freeze": payload}
    return await stores[kind].put(object_id, fields, expected_revision=revision, create=create)


def _cursor(data: tuple[str, str]) -> str:
    return base64.urlsafe_b64encode(json.dumps(data, separators=(",", ":")).encode("utf-8")).decode("ascii")


def _read_cursor(encoded: str) -> tuple[str, str]:
    try:
        value = json.loads(base64.b64decode(encoded, altchars=b"-_", validate=True))
        if not isinstance(value, list) or len(value) != 2 or not all(isinstance(part, str) for part in value):
            raise ValueError("Invalid cursor shape")
        return value[0], object_uuid(value[1])
    except (ValueError, TypeError, binascii.Error, StorageError) as error:
        raise StorageError("INVALID_CURSOR", "列表位置已失效，请从第一页重新加载。") from error


def _matches_asset(asset: dict, query: dict) -> bool:
    groups = asset["content"]["groups"]
    scope = query.get("scope")
    if scope and not any(group["scope"]["key"] == scope for group in groups):
        return False
    category = query.get("category")
    if category:
        facets = [facet for group in groups for facet in group["categories"]]
        for group in groups:
            for lane in group["lanes"].values():
                for run in lane["runs"]:
                    for item in run.get("items", []):
                        facets.extend(item["categories"])
        if not any(facet["key"] == category for facet in facets):
            return False
    return True


async def list_records(kind: str, query: dict) -> dict:
    try:
        requested = int(query.get("limit", 50))
        if requested < 1:
            raise ValueError("Invalid page size")
        limit = min(requested, 200)
    except (ValueError, TypeError) as error:
        raise StorageError("INVALID_QUERY", "每页数量必须是正整数。") from error
    position = _read_cursor(query["cursor"]) if query.get("cursor") else None
    text = query.get("q", "").casefold()
    scan = await stores[kind].list()
    items = []
    for record in scan["objects"]:
        if kind == "asset":
            payload = record["asset"]
            if not _matches_asset(payload, query):
                continue
            fields = {key: payload[key] for key in ("title", "description", "tags")}
            searchable = [fields["title"], fields["description"], *fields["tags"]]
        else:
            payload = record["freeze"]["document"]
            fields = {"title": payload["title"]}
            searchable = [fields["title"]]
        object_id = payload["id"]
        when = record["updatedAt"]
        if position and (when > position[0] or (when == position[0] and object_id <= position[1])):
            continue
        if text and not any(text in term.casefold() for term in searchable):
            continue
        items.append({**fields, "id": object_id, "revision": record["revision"], "updatedAt": when})
    items.sort(key=lambda item: item["id"])
    items.sort(key=lambda item: item["updatedAt"], reverse=True)
    page = items[:limit]
    next_cursor = _cursor((page[-1]["updatedAt"], page[-1]["id"])) if len(items) > limit else None
    return {"items": page, "nextCursor": next_cursor, "unreadable": scan["unreadable"]}


async def restore(undo_token: str) -> dict:
    try:
        return await stores["asset"].restore(undo_token)
    except StorageError as error:
        if error.code != "NOT_FOUND":
            raise
    return await stores["work"].restore(undo_token)


async def export_bundle(request: dict) -> dict:
    ids_by_kind = {kind: request.get(f"{kind}Ids") for kind in stores}
    for ids in ids_by_kind.values():
        if not isinstance(ids, list):
            raise StorageError("INVALID_JSON", "请选择需要导出的资产和作品 ID。")
        for object_id in ids:
            object_uuid(object_id)
    assets = [await read("asset", object_id) for object_id in ids_by_kind["asset"]]
    works = [await read("work", object_id) for object_id in ids_by_kind["work"]]
    return {
        "kind": "prompt-ide.bundle",
        "assets": [{"asset": item["asset"], "revision": item["revision"]} for item in assets],
        "works": [item["freeze"] for item in works],
    }


async def _write_import(kind: str, object_id: str, fields: dict, policy: str) -> tuple[str, dict] | None:
    store = stores[kind]
    try:
        return object_id, await store.put(object_id, fields, expected_revision=None, create=True)
    except StorageError as error:
        if error.code != "REVISION_MISMATCH":
            raise
    if policy == "skip":
        return None
    object_id = str(uuid4())
    if kind == "asset":
        fields["asset"]["id"] = object_id
    else:
        fields["freeze"]["document"]["id"] = object_id
        fields["freeze"]["freezeId"] = str(uuid4())
    return object_id, await store.put(object_id, fields, expected_revision=None, create=True)


async def import_bundle(request: dict) -> dict:
    policy = request.get("collisions")
    if policy not in ("copy", "skip"):
        raise StorageError("INVALID_JSON", "请选择复制或跳过同 ID 对象。")
    bundle = copy.deepcopy(validate(request.get("bundle"), "ImportBundle"))
    assets = bundle["assets"]
    works = bundle["works"]
    asset_ids = [object_uuid(entry["asset"]["id"]) for entry in assets]
    work_ids = [object_uuid(freeze["document"]["id"]) for freeze in works]
    if len(set(asset_ids)) != len(asset_ids) or len(set(work_ids)) != len(work_ids):
        raise StorageError("INVALID_DOCUMENT", "包内有重复的资产或作品 ID。")
    imported = []
    skipped = []
    mapped = {}
    kind, source_id = "asset", ""
    try:
        for snapshot in assets:
            source_id = snapshot["asset"]["id"]
            original = copy.deepcopy(snapshot["asset"])
            written = await _write_import(kind, source_id, {"asset": snapshot["asset"]}, policy)
            if written:
                mapped[source_id] = (snapshot["revision"], original, written[1])
                imported.append({"kind": kind, "sourceId": source_id, "id": written[0]})
            else:
                skipped.append({"kind": kind, "id": source_id})

        kind = "work"
        for freeze in works:
            source_id = freeze["document"]["id"]
            for block in freeze["document"]["blocks"]:
                if block["kind"] != "asset":
                    continue
                fixed = block["pinned"]
                asset = fixed["asset"]
                replacement = mapped.get(asset["id"])
                if replacement is None:
                    continue
                previous_revision, previous_asset, stored = replacement
                if fixed["revision"] == previous_revision and asset == previous_asset:
                    fixed["revision"] = stored["revision"]
                asset["id"] = stored["asset"]["id"]
            written = await _write_import(kind, source_id, {"freeze": freeze}, policy)
            if written:
                imported.append({"kind": kind, "sourceId": source_id, "id": written[0]})
            else:
                skipped.append({"kind": kind, "id": source_id})
    except StorageError as error:
        raise StorageError(error.code, error.message, {
            **error.details, "imported": imported, "skipped": skipped, "failed": {"kind": kind, "id": source_id},
        }, error.retryable) from error
    return {"imported": imported, "skipped": skipped}
