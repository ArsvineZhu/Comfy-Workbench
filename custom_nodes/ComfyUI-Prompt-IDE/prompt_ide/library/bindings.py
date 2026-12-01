"""Externalized workflow-node prompt binding persistence under user/prompt-ide/bindings/."""

from __future__ import annotations

import json
from collections.abc import Mapping
from uuid import UUID, uuid5

from .._types import JsonObject
from ..storage import AtomicJsonStore, StorageError, object_uuid
from ..validation import validate

BINDING_NAMESPACE = UUID("8b2d4d2c-7e4a-5b3f-9c1d-4e5f6a7b8c9d")

_store = AtomicJsonStore("bindings")


def _non_empty_str(value: object, message: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise StorageError("INVALID_ID", message, {"value": value})
    return value


def binding_uuid(workflow_id: str, node_locator_id: str) -> str:
    wf_id = _non_empty_str(workflow_id, "工作流 ID 不能为空。")
    locator_id = _non_empty_str(node_locator_id, "节点定位 ID 不能为空。")
    canonical = json.dumps([wf_id, locator_id], ensure_ascii=False, separators=(",", ":"))
    return str(uuid5(BINDING_NAMESPACE, canonical))


async def read_binding(workflow_id: str, node_locator_id: str) -> JsonObject:
    record = await _store.read(binding_uuid(workflow_id, node_locator_id))
    _ = validate(record.get("freeze"), "FrozenPromptDocument")
    return record


async def save_binding(payload: Mapping[str, object]) -> JsonObject:
    workflow_id = _non_empty_str(payload.get("workflowId"), "绑定缺少有效的 workflowId。")
    node_locator_id = _non_empty_str(payload.get("nodeLocatorId"), "绑定缺少有效的 nodeLocatorId。")
    freeze = validate(payload.get("freeze"), "FrozenPromptDocument")

    raw_saved_work = payload.get("savedWorkId")
    saved_work_id = object_uuid(raw_saved_work) if raw_saved_work is not None else None

    raw_saved_rev = payload.get("savedRevision")
    if raw_saved_rev is None:
        saved_revision = None
    elif isinstance(raw_saved_rev, str) and raw_saved_rev:
        saved_revision = raw_saved_rev
    else:
        raise StorageError("INVALID_DOCUMENT", "savedRevision 必须为非空字符串或 null。")

    fields: JsonObject = {
        "workflowId": workflow_id,
        "nodeLocatorId": node_locator_id,
        "freeze": freeze,
        "savedWorkId": saved_work_id,
        "savedRevision": saved_revision,
    }
    return await _store.upsert(binding_uuid(workflow_id, node_locator_id), fields)


async def delete_binding(workflow_id: str, node_locator_id: str) -> JsonObject:
    deleted = await _store.delete(binding_uuid(workflow_id, node_locator_id))
    return {"deleted": deleted}
