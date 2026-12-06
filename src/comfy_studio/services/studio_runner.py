"""Studio workflow execution, gallery hydration, metadata linking, and model catalog orchestration."""

from __future__ import annotations

from collections.abc import Mapping
from datetime import UTC, datetime
from functools import cache
from pathlib import Path
from stat import S_ISREG
from typing import TYPE_CHECKING, Any, cast
from uuid import uuid4

from comfy_kit.verifier import extract_combo_options
from comfy_studio.paths import safe_rel_path
from comfy_studio.studio.media.gallery import (
    list_gallery_images,
    read_image_metadata,
    read_scoped_bytes,
    stage_asset_to_input,
)
from comfy_studio.studio.media.metadata import extract_metadata_fields, read_image_info_file
from comfy_studio.studio.media.models import extract_remote_catalog_snapshot, list_models
from comfy_studio.studio.types import ControlValue, JsonObject, StudioApiError, is_json_dict
from comfy_studio.studio.validation import is_valid_sha256
from comfy_studio.studio.workflows.catalog import extract_controls, load_workflow_json
from comfy_studio.studio.workflows.compiler import compile_workflow
from comfy_studio.studio.workflows.run_trace import build_run_params_snapshot
from comfy_studio.vision.nsfw_guard import evaluate_prompt_text_nsfw

if TYPE_CHECKING:
    from comfy_studio.api.routes_core import StudioContext


def collect_archived_gallery_items(ctx: StudioContext) -> list[tuple[int, str, JsonObject]]:
    runs = ctx.prompt_store.gallery_runs()
    assets = ctx.asset_store.get_assets(
        str(out["localSha256"]) for _, _, outputs in runs for out in outputs if is_valid_sha256(out.get("localSha256"))
    )
    found: list[tuple[int, str, JsonObject]] = []
    seen_shas: set[str] = set()
    for idx, (updated_at, pos, outputs) in enumerate(runs):
        prompt_nsfw = evaluate_prompt_text_nsfw(pos) if pos else None
        try:
            ts_ns = int(datetime.fromisoformat(updated_at).timestamp() * 1_000_000_000)
        except ValueError:
            ts_ns = 1_700_000_000_000_000_000 - idx * 1000
        for out in outputs:
            sha = out.get("localSha256")
            if not isinstance(sha, str) or not sha or sha in seen_shas:
                continue
            asset = assets.get(sha)
            if asset is None:
                continue
            seen_shas.add(sha)
            img_path = ctx.resolve_stored_path(asset.source_path)
            try:
                st = img_path.stat()
            except OSError:
                continue
            if not S_ISREG(st.st_mode):
                continue
            fname = str(out.get("filename") or img_path.name)
            sub = str(out.get("subfolder") or "")
            rel = f"{sub}/{fname}".lstrip("/") if sub else fname
            entry: JsonObject = {
                "id": f"archived:{sha}",
                "scope": "output",
                "filename": fname,
                "subfolder": sub,
                "relativePath": rel,
                "sizeBytes": st.st_size,
                "modifiedAt": ts_ns // 1_000_000,
                "thumbUrl": ctx.thumb_url(sha),
                "imageUrl": ctx.image_url(sha),
                "hasMetadata": bool(pos),
                "localSha256": sha,
                "promptText": pos,
            }
            if prompt_nsfw is not None and prompt_nsfw.is_nsfw:
                entry["nsfw"] = prompt_nsfw.to_json()
            found.append((ts_ns, rel, entry))
    return found


def _find_primary_batch_key(controls: list[JsonObject]) -> str:
    for field in controls:
        if field.get("bindingKey") == "batch_size":
            key = field.get("key")
            if isinstance(key, str) and key:
                return key
    for field in controls:
        if field.get("group") == "sampling" and field.get("inputName") == "batch_size":
            key = field.get("key")
            if isinstance(key, str) and key:
                return key
    return "batch_size"


def _resolve_local_input(comfy_root: Path | None, rel_path: str) -> Path | None:
    if comfy_root is None:
        return None
    try:
        _, cand = safe_rel_path(rel_path, root=(comfy_root / "input").resolve())
    except ValueError:
        return None
    return cand if cand is not None and cand.is_file() else None


