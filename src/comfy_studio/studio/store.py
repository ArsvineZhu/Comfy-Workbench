"""SQLite persistence for Studio collections, base presets, and configs."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from types import TracebackType
from typing import Literal, Self, cast
from uuid import uuid4

from comfy_studio.db import StudioDatabase, utc_now_iso

from .types import JsonObject, StudioApiError, is_json_dict, is_object_list
from .validation import validate_bundle, validate_collection, validate_preset, validate_uuid

_SCHEMA = """
CREATE TABLE IF NOT EXISTS studio_collections (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    active_scene_id TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    revision TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS studio_presets (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    revision TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS studio_kv (
    key TEXT PRIMARY KEY NOT NULL,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""


def _clean_lora_value(raw: object) -> str | None:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    if not cleaned or cleaned.casefold() == "none":
        return None
    return cleaned


def _extract_collection_character_lora(payload: JsonObject) -> str | None:
    wf_params = payload.get("workflowParams")
    if is_json_dict(wf_params):
        direct = _clean_lora_value(wf_params.get("112:character_lora"))
        if direct is not None:
            return direct
        for key, val in wf_params.items():
            lower_key = key.lower()
            if "character_lora" in lower_key or "characterlora" in lower_key:
                found = _clean_lora_value(val)
                if found is not None:
                    return found
    binding = payload.get("modelBinding")
    if is_json_dict(binding):
        char_slot = binding.get("characterLora")
        if is_json_dict(char_slot):
            return _clean_lora_value(char_slot.get("name"))
    return None


class StudioStore:
    def __init__(self, db_or_path: StudioDatabase | Path) -> None:
        self._owns_db = isinstance(db_or_path, Path)
        self._db = StudioDatabase(db_or_path) if isinstance(db_or_path, Path) else db_or_path
        try:
            self._db.ensure_schema("studio", _SCHEMA)
        except Exception:
            if self._owns_db:
                self._db.close()
            raise

    def close(self) -> None:
        if self._owns_db:
            self._db.close()

    def __enter__(self) -> Self:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc_value: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        self.close()

    def list_collections(self, *, query: str = "", limit: int = 200) -> JsonObject:
        cap = max(1, min(200, limit))
        needle = query.strip().casefold()
        rows = cast(
            list[tuple[str, str, str, str]],
            self._db.query_all(
                "SELECT id, revision, updated_at, payload_json FROM studio_collections ORDER BY updated_at DESC, id"
            ),
        )
        items: list[JsonObject] = []
        for col_id, revision, updated_at, raw_json in rows:
            payload = cast(JsonObject, json.loads(raw_json))
            title = str(payload.get("title") or "")
            wf_raw = payload.get("workflowName")
            wf_name = wf_raw if isinstance(wf_raw, str) else None
            scenes_raw = payload.get("scenes")
            scene_count = len(scenes_raw) if is_object_list(scenes_raw) else 0
            if needle and needle not in title.casefold() and needle not in (wf_name or "").casefold():
                continue
            items.append(
                {
                    "id": col_id,
                    "title": title,
                    "sceneCount": scene_count,
                    "workflowName": wf_name,
                    "characterLora": _extract_collection_character_lora(payload),
                    "revision": revision,
                    "updatedAt": updated_at,
                }
            )
            if len(items) >= cap:
                break
        return {"items": items}

    def get_collection(self, collection_id: str) -> JsonObject:
        cid = validate_uuid(collection_id, "collectionId")
        row = cast(
            tuple[str, str, str] | None,
            self._db.query_one(
                "SELECT payload_json, revision, updated_at FROM studio_collections WHERE id = ?",
                (cid,),
            ),
        )
        if row is None:
            raise StudioApiError("NOT_FOUND", "找不到指定的合集。", status=404, details={"id": cid})
        payload_json, revision, updated_at = row
        return {"collection": json.loads(payload_json), "revision": revision, "updatedAt": updated_at}

    def put_collection(
        self,
        collection_id: str,
        raw_collection: object,
        *,
        expected_revision: str | None = None,
        create: bool = False,
    ) -> JsonObject:
        cid = validate_uuid(collection_id, "collectionId")
        col = validate_collection(raw_collection)
        if validate_uuid(col["id"], "collection.id") != cid:
            raise StudioApiError("INVALID_DOCUMENT", "路径 ID 与合集 ID 不一致。")
        ts = utc_now_iso()
        new_rev = str(uuid4())
        encoded = json.dumps(col, ensure_ascii=False)
        title = str(col["title"])
        active_scene = str(col.get("activeSceneId") or "")
        with self._db.transaction() as conn:
            existing = cast(
                tuple[str, str] | None,
                conn.execute("SELECT revision, created_at FROM studio_collections WHERE id = ?", (cid,)).fetchone(),
            )
            if create and existing is not None:
                raise StudioApiError("REVISION_MISMATCH", "合集已存在。", status=409)
            if not create and expected_revision is not None and (existing is None or existing[0] != expected_revision):
                raise StudioApiError("REVISION_MISMATCH", "合集版本已过期, 请刷新后重试。", status=409)
            created_at = existing[1] if existing is not None else ts
            conn.execute(
                "INSERT INTO studio_collections VALUES (?, ?, ?, 2, ?, ?, ?, ?) "
                "ON CONFLICT(id) DO UPDATE SET title=excluded.title, active_scene_id=excluded.active_scene_id, "
                "schema_version=excluded.schema_version, revision=excluded.revision, "
                "payload_json=excluded.payload_json, updated_at=excluded.updated_at",
                (cid, title, active_scene, new_rev, encoded, created_at, ts),
            )
        return {"collection": col, "revision": new_rev, "updatedAt": ts}

    def delete_collection(self, collection_id: str) -> None:
        cid = validate_uuid(collection_id, "collectionId")
        self._db.execute("DELETE FROM studio_collections WHERE id = ?", (cid,))

    def list_presets(self, *, query: str = "", limit: int = 200) -> JsonObject:
        cap = max(1, min(200, limit))
        needle = query.strip().casefold()
        rows = cast(
            list[tuple[str, str, str, str]],
            self._db.query_all(
                "SELECT id, revision, updated_at, payload_json FROM studio_presets ORDER BY updated_at DESC, id"
            ),
        )
        items: list[JsonObject] = []
        for preset_id, revision, updated_at, raw_json in rows:
            payload = cast(JsonObject, json.loads(raw_json))
            title = str(payload.get("title") or "")
            desc = str(payload.get("description") or "")
            if needle and needle not in title.casefold() and needle not in desc.casefold():
                continue
            items.append(
                {
                    "id": preset_id,
                    "title": title,
                    "description": desc,
                    "revision": revision,
                    "updatedAt": updated_at,
                }
            )
            if len(items) >= cap:
                break
        return {"items": items}

    def get_preset(self, preset_id: str) -> JsonObject:
        pid = validate_uuid(preset_id, "presetId")
        row = cast(
            tuple[str, str, str] | None,
            self._db.query_one(
                "SELECT payload_json, revision, updated_at FROM studio_presets WHERE id = ?",
                (pid,),
            ),
        )
        if row is None:
            raise StudioApiError("NOT_FOUND", "找不到指定的预设。", status=404, details={"id": pid})
        payload_json, revision, updated_at = row
        return {"preset": json.loads(payload_json), "revision": revision, "updatedAt": updated_at}

    def put_preset(
        self,
        preset_id: str,
        raw_preset: object,
        *,
        expected_revision: str | None = None,
        create: bool = False,
    ) -> JsonObject:
        pid = validate_uuid(preset_id, "presetId")
        preset = validate_preset(raw_preset)
        if validate_uuid(preset["id"], "preset.id") != pid:
            raise StudioApiError("INVALID_DOCUMENT", "路径 ID 与预设 ID 不一致。")
        ts = utc_now_iso()
        new_rev = str(uuid4())
        encoded = json.dumps(preset, ensure_ascii=False)
        title = str(preset["title"])
        kind = str(preset["kind"])
        with self._db.transaction() as conn:
            existing = cast(
                tuple[str, str] | None,
                conn.execute("SELECT revision, created_at FROM studio_presets WHERE id = ?", (pid,)).fetchone(),
            )
            if create and existing is not None:
                raise StudioApiError("REVISION_MISMATCH", "预设已存在。", status=409)
            if not create and expected_revision is not None and (existing is None or existing[0] != expected_revision):
                raise StudioApiError("REVISION_MISMATCH", "预设版本已过期, 请刷新后重试。", status=409)
            created_at = existing[1] if existing is not None else ts
            conn.execute(
                "INSERT INTO studio_presets VALUES (?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, "
                "revision=excluded.revision, payload_json=excluded.payload_json, updated_at=excluded.updated_at",
                (pid, title, kind, new_rev, encoded, created_at, ts),
            )
        return {"preset": preset, "revision": new_rev, "updatedAt": ts}

    def delete_preset(self, preset_id: str) -> None:
        pid = validate_uuid(preset_id, "presetId")
        self._db.execute("DELETE FROM studio_presets WHERE id = ?", (pid,))

    def export_bundle(self, preset_ids: list[str], collection_ids: list[str]) -> JsonObject:
        presets = [self.get_preset(pid) for pid in preset_ids]
        collections = [self.get_collection(cid)["collection"] for cid in collection_ids]
        return {
            "kind": "prompt-ide.bundle",
            "schemaVersion": 2,
            "presets": presets,
            "collections": collections,
        }

    def import_bundle(self, raw_bundle: object, *, collisions: Literal["copy", "skip"]) -> JsonObject:
        bundle = copy.deepcopy(validate_bundle(raw_bundle))
        raw_presets = [item for item in cast(list[object], bundle["presets"]) if is_json_dict(item)]
        raw_cols = [item for item in cast(list[object], bundle["collections"]) if is_json_dict(item)]
        preset_ids = [validate_uuid(cast(JsonObject, item["preset"])["id"], "preset.id") for item in raw_presets]
        col_ids = [validate_uuid(col["id"], "collection.id") for col in raw_cols]
        if len(set(preset_ids)) != len(preset_ids) or len(set(col_ids)) != len(col_ids):
            raise StudioApiError("INVALID_DOCUMENT", "数据包内存在重复的预设或合集 ID。")

        imported: list[JsonObject] = []
        skipped: list[JsonObject] = []
        preset_map: dict[str, str] = {}

        for stored in raw_presets:
            preset = cast(JsonObject, stored["preset"])
            src_id = validate_uuid(preset["id"], "preset.id")
            try:
                saved = self.put_preset(src_id, preset, create=True)
                preset_map[src_id] = str(cast(JsonObject, saved["preset"])["id"])
                imported.append({"kind": "preset", "sourceId": src_id, "id": preset_map[src_id]})
            except StudioApiError as exc:
                if exc.code != "REVISION_MISMATCH":
                    raise
                if collisions == "skip":
                    skipped.append({"kind": "preset", "id": src_id})
                else:
                    next_id = str(uuid4())
                    preset["id"] = next_id
                    _ = self.put_preset(next_id, preset, create=True)
                    preset_map[src_id] = next_id
                    imported.append({"kind": "preset", "sourceId": src_id, "id": next_id})

        for col in raw_cols:
            src_id = validate_uuid(col["id"], "collection.id")
            base_id = col.get("basePresetId")
            if isinstance(base_id, str) and base_id in preset_map:
                col["basePresetId"] = preset_map[base_id]
            try:
                _ = self.put_collection(src_id, col, create=True)
                imported.append({"kind": "collection", "sourceId": src_id, "id": src_id})
            except StudioApiError as exc:
                if exc.code != "REVISION_MISMATCH":
                    raise
                if collisions == "skip":
                    skipped.append({"kind": "collection", "id": src_id})
                else:
                    next_id = str(uuid4())
                    col["id"] = next_id
                    _ = self.put_collection(next_id, col, create=True)
                    imported.append({"kind": "collection", "sourceId": src_id, "id": next_id})

        return {"imported": imported, "skipped": skipped}

    def get_kv(self, key: str) -> object:
        row = cast(
            tuple[str] | None,
            self._db.query_one("SELECT value_json FROM studio_kv WHERE key = ?", (key,)),
        )
        if row is None:
            return None
        return json.loads(row[0])

    def put_kv(self, key: str, value: object) -> str:
        ts = utc_now_iso()
        encoded = json.dumps(value, ensure_ascii=False)
        self._db.execute(
            "INSERT INTO studio_kv VALUES (?, ?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at",
            (key, encoded, ts),
        )
        return ts

    def comfy_client_id(self) -> str:
        with self._db.transaction() as conn:
            key = "comfy_client_id"
            conn.execute(
                "INSERT INTO studio_kv VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING",
                (key, json.dumps(str(uuid4())), utc_now_iso()),
            )
            row = conn.execute("SELECT value_json FROM studio_kv WHERE key = ?", (key,)).fetchone()
            if row is None:
                raise RuntimeError("Unable to store ComfyUI client identity")
            return str(json.loads(cast(str, row[0])))

    def remote_catalog(self, kind: str = "", target: str = "") -> object:
        if target:
            return self.get_kv(f"remote_model_catalog:{kind}:{target}")
        row = self._db.query_one(
            "SELECT value_json FROM studio_kv WHERE key GLOB 'remote_model_catalog:*' "
            "ORDER BY updated_at DESC, key LIMIT 1"
        )
        return json.loads(cast(str, row[0])) if row is not None else None

    def save_remote_catalog(self, kind: str, target: str, catalog: JsonObject) -> None:
        self.put_kv(f"remote_model_catalog:{kind}:{target}", catalog)
