"""Unified Studio HTTP routes under /api/studio/*."""

from __future__ import annotations

import mimetypes
import threading
from pathlib import PurePosixPath
from typing import TYPE_CHECKING, Any, Literal, cast

from comfy_studio.paths import safe_rel_path
from comfy_studio.services import studio_runner
from comfy_studio.studio.intelligence.custom_tags import append_whitelist_tag, load_custom_tags
from comfy_studio.studio.intelligence.danbooru_lexicon import load_lexicon
from comfy_studio.studio.intelligence.lint_rules import load_lint_rules, save_lint_rules
from comfy_studio.studio.intelligence.llm_settings import (
    load_llm_settings,
    save_llm_settings,
    serialize_llm_settings,
    test_llm_connection,
)
from comfy_studio.studio.intelligence.scene_to_tags import resolve_scene_to_tags
from comfy_studio.studio.intelligence.tag_taxonomy import parse_tag_category
from comfy_studio.studio.media.gallery import (
    delete_local_gallery_image,
    get_or_create_thumbnail,
    read_scoped_bytes,
    resolve_local_image,
    stage_asset_to_input,
    sync_remote_outputs,
)
from comfy_studio.studio.media.gallery_entries import gallery_remote_origin
from comfy_studio.studio.media.models import find_sidecar_preview, resolve_model_file
from comfy_studio.studio.types import JsonObject, StudioApiError, is_json_dict, is_object_list
from comfy_studio.studio.validation import is_valid_sha256
from comfy_studio.studio.workflows.catalog import build_workflow_schema, list_workflow_summaries

if TYPE_CHECKING:
    from .routes_core import StudioContext


def _query_str(query: dict[str, list[str]], key: str, default: str = "") -> str:
    vals = query.get(key)
    return vals[0] if vals else default


def _query_int(query: dict[str, list[str]], key: str, default: int) -> int:
    raw = _query_str(query, key, "")
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError as exc:
        raise StudioApiError("INVALID_QUERY", f"查询参数 {key} 必须是整数。") from exc


def _extract_id_list(raw: object) -> list[str]:
    if not is_object_list(raw) or not all(isinstance(item, str) for item in raw):
        raise StudioApiError("INVALID_REQUEST", "ID 列表必须是字符串数组。")
    return [str(item) for item in raw]


def _gallery_asset(ctx: StudioContext, body: JsonObject) -> str:
    scope = str(body.get("scope") or "output")
    rel, _ = safe_rel_path(str(body.get("path") or ""))
    instance = body.get("instance")
    if isinstance(instance, str) and instance:
        if scope not in {"input", "output"}:
            raise StudioApiError("INVALID_QUERY", "未知的图库目录。")
        path = PurePosixPath(rel)
        url = gallery_remote_origin(ctx.comfy_bridge, instance)
        return ctx.archive_comfy_output(
            url,
            {"filename": path.name, "subfolder": "" if str(path.parent) == "." else str(path.parent), "type": scope},
            threading.Event(),
        )
    source = resolve_local_image(ctx.local_runtime.existing_root, scope, rel)
    if source is None:
        raise FileNotFoundError("找不到图库素材。")
    return str(ctx.import_file(source)["sha256"])


def _stage_asset(ctx: StudioContext, sha: str, instance: str) -> JsonObject:
    if not is_valid_sha256(sha):
        raise StudioApiError("INVALID_REQUEST", "sha256 必须是 64 位小写十六进制字符串。")
    return stage_asset_to_input(
        sha,
        image_path_fn=ctx.image_path,
        bridge=ctx.comfy_bridge,
        comfy_root=ctx.local_runtime.existing_root,
        base_url=gallery_remote_origin(ctx.comfy_bridge, instance) if instance else None,
        thumb_url_fn=ctx.thumb_url,
        image_url_fn=ctx.image_url,
    )