def _control_str_value(controls: list[JsonObject], input_name: str, default: str) -> str:
    for field in controls:
        if field.get("inputName") == input_name and isinstance(field.get("value"), str):
            return str(field["value"])
    return default


def _set_override(overrides: dict[str, object], key: str, value: object, alias: str | None = None) -> None:
    if alias and alias != key:
        overrides.pop(alias, None)
    overrides[key] = value


def _disable_missing_image_slot(
    overrides: dict[str, object],
    bkey: str | None,
    enabled_by: str | None,
    *,
    source: str,
    pose_source: str,
) -> None:
    if enabled_by and (
        bkey in {"reference", "eraseMask"}
        or (bkey == "pose" and pose_source == "estimated")
        or (bkey == "drawnPose" and pose_source == "drawn")
    ):
        _set_override(overrides, enabled_by, False, enabled_by.split(":", 1)[-1])
    elif bkey == "scene" and source == "scene":
        raise StudioApiError(
            "MISSING_INPUT_IMAGE",
            "当前为图生图模式, 请先上传「底图 / 场景图」或将生成模式切换为文生图。",
            status=400,
        )


def _prepare_run_overrides_and_assets(
    ctx: StudioContext,
    workflow: Mapping[str, object],
    overrides: dict[str, object],
    body: Mapping[str, Any],
    *,
    object_info: Mapping[str, object] | None,
    comfy_root: Path | None,
    active_inst: JsonObject,
) -> tuple[dict[str, object], dict[str, str], int]:
    raw_input_assets = body.get("inputAssets")
    input_assets_map: dict[str, str] = {}
    if raw_input_assets is not None:
        if not is_json_dict(raw_input_assets):
            raise StudioApiError("INVALID_REQUEST", "inputAssets 必须是键值对象。")
        for key, val in raw_input_assets.items():
            if not key or not is_valid_sha256(val):
                raise StudioApiError("INVALID_REQUEST", f"inputAssets.{key} 必须是 64 位小写十六进制 SHA-256。")
            input_assets_map[key] = str(val)

    typed_overrides: dict[str, ControlValue] = {
        k: v for k, v in overrides.items() if isinstance(v, str | int | float | bool)
    }
    controls = extract_controls(
        workflow, typed_overrides, object_info=object_info, comfy_root=comfy_root, data_dir=ctx.data_dir
    )

    batch_size = body.get("batchSize")
    eff_batch = batch_size if type(batch_size) is int and batch_size >= 1 else 1
    if type(batch_size) is int and batch_size >= 1:
        _set_override(overrides, _find_primary_batch_key(controls), batch_size, "batch_size")

    valid_images: set[str] = (
        {opt.replace("\\", "/") for opt in extract_combo_options(dict(object_info), "LoadImage", "image")}
        if object_info
        else set()
    )
    source = _control_str_value(controls, "source", "empty")
    pose_source = _control_str_value(controls, "pose_source", "estimated")
    active_url = str(active_inst["url"])
    is_local_inst = active_inst.get("kind") == "local"
    resolved_input_assets: dict[str, str] = {}

    @cache
    def stage(sha: str, suffix: str) -> str:
        staged = stage_asset_to_input(
            sha,
            filename=f"asset{suffix}",
            image_path_fn=ctx.image_path,
            bridge=ctx.comfy_bridge,
            base_url=active_url,
        )
        return str(staged["relativePath"])

    @cache
    def archive_target(relative_path: str) -> str | None:
        try:
            contents, _ = read_scoped_bytes(
                "input",
                relative_path,
                comfy_root=comfy_root if is_local_inst else None,
                bridge=ctx.comfy_bridge,
                base_url=active_url,
            )
            sha = ctx.import_bytes(contents).get("sha256")
            return sha if isinstance(sha, str) and sha else None
        except (StudioApiError, ValueError, OSError):
            return None

    for field in controls:
        if field.get("kind") != "image":
            continue
        key = field.get("key")
        raw_val = field.get("value")
        if not isinstance(key, str) or not key or not isinstance(raw_val, str):
            continue
        bkey = field.get("bindingKey")
        bkey_str = bkey if isinstance(bkey, str) and bkey else None
        eb_raw = field.get("enabledBy")
        enabled_by = eb_raw if isinstance(eb_raw, str) and eb_raw else None
        clean_rel = raw_val.strip().replace("\\", "/")
        if clean_rel.endswith(" [input]"):
            clean_rel = clean_rel[:-8].strip()
        if not clean_rel:
            _disable_missing_image_slot(overrides, bkey_str, enabled_by, source=source, pose_source=pose_source)
            continue

        sha = input_assets_map.get(key) or (input_assets_map.get(bkey_str) if bkey_str else None)
        present_on_target = (
            clean_rel in valid_images
            if valid_images
            else bool(is_local_inst and _resolve_local_input(comfy_root, clean_rel) is not None)
        )
        if sha or not present_on_target:
            effective_sha = sha
            target_filename = Path(clean_rel).name
            if not effective_sha:
                local_path = _resolve_local_input(comfy_root, clean_rel)
                if local_path is not None:
                    try:
                        asset = ctx.import_bytes(local_path.read_bytes())
                        raw_sha = asset.get("sha256")
                        if isinstance(raw_sha, str) and raw_sha:
                            effective_sha = raw_sha
                            target_filename = local_path.name
                    except (ValueError, OSError):
                        effective_sha = None
            if effective_sha:
                try:
                    staged_rel = stage(effective_sha, Path(target_filename).suffix.lower())
                except FileNotFoundError as exc:
                    raise StudioApiError(
                        "NOT_FOUND",
                        f"找不到输入图资产 ({key})。",
                        status=404,
                        details={"key": key, "sha256": effective_sha},
                    ) from exc
                _set_override(overrides, key, staged_rel, bkey_str)
                resolved_input_assets[key] = effective_sha
                valid_images.add(staged_rel.replace("\\", "/"))
                continue
            default_val = str(field.get("defaultValue") or "").strip()
            if valid_images and clean_rel == default_val:
                _disable_missing_image_slot(overrides, bkey_str, enabled_by, source=source, pose_source=pose_source)
            continue

        if archived_sha := archive_target(clean_rel):
            resolved_input_assets[key] = archived_sha

    return overrides, resolved_input_assets, eff_batch


