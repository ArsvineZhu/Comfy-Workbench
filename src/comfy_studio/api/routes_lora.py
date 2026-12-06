"""LoRA project HTTP routes under /api/lora/*."""

from __future__ import annotations

from dataclasses import asdict
from typing import Any, cast

from comfy_studio.lora.train_builder import build_train_plan
from comfy_studio.services import lora_auto_train, lora_calibration, lora_item_ops, watermark_scans
from comfy_studio.services import lora_workspace as ws

from .routes_core import StudioContext, camel


def route(
    ctx: StudioContext,
    method: str,
    path: str,
    body: dict[str, Any],
    query: dict[str, list[str]] | None = None,
) -> dict[str, Any]:
    with ctx.project_lock:
        return _route(ctx, method, path, body, query or {})


def _route(
    ctx: StudioContext,
    method: str,
    path: str,
    body: dict[str, Any],
    query: dict[str, list[str]],
) -> dict[str, Any]:
    parts = path.strip("/").split("/")
    if path == "/api/lora/base-models" and method == "GET":
        return {"models": lora_auto_train.list_base_models_catalog()}
    if path == "/api/lora/projects":
        return {"projects": ws.list_projects(ctx)} if method == "GET" else {"project": ws.create_project(ctx, body)}
    if len(parts) < 4 or parts[:3] != ["api", "lora", "projects"]:
        raise NotImplementedError("Route not found")
    name = ws.slug(parts[3])
    root = ws.require_project_path(ctx, name)
    if len(parts) == 4 and method == "GET":
        return lora_auto_train.get_project_detail(ctx, name)
    if len(parts) == 6 and parts[4] == "calibration" and parts[5] == "override" and method == "POST":
        return lora_calibration.update_calibration_override(ctx, name, root, body)
    if len(parts) == 6 and parts[4] == "colab":
        if parts[5] == "readiness" and method == "GET":
            sess = query.get("session", [""])[0].strip() or None
            return lora_auto_train.get_lora_colab_readiness(name, root, session=sess)
        if method == "POST":
            if parts[5] == "auto-train":
                return lora_auto_train.start_auto_train_job(ctx, name, root, body)
            if parts[5] == "attach":
                return lora_auto_train.start_attach_train_job(ctx, name, body)
            return lora_auto_train.run_lora_colab_action(ctx, name, root, parts[5], body)
    if len(parts) != 5 or method != "POST":
        raise NotImplementedError("Route not found")
    action = parts[4]
    if action == "config":
        return {"project": lora_auto_train.update_project_config(ctx, name, root, body)}
    if action == "caption":
        raw_override = body.get("captionOverride")
        if raw_override is not None and not isinstance(raw_override, str):
            raise ValueError("captionOverride must be a string or null")
        return ws.update_item_caption(ctx, name, root, str(body["sha256"]), raw_override)
    if action == "batch-tags":
        raw_shas_val: object = body.get("sha256s") or []
        raw_add_val: object = body.get("addTags") or []
        raw_rem_val: object = body.get("removeTags") or []
        if not isinstance(raw_shas_val, list) or not isinstance(raw_add_val, list) or not isinstance(raw_rem_val, list):
            raise ValueError("sha256s, addTags, and removeTags must be lists")
        return lora_item_ops.batch_update_captions(
            ctx,
            name,
            root,
            [str(x) for x in cast(list[object], raw_shas_val)],
            [str(x) for x in cast(list[object], raw_add_val)],
            [str(x) for x in cast(list[object], raw_rem_val)],
        )
    if action == "masks":
        return lora_item_ops.update_item_masks(ctx, name, root, str(body["sha256"]), body.get("maskRects"))
    if action == "watermark-scan":
        return watermark_scans.start_project_scan(ctx, name, root)
    if action == "delete-items":
        raw_rels_obj: object = body.get("relPaths") or []
        raw_shas_obj: object = body.get("sha256s") or []
        if not isinstance(raw_rels_obj, list) or not isinstance(raw_shas_obj, list):
            raise ValueError("relPaths and sha256s must be lists")
        rel_list = [str(x) for x in cast(list[object], raw_rels_obj)]
        sha_list = [str(x) for x in cast(list[object], raw_shas_obj)]
        return lora_item_ops.delete_raw_items(ctx, name, root, rel_list, sha_list)
    if action == "items":
        lora_item_ops.add_item(ctx, name, body)
        return {"ok": True}
    if action == "sync-raw":
        return {"count": len(ws.sync_raw_dir(ctx, name, root))}
    if action == "import-batch":
        files = cast(list[dict[str, Any]], body.get("files", []))
        return {"importedCount": lora_item_ops.import_batch_files(ctx, name, root, files)}
    if action == "exclude":
        return lora_item_ops.toggle_exclude_rel_path(
            ctx, name, root, str(body["relPath"]), bool(body.get("excluded", True))
        )
    if action == "tag":
        return lora_item_ops.tag_project(ctx, name, root, body)
    if action == "audit":
        report_text, audit_data = ws.run_and_cache_audit(root, caption_overrides=ws.load_caption_overrides(ctx, name))
        return {"auditReport": report_text, "auditData": audit_data}
    if action == "calibration":
        return lora_calibration.run_project_calibration(ctx, name, root, body)
    if action == "prepare":
        return lora_item_ops.prepare(ctx, name)
    if action == "plan":
        plan = build_train_plan(
            root,
            preset=cast(str | None, body.get("preset")),
            target_steps=cast(int | None, body.get("targetSteps")),
        )
        result = camel(asdict(plan))
        result.pop("datasetConfigPath")
        return {"plan": result}
    raise NotImplementedError("Route not found")