def route(
    ctx: StudioContext,
    method: str,
    path: str,
    query: dict[str, list[str]],
    body: dict[str, Any],
) -> JsonObject | tuple[bytes, str]:
    parts = [p for p in path.strip("/").split("/") if p]
    if parts[:2] != ["api", "studio"]:
        raise NotImplementedError("Route not found")
    sub = parts[2:]

    if sub == ["batches"]:
        if method == "GET":
            return ctx.batches.list()
        if method == "POST":
            return ctx.batches.create(body)

    if sub == ["batches", "current"] and method == "GET":
        return ctx.batches.latest_single()

    if len(sub) >= 2 and sub[0] == "batches":
        if len(sub) == 2 and method == "GET":
            return ctx.batches.get(sub[1])
        if len(sub) == 3 and method == "POST":
            if sub[2] == "cancel":
                return ctx.batches.cancel(sub[1])
            if sub[2] == "resume":
                return ctx.batches.resume(sub[1])

    if sub == ["instance"]:
        if method == "GET":
            force = _query_str(query, "refresh") in {"1", "true"}
            if force:
                ctx.refresh_local_runtime()
            return ctx.comfy_bridge.resolve_instances(force=force)
        if method == "POST":
            raw_url = body.get("url")
            return ctx.comfy_bridge.select_instance(str(raw_url) if isinstance(raw_url, str) else None)

    if sub == ["collections"]:
        if method == "GET":
            return ctx.studio_store.list_collections(
                query=_query_str(query, "q"), limit=_query_int(query, "limit", 200)
            )
        if method == "POST":
            col = body.get("collection")
            if not is_json_dict(col):
                raise StudioApiError("INVALID_DOCUMENT", "请求体缺少 collection 对象。")
            return ctx.studio_store.put_collection(str(col.get("id") or ""), col, create=True)

    if sub == ["collections", "export"] and method == "POST":
        return ctx.studio_store.export_bundle(
            _extract_id_list(body.get("presetIds")),
            _extract_id_list(body.get("collectionIds")),
        )

    if sub == ["collections", "import"] and method == "POST":
        policy = body.get("collisions")
        if policy not in {"copy", "skip"}:
            raise StudioApiError("INVALID_REQUEST", "collisions 必须是 copy 或 skip。")
        return ctx.studio_store.import_bundle(body.get("bundle"), collisions=cast(Literal["copy", "skip"], policy))

    if len(sub) == 2 and sub[0] == "collections":
        cid = sub[1]
        if method == "GET":
            return ctx.studio_store.get_collection(cid)
        if method == "PUT":
            col = body.get("collection")
            if not is_json_dict(col):
                raise StudioApiError("INVALID_DOCUMENT", "请求体缺少 collection 对象。")
            rev = str(body["expectedRevision"]) if isinstance(body.get("expectedRevision"), str) else None
            return ctx.studio_store.put_collection(cid, col, expected_revision=rev, create=False)
        if method == "DELETE":
            ctx.studio_store.delete_collection(cid)
            return {"ok": True}

    if sub == ["presets"]:
        if method == "GET":
            return ctx.studio_store.list_presets(query=_query_str(query, "q"), limit=_query_int(query, "limit", 200))
        if method == "POST":
            preset = body.get("preset")
            if not is_json_dict(preset):
                raise StudioApiError("INVALID_DOCUMENT", "请求体缺少 preset 对象。")
            return ctx.studio_store.put_preset(str(preset.get("id") or ""), preset, create=True)

    if len(sub) == 2 and sub[0] == "presets":
        pid = sub[1]
        if method == "GET":
            return ctx.studio_store.get_preset(pid)
        if method == "PUT":
            preset = body.get("preset")
            if not is_json_dict(preset):
                raise StudioApiError("INVALID_DOCUMENT", "请求体缺少 preset 对象。")
            rev = str(body["expectedRevision"]) if isinstance(body.get("expectedRevision"), str) else None
            return ctx.studio_store.put_preset(pid, preset, expected_revision=rev, create=False)
        if method == "DELETE":
            ctx.studio_store.delete_preset(pid)
            return {"ok": True}

    comfy_root = (
        ctx.local_runtime.existing_root
        if sub and (sub[0] == "media" or (sub[0] == "workflows" and method == "GET"))
        else None
    )

    if sub == ["workflows"] and method == "GET":
        return {"workflows": list_workflow_summaries(comfy_root=comfy_root)}

    if len(sub) == 2 and sub[0] == "workflows" and method == "GET":
        wf_name = sub[1]
        return build_workflow_schema(
            wf_name,
            {},
            None,
            object_info=ctx.comfy_bridge.try_get_object_info(instance_url=_query_str(query, "instance"))[0],
            comfy_root=comfy_root,
            data_dir=ctx.data_dir,
        )

    if len(sub) == 3 and sub[0] == "workflows" and sub[2] == "run" and method == "POST":
        return ctx.batches.create_single(sub[1], body)

    if sub == ["media", "images"] and method == "GET":
        return studio_runner.list_studio_gallery(
            ctx,
            scope=_query_str(query, "scope", "output"),
            query=_query_str(query, "q"),
            offset=_query_int(query, "offset", 0),
            limit=_query_int(query, "limit", 60),
            comfy_root=comfy_root,
            source=_query_str(query, "source", "all"),
            refresh=_query_str(query, "refresh") in {"1", "true"},
            instance_url=_query_str(query, "instance"),
        )

    if sub == ["media", "sync"] and method == "POST":
        target = str(body.get("instance") or "")
        return sync_remote_outputs(
            bridge=ctx.comfy_bridge,
            comfy_root=comfy_root,
            archive=ctx.archive_comfy_output,
            image_path=ctx.image_path,
            instance_url=gallery_remote_origin(ctx.comfy_bridge, target) if target else ctx.comfy_bridge.active_url(),
        )

    if sub == ["media", "vision"] and method == "POST":
        return {"asset": ctx.add_vision_asset(_gallery_asset(ctx, body))}

    if sub == ["media", "view"] and method == "GET":
        instance = _query_str(query, "instance")
        return read_scoped_bytes(
            _query_str(query, "scope", "output"),
            _query_str(query, "path"),
            comfy_root=None if instance else comfy_root,
            bridge=ctx.comfy_bridge,
            base_url=gallery_remote_origin(ctx.comfy_bridge, instance) if instance else None,
        )

    if sub == ["media", "thumb"] and method == "GET":
        instance = _query_str(query, "instance")
        thumb = get_or_create_thumbnail(
            _query_str(query, "scope", "output"),
            _query_str(query, "path"),
            max_width=_query_int(query, "w", 320),
            cache_dir=ctx.data_dir / ".cache" / "thumbs",
            comfy_root=None if instance else comfy_root,
            bridge=ctx.comfy_bridge,
            base_url=gallery_remote_origin(ctx.comfy_bridge, instance) if instance else None,
            version=_query_str(query, "v"),
        )
        return thumb.read_bytes(), "image/webp"

    if sub == ["media", "metadata"] and method == "GET":
        instance = _query_str(query, "instance")
        return studio_runner.get_studio_media_metadata(
            ctx,
            scope=_query_str(query, "scope", "output"),
            rel_path=_query_str(query, "path"),
            sha256=_query_str(query, "sha256"),
            comfy_root=comfy_root,
            base_url=gallery_remote_origin(ctx.comfy_bridge, instance) if instance else None,
        )

    if sub == ["media", "file"] and method == "DELETE":
        _ = delete_local_gallery_image(
            _query_str(query, "scope", "output"), _query_str(query, "path"), comfy_root=comfy_root
        )
        return {"ok": True}

    if sub == ["media", "stage-output"] and method == "POST":
        sha = str(body.get("sha256") or _gallery_asset(ctx, body))
        return _stage_asset(ctx, sha, str(body.get("targetInstance") or ""))

    if sub == ["media", "upload"] and method == "POST":
        return _stage_asset(ctx, str(body["sha256"]), _query_str(query, "instance"))

    if sub == ["media", "models"] and method == "GET":
        return studio_runner.list_studio_models(
            ctx,
            kind=_query_str(query, "kind", "lora"),
            query=_query_str(query, "q"),
            refresh=_query_str(query, "refresh") in {"1", "true"},
            comfy_root=comfy_root,
            instance_url=_query_str(query, "instance"),
        )

    if sub == ["media", "model-preview"] and method == "GET":
        model_path = resolve_model_file(
            _query_str(query, "kind", "lora"),
            _query_str(query, "path"),
            comfy_root=comfy_root,
            lora_projects_dir=ctx.data_dir / "lora_projects",
        )
        preview = find_sidecar_preview(model_path)
        if preview is None:
            raise StudioApiError("NOT_FOUND", "模型未附带预览图。", status=404)
        mime = mimetypes.guess_type(preview.name)[0] or "image/png"
        return preview.read_bytes(), mime

    if sub == ["intelligence", "lint-rules"]:
        if method == "GET":
            return load_lint_rules(ctx.studio_store)
        if method == "PUT":
            return save_lint_rules(ctx.studio_store, body)

    if sub == ["intelligence", "custom-tags"] and method == "GET":
        return load_custom_tags(ctx.data_dir / "tags")

    if sub == ["intelligence", "whitelist"] and method == "POST":
        raw_cat = body.get("category")
        cat = parse_tag_category(raw_cat) if isinstance(raw_cat, str) else None
        raw_tr = body.get("translation")
        return append_whitelist_tag(
            ctx.data_dir / "tags",
            str(body.get("tag") or ""),
            translation=str(raw_tr) if isinstance(raw_tr, str) else None,
            category=cat,
        )

    if sub == ["intelligence", "llm-settings"]:
        if method == "GET":
            return serialize_llm_settings(load_llm_settings(ctx.studio_store))
        if method == "PUT":
            return serialize_llm_settings(save_llm_settings(ctx.studio_store, body))

    if sub == ["intelligence", "llm-settings", "test"] and method == "POST":
        return test_llm_connection(load_llm_settings(ctx.studio_store))

    if sub == ["intelligence", "scene-to-tags"] and method == "POST":
        desc = body.get("description")
        if not isinstance(desc, str) or not desc.strip():
            raise StudioApiError("INVALID_REQUEST", "请先输入场景描述。")
        return resolve_scene_to_tags(
            desc.strip(),
            include_sensitive=bool(body.get("includeSensitive", False)),
            use_llm=bool(body.get("useLlm", True)),
            llm_cfg=load_llm_settings(ctx.studio_store),
            lexicon=load_lexicon(),
        )

    raise NotImplementedError("Route not found")