def prepare_workflow_run(
    ctx: StudioContext,
    workflow_name: str,
    workflow: JsonObject,
    body: Mapping[str, object],
    active_inst: JsonObject,
    submission_id: str,
    *,
    random_seed_value: int | None = None,
) -> tuple[dict[str, Any], JsonObject, JsonObject]:
    comfy_root = ctx.local_runtime.existing_root
    active_url = str(active_inst["url"])
    object_info = ctx.comfy_bridge.get_object_info(base_url=active_url)
    positive = str(body.get("positive") or "")
    negative = str(body.get("negative") or "")
    raw_overrides = body.get("overrides")
    overrides: dict[str, object] = {}
    if is_json_dict(raw_overrides):
        overrides = dict(raw_overrides)
    elif raw_overrides is not None:
        raise StudioApiError("INVALID_REQUEST", "overrides 必须是对象。")
    overrides, resolved_input_assets, eff_batch = _prepare_run_overrides_and_assets(
        ctx,
        workflow,
        overrides,
        body,
        object_info=object_info,
        comfy_root=comfy_root,
        active_inst=active_inst,
    )
    random_seed = bool(body.get("randomSeed", False))
    compiled, seed_used = compile_workflow(
        workflow,
        positive=positive,
        negative=negative,
        overrides=overrides,
        random_seed=random_seed,
        random_seed_value=random_seed_value,
        normalize=True,
        object_info=object_info,
    )
    prompt_id = submission_id
    created_at = datetime.now(UTC).isoformat()
    col_id = str(body["collectionId"]) if isinstance(body.get("collectionId"), str) else None
    col_title = str(body["collectionTitle"]) if isinstance(body.get("collectionTitle"), str) else None
    scene_id = str(body["sceneId"]) if isinstance(body.get("sceneId"), str) else None
    scene_title = str(body["sceneTitle"]) if isinstance(body.get("sceneTitle"), str) else None
    extra_data: JsonObject = {
        "extra_pnginfo": {
            "workflow": {
                **workflow,
                "extra": {
                    **(cast(JsonObject, workflow["extra"]) if is_json_dict(workflow.get("extra")) else {}),
                    "prompt_ide": {
                        "collectionId": col_id,
                        "collectionTitle": col_title,
                        "sceneId": scene_id,
                        "sceneTitle": scene_title,
                        "workflowName": workflow_name,
                        "submissionId": submission_id,
                        **({"seedUsed": seed_used} if seed_used is not None else {}),
                    },
                },
            }
        }
    }
    run_title = str(body.get("title") or workflow_name[:-5] or "Studio Run")
    run_params = build_run_params_snapshot(
        workflow_name=workflow_name,
        workflow=workflow,
        overrides=overrides,
        compiled=compiled,
        seed_used=seed_used,
        random_seed=random_seed,
        batch_size=eff_batch,
        prompt_id=prompt_id,
        collection_id=col_id,
        collection_title=col_title,
        scene_id=scene_id,
        scene_title=scene_title,
        input_assets=resolved_input_assets,
        object_info=object_info,
        comfy_root=comfy_root,
        data_dir=ctx.data_dir,
    )
    record = {
        "submissionId": submission_id,
        "instanceKind": str(active_inst.get("kind") or "local"),
        "instanceName": str(active_inst.get("name") or active_url),
        "workflowId": workflow_name,
        "state": "running",
        "createdAt": created_at,
        "updatedAt": created_at,
        "title": run_title,
        "positive": positive,
        "negative": negative,
        "documents": [
            {"kind": kind, "id": doc_id, "title": title}
            for kind, doc_id, title in (("collection", col_id, col_title), ("scene", scene_id, scene_title))
            if doc_id is not None
        ],
        "outputs": [],
        "params": run_params,
        "raw": {"promptId": prompt_id, "instanceUrl": active_url, "actualPrompt": compiled},
    }
    out: JsonObject = {
        "submissionId": submission_id,
        "promptId": prompt_id,
        "actualPrompt": compiled,
        "params": run_params,
        "inputAssets": resolved_input_assets,
    }
    if seed_used is not None:
        out["seedUsed"] = seed_used
    return record, extra_data, out


