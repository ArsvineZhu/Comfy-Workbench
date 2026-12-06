"""Unified Studio run history archive endpoints backed directly by studio.sqlite3."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, cast

from comfy_studio.studio.workflows.output_stages import output_stage

if TYPE_CHECKING:
    from .routes_core import StudioContext


def _hydrate_outputs(
    ctx: StudioContext,
    workflow_id: str,
    outputs: list[dict[str, Any]],
    nsfw_by_sha: dict[str, dict[str, object]],
) -> list[dict[str, Any]]:
    hydrated: list[dict[str, Any]] = []
    for item in outputs:
        entry = dict(item)
        stage = output_stage(workflow_id, str(entry.get("nodeExecutionId") or ""), str(entry.get("type") or ""))
        entry["stage"] = stage
        sha = entry.get("localSha256")
        if isinstance(sha, str) and sha:
            try:
                asset = ctx.asset(sha)
                if not ctx.resolve_stored_path(asset.source_path).is_file():
                    raise FileNotFoundError("Asset image not found")
                entry["localImageUrl"] = ctx.image_url(sha)
                entry["width"] = asset.width
                entry["height"] = asset.height
                entry["sizeBytes"] = asset.size_bytes
                if stage != "pose" and sha in nsfw_by_sha:
                    entry["nsfw"] = nsfw_by_sha[sha]
            except (FileNotFoundError, ValueError):
                entry["localImageUrl"] = None
        hydrated.append(entry)
    return hydrated


def _hydrate_run(
    ctx: StudioContext,
    run: dict[str, Any],
    nsfw_by_sha: dict[str, dict[str, object]],
) -> dict[str, Any]:
    copy = dict(run)
    copy["outputs"] = _hydrate_outputs(
        ctx, str(run.get("workflowId") or ""), cast(list[dict[str, Any]], run.get("outputs", [])), nsfw_by_sha
    )
    return copy


def route(ctx: StudioContext, method: str, path: str, _body: dict[str, Any]) -> dict[str, Any]:
    parts = [part for part in path.strip("/").split("/") if part]
    if parts == ["api", "history", "runs"] and method == "GET":
        runs = ctx.prompt_store.list_runs()
        all_shas = [
            str(out["localSha256"])
            for run in runs
            for out in cast(list[dict[str, Any]], run.get("outputs", []))
            if isinstance(out.get("localSha256"), str) and out["localSha256"]
        ]
        nsfw_by_sha = ctx.nsfw_service.peek_assets(all_shas)
        return {"runs": [_hydrate_run(ctx, item, nsfw_by_sha) for item in runs]}
    if len(parts) == 4 and parts[:3] == ["api", "history", "runs"]:
        if method == "GET":
            run = ctx.prompt_store.get_run(parts[3], include_raw=False)
            if run is None:
                raise FileNotFoundError("找不到这次生成的记录。")
            return _hydrate_run(ctx, run, {})
        if method == "DELETE":
            ctx.prompt_store.delete_run(parts[3])
            return {"ok": True}
    raise NotImplementedError("Route not found")
