"""Prompt Library and cross-instance PromptIDE Run History archive hub."""

from __future__ import annotations

import urllib.error
import urllib.parse
from typing import Any, cast

from comfy_kit.types import as_opt_list, as_opt_table

from . import runtime_bridge
from .prompt_store import PromptStore, now
from .routes_core import StudioContext


def _unwrap_ide_data(payload: dict[str, object]) -> object:
    if payload.get("ok") is True and "data" in payload:
        return payload["data"]
    return payload


def _hydrate_outputs(ctx: StudioContext, outputs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    hydrated: list[dict[str, Any]] = []
    for item in outputs:
        entry = dict(item)
        sha = entry.get("localSha256")
        if isinstance(sha, str) and sha:
            try:
                ctx.image_path(sha)
                entry["localImageUrl"] = ctx.image_url(sha)
            except (FileNotFoundError, ValueError):
                entry["localImageUrl"] = None
        hydrated.append(entry)
    return hydrated


def _hydrate_run(ctx: StudioContext, run: dict[str, Any]) -> dict[str, Any]:
    copy = dict(run)
    copy["outputs"] = _hydrate_outputs(ctx, cast(list[dict[str, Any]], run.get("outputs", [])))
    return copy


def _extract_prompt_fields(detail: dict[str, object]) -> tuple[str, str, str]:
    docs = as_opt_list(detail.get("documents")) or []
    first_doc = as_opt_table(docs[0]) if docs else None
    freeze = as_opt_table(first_doc.get("freeze")) if first_doc else None
    doc_meta = as_opt_table(freeze.get("document")) if freeze else None
    title = str((doc_meta or {}).get("title") or detail.get("workflowId") or "未命名运行")
    positive = str((freeze or {}).get("positive") or "")
    negative = str((freeze or {}).get("negative") or "")
    node_id = str((first_doc or {}).get("nodeExecutionId") or "")
    actual = as_opt_table(detail.get("actualPrompt"))
    node_actual = as_opt_table(actual.get(node_id)) if (actual and node_id) else None
    inputs = as_opt_table(node_actual.get("inputs")) if node_actual else None
    if inputs:
        if isinstance(inputs.get("positive"), str):
            positive = str(inputs["positive"])
        if isinstance(inputs.get("negative"), str):
            negative = str(inputs["negative"])
    return title, positive, negative


def _sync_from_instance(ctx: StudioContext, body: dict[str, Any]) -> dict[str, Any]:
    instance_url = str(body.get("instanceUrl") or "").strip().rstrip("/")
    instance_kind = str(body.get("instanceKind") or "cloud")
    instance_name = str(body.get("instanceName") or "")

    if not instance_url:
        found = next((item for item in runtime_bridge.instances() if item.get("online")), None)
        if found is None:
            raise RuntimeError("没有在线的 ComfyUI 实例, 请先在云端算力或本机启动 ComfyUI。")
        instance_url = str(found["url"]).rstrip("/")
        instance_kind = str(found.get("kind") or "local")
        instance_name = str(found.get("name") or "")

    synced_works = 0
    synced_runs = 0
    cached_images = 0

    try:
        works_resp = runtime_bridge.request_json(f"{instance_url}/prompt-ide/works?limit=100", timeout=8)
        works_data = as_opt_table(_unwrap_ide_data(works_resp)) or {}
        work_items = as_opt_list(works_data.get("items")) or []
        with ctx.lock, PromptStore(ctx.db_path) as store:
            for item in work_items:
                entry = as_opt_table(item)
                work_id = str(entry.get("id") or "") if entry else ""
                if not work_id:
                    continue
                detail_resp = runtime_bridge.request_json(
                    f"{instance_url}/prompt-ide/works/{urllib.parse.quote(work_id, safe='')}", timeout=8
                )
                record = as_opt_table(_unwrap_ide_data(detail_resp)) or {}
                freeze = as_opt_table(record.get("freeze")) or {}
                doc = as_opt_table(freeze.get("document")) or {}
                store.save(
                    {
                        "id": str(doc.get("id") or work_id),
                        "title": str(doc.get("title") or "未命名作品"),
                        "positive": str(freeze.get("positive") or ""),
                        "negative": str(freeze.get("negative") or ""),
                        "notes": str(doc.get("notes") or ""),
                        "linkedAssets": [],
                        "createdAt": str(record.get("updatedAt") or now()),
                        "updatedAt": str(record.get("updatedAt") or now()),
                    }
                )
                synced_works += 1
    except (OSError, ValueError, urllib.error.URLError):
        pass

    runs_resp = runtime_bridge.request_json(f"{instance_url}/prompt-ide/runs?limit=50", timeout=10)
    runs_data = as_opt_table(_unwrap_ide_data(runs_resp)) or {}
    run_items = as_opt_list(runs_data.get("items")) or []

    for item in run_items:
        summary = as_opt_table(item)
        sid = str(summary.get("submissionId") or "") if summary else ""
        if not sid:
            continue
        detail_resp = runtime_bridge.request_json(
            f"{instance_url}/prompt-ide/runs/{urllib.parse.quote(sid, safe='')}", timeout=10
        )
        detail = as_opt_table(_unwrap_ide_data(detail_resp)) or {}
        with ctx.lock, PromptStore(ctx.db_path) as store:
            existing = store.get_run(sid)
        existing_shas: dict[tuple[str, str, str], str] = {}
        if existing:
            for out in cast(list[dict[str, Any]], existing.get("outputs", [])):
                sha = out.get("localSha256")
                if isinstance(sha, str) and sha:
                    key = (str(out.get("type", "")), str(out.get("subfolder", "")), str(out.get("filename", "")))
                    existing_shas[key] = sha

        raw_outputs = as_opt_list(detail.get("outputs")) or []
        saved_outputs: list[dict[str, Any]] = []
        for raw_out in raw_outputs:
            out_map = as_opt_table(raw_out)
            if not out_map:
                continue
            fname = str(out_map.get("filename") or "")
            sub = str(out_map.get("subfolder") or "")
            ftype = str(out_map.get("type") or "output")
            key = (ftype, sub, fname)
            local_sha = existing_shas.get(key)
            if not local_sha and fname:
                try:
                    qs = urllib.parse.urlencode({"filename": fname, "subfolder": sub, "type": ftype})
                    img_bytes = runtime_bridge.request_bytes(f"{instance_url}/view?{qs}", timeout=15)
                    imported = ctx.import_bytes(img_bytes)
                    local_sha = str(imported["sha256"])
                    cached_images += 1
                except (OSError, ValueError, urllib.error.URLError):
                    local_sha = None
            saved_outputs.append(
                {
                    "filename": fname,
                    "subfolder": sub,
                    "type": ftype,
                    "nodeExecutionId": str(out_map.get("nodeExecutionId") or ""),
                    "cached": bool(out_map.get("cached", False)),
                    "localSha256": local_sha,
                }
            )

        title, positive, negative = _extract_prompt_fields(detail)
        with ctx.lock, PromptStore(ctx.db_path) as store:
            store.upsert_run(
                {
                    "submissionId": sid,
                    "instanceKind": instance_kind,
                    "instanceName": instance_name or instance_url,
                    "workflowId": str(detail.get("workflowId") or ""),
                    "state": str(detail.get("state") or ""),
                    "createdAt": str(detail.get("createdAt") or now()),
                    "updatedAt": str(detail.get("updatedAt") or now()),
                    "title": title,
                    "positive": positive,
                    "negative": negative,
                    "documents": detail.get("documents", []),
                    "outputs": saved_outputs,
                    "raw": detail,
                }
            )
        synced_runs += 1

    return {
        "instanceUrl": instance_url,
        "syncedWorks": synced_works,
        "syncedRuns": synced_runs,
        "cachedImages": cached_images,
    }


def route(ctx: StudioContext, method: str, path: str, body: dict[str, Any]) -> dict[str, Any]:
    parts = path.strip("/").split("/")
    if path == "/api/prompt-hub/sync" and method == "POST":
        return _sync_from_instance(ctx, body)
    if path == "/api/prompt-hub/push" and method == "POST":
        return runtime_bridge.push_prompt(
            str(body["instanceUrl"]),
            str(body.get("positive", "")),
            str(body.get("negative", "")),
            cast(str | None, body.get("title")),
            mode=str(body.get("mode", "new")),
        )
    if path == "/api/prompt-hub/works":
        with ctx.lock, PromptStore(ctx.db_path) as store:
            if method == "GET":
                return {"works": store.list()}
            if method == "POST":
                return {"work": store.save(body)}
    if len(parts) == 4 and parts[:3] == ["api", "prompt-hub", "works"] and method == "DELETE":
        with ctx.lock, PromptStore(ctx.db_path) as store:
            store.delete(parts[3])
        return {"ok": True}
    if path == "/api/prompt-hub/runs" and method == "GET":
        with ctx.lock, PromptStore(ctx.db_path) as store:
            runs = store.list_runs()
        return {"runs": [_hydrate_run(ctx, item) for item in runs]}
    if len(parts) == 4 and parts[:3] == ["api", "prompt-hub", "runs"]:
        sid = parts[3]
        if method == "GET":
            with ctx.lock, PromptStore(ctx.db_path) as store:
                run = store.get_run(sid)
            if run is None:
                raise FileNotFoundError("Archived run not found")
            return {"run": _hydrate_run(ctx, run)}
        if method == "DELETE":
            with ctx.lock, PromptStore(ctx.db_path) as store:
                store.delete_run(sid)
            return {"ok": True}
    raise NotImplementedError("Route not found")