def run_workflow(ctx: StudioContext, workflow_name: str, body: dict[str, Any]) -> JsonObject:
    workflow = load_workflow_json(workflow_name, comfy_root=ctx.local_runtime.existing_root)
    active_inst = ctx.comfy_bridge.active_instance()
    active_url = str(active_inst["url"])
    prompt_id = str(uuid4())
    record, extra_data, out = prepare_workflow_run(ctx, workflow_name, workflow, body, active_inst, prompt_id)
    ctx.record_studio_run(record)
    try:
        resp = ctx.comfy_bridge.submit_prompt(active_url, prompt_id, cast(JsonObject, out["actualPrompt"]), extra_data)
    except StudioApiError as exc:
        ctx.record_studio_run(
            {
                **record,
                "state": "failed",
                "updatedAt": datetime.now(UTC).isoformat(),
                "params": {**record["params"], "errorMessage": exc.message},
            }
        )
        raise
    number_raw = resp.get("number")
    out["number"] = number_raw if type(number_raw) is int else 0
    ctx.comfy_bridge.track_run(active_url, prompt_id, record)
    return out


def list_studio_gallery(
    ctx: StudioContext,
    *,
    scope: str,
    query: str,
    offset: int,
    limit: int,
    comfy_root: Path | None,
    source: str = "all",
    refresh: bool = False,
) -> JsonObject:
    if source not in {"all", "stored", "remote"}:
        raise StudioApiError("INVALID_QUERY", "未知的图库来源。")
    include_remote = scope == "output" and source != "stored"
    bridge = ctx.comfy_bridge if include_remote else None
    active_inst = cast(JsonObject, bridge.resolve_instances()["active"]) if bridge is not None else None
    archived = collect_archived_gallery_items(ctx) if scope == "output" and source != "remote" else None
    payload = list_gallery_images(
        scope,
        query=query,
        offset=offset,
        limit=limit,
        comfy_root=comfy_root if source != "remote" else None,
        bridge=bridge,
        archived_items=archived,
        active_instance=active_inst,
        lightweight=source != "all",
        refresh=refresh,
    )
    items = cast(list[JsonObject], payload["items"])
    asset_shas = [str(it["localSha256"]) for it in items if isinstance(it.get("localSha256"), str)]
    studio_keys = [
        str(remote["nsfwKey"])
        if is_json_dict(remote := item.get("remote"))
        else f"studio:{scope}:{item['relativePath']}"
        for item in items
    ]
    nsfw_assets = ctx.nsfw_service.peek_assets(asset_shas)
    nsfw_studio = ctx.nsfw_service.peek_cache_keys(studio_keys)
    for it, key in zip(items, studio_keys, strict=True):
        sha_val = it.get("localSha256")
        if isinstance(sha_val, str) and sha_val in nsfw_assets:
            it["nsfw"] = nsfw_assets[sha_val]
        elif key in nsfw_studio:
            it["nsfw"] = nsfw_studio[key]
    return payload


