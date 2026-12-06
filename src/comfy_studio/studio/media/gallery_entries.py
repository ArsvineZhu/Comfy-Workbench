"""Gallery entry addresses, remote history projection, and image identities."""

from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path
from urllib.parse import quote

from comfy_studio.studio.comfy_bridge import ComfyEventBridge
from comfy_studio.studio.comfy_protocol import extract_image_outputs
from comfy_studio.studio.types import JsonObject, StudioApiError, is_json_dict, is_object_list

IMAGE_EXTENSIONS = frozenset({".png", ".webp", ".jpg", ".jpeg"})


def media_urls(scope: str, rel: str, *, version: int | str | None = None, instance: str = "") -> tuple[str, str]:
    v_qs = f"&v={quote(str(version), safe='')}" if version else ""
    origin = f"&instance={quote(instance, safe='')}" if instance else ""
    query = f"scope={scope}&path={quote(rel)}{v_qs}{origin}"
    return f"/api/studio/media/thumb?{query}&w=320", f"/api/studio/media/view?{query}"


def gallery_remote_origin(bridge: ComfyEventBridge, instance: str) -> str:
    active = bridge.active_url()
    if active != instance:
        raise StudioApiError("INSTANCE_CHANGED", "推理实例已切换。请刷新图库。", status=409)
    return active


def remote_nsfw_key(scope: str, rel: str, instance: str, version: str) -> str:
    return f"studio-remote:{instance}:{scope}:{rel}:{version}"


def iter_remote_output_images(hist: Mapping[str, object]) -> list[tuple[int, str, str, str, str]]:
    found: list[tuple[int, str, str, str, str]] = []
    seen: set[str] = set()
    for idx, (prompt_id, entry) in enumerate(reversed(list(hist.items()))):
        if not is_json_dict(entry):
            continue
        modified_ms = 1_700_000_000_000 - idx
        revision = prompt_id
        status = entry.get("status")
        messages = status.get("messages") if is_json_dict(status) else None
        if is_object_list(messages):
            for event in reversed(messages):
                if is_object_list(event) and len(event) == 2 and is_json_dict(event[1]):
                    timestamp = event[1].get("timestamp")
                    if isinstance(timestamp, int):
                        modified_ms = timestamp
                        revision = f"{prompt_id}:{timestamp}"
                        break
        for out in extract_image_outputs(entry):
            if str(out.get("type") or "output") != "output":
                continue
            fname = str(out["filename"])
            sub = str(out.get("subfolder") or "").strip("/")
            rel = f"{sub}/{fname}" if sub else fname
            if rel in seen or Path(rel).suffix.lower() not in IMAGE_EXTENSIONS:
                continue
            seen.add(rel)
            found.append((modified_ms, fname, sub, rel, revision))
    return found


def collect_remote_history_items(
    bridge: ComfyEventBridge,
    existing_rels: set[str],
    q: str,
    *,
    max_runs: int,
    lightweight: bool,
    base_url: str | None,
    refresh: bool,
) -> list[tuple[int, str, JsonObject]]:
    try:
        instance = base_url or bridge.active_url()
        hist = bridge.fetch_history(
            max_items=max_runs, timeout=3.0 if lightweight else 10.0, base_url=instance, refresh=refresh
        )
    except StudioApiError:
        if lightweight:
            raise
        return []
    found: list[tuple[int, str, JsonObject]] = []
    for modified_ms, fname, sub, rel, revision in iter_remote_output_images(hist):
        if rel in existing_rels or (q and q not in rel.lower()):
            continue
        thumb_url, image_url = media_urls("output", rel, version=revision, instance=instance)
        item: JsonObject = {
            "id": f"output:{instance}:{rel}:{revision}",
            "scope": "output",
            "filename": fname,
            "subfolder": sub,
            "relativePath": rel,
            "sizeBytes": 0,
            "modifiedAt": modified_ms,
            "thumbUrl": thumb_url,
            "imageUrl": image_url,
            "hasMetadata": True,
            "source": "remote",
            "remote": {
                "instance": instance,
                "version": revision,
                "nsfwKey": remote_nsfw_key("output", rel, instance, revision),
            },
        }
        found.append((modified_ms * 1_000_000, rel, item))
    return found