def get_studio_media_metadata(
    ctx: StudioContext,
    *,
    scope: str,
    rel_path: str,
    sha256: str,
    comfy_root: Path | None,
    base_url: str | None = None,
) -> JsonObject:
    if sha256:
        asset_path = ctx.image_path(sha256)
        clean_rel = rel_path or asset_path.name
        sub_dir = "" if Path(clean_rel).parent.as_posix() == "." else Path(clean_rel).parent.as_posix()
        st = asset_path.stat()
        size, info = read_image_info_file(asset_path)
        item_obj: JsonObject = {
            "id": f"archived:{sha256}",
            "scope": scope,
            "filename": Path(clean_rel).name,
            "subfolder": sub_dir,
            "relativePath": clean_rel,
            "sizeBytes": st.st_size,
            "modifiedAt": st.st_mtime_ns // 1_000_000,
            "thumbUrl": ctx.thumb_url(sha256),
            "imageUrl": ctx.image_url(sha256),
            "hasMetadata": bool(info),
            "localSha256": sha256,
        }
        if size is not None:
            item_obj["width"] = size[0]
            item_obj["height"] = size[1]
        meta_payload = extract_metadata_fields(item_obj, info)
    else:
        meta_payload = read_image_metadata(
            scope,
            rel_path,
            comfy_root=comfy_root,
            bridge=ctx.comfy_bridge,
            base_url=base_url,
        )
        item_obj = cast(JsonObject, meta_payload["item"])

    sub_id = str(meta_payload.get("submissionId") or "") or None
    fname = str(item_obj.get("filename") or "") or None
    sub_dir = str(item_obj.get("subfolder") or "")
    linked_run = ctx.prompt_store.find_run_by_output(
        submission_id=sub_id,
        sha256=sha256 or None,
        filename=fname,
        subfolder=sub_dir,
        instance_url=base_url,
    )
    if linked_run is not None:
        meta_payload["runRecord"] = linked_run
        if not meta_payload.get("positive") and linked_run.get("positive"):
            meta_payload["positive"] = linked_run["positive"]
        if not meta_payload.get("negative") and linked_run.get("negative"):
            meta_payload["negative"] = linked_run["negative"]
        if not meta_payload.get("workflowName") and linked_run.get("workflowId"):
            meta_payload["workflowName"] = linked_run["workflowId"]
    return meta_payload


def list_studio_models(
    ctx: StudioContext,
    *,
    kind: str,
    query: str,
    refresh: bool,
    comfy_root: Path | None,
) -> JsonObject:
    obj_info, active_inst = ctx.comfy_bridge.try_get_object_info(allow_probe=refresh)
    remote_cache: JsonObject | None = None
    if obj_info is not None:
        snapshot = extract_remote_catalog_snapshot(obj_info, active_inst)
        ctx.studio_store.put_kv("remote_model_catalog_v1", snapshot)
        remote_cache = snapshot
    else:
        raw_cache = ctx.studio_store.get_kv("remote_model_catalog_v1")
        if is_json_dict(raw_cache):
            remote_cache = raw_cache
    payload = list_models(
        kind,
        query=query,
        comfy_root=comfy_root,
        object_info=obj_info,
        cache_file=ctx.data_dir / ".cache" / "model_meta_v1.json",
        active_instance=active_inst,
        remote_cache=remote_cache,
        lora_projects_dir=ctx.data_dir / "lora_projects",
    )
    m_items = cast(list[JsonObject], payload["items"])
    preview_keys = [f"model:{kind}:{it['relativePath']}" for it in m_items if isinstance(it.get("previewUrl"), str)]
    nsfw_models = ctx.nsfw_service.peek_cache_keys(preview_keys)
    for it in m_items:
        key = f"model:{kind}:{it['relativePath']}"
        if key in nsfw_models:
            it["nsfw"] = nsfw_models[key]
    return payload
