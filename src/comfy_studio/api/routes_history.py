"""Unified Studio run history archive endpoints backed directly by studio.sqlite3."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, cast

from comfy_studio.studio.types import StudioApiError
from comfy_studio.studio.validation import is_valid_sha256
from comfy_studio.studio.workflows.output_stages import output_stage

if TYPE_CHECKING:
    from comfy_studio.assets.models import AssetRecord

    from .routes_core import StudioContext


def _hydrate_outputs(
    ctx: StudioContext,
    workflow_id: str,
    outputs: list[dict[str, Any]],
    assets: dict[str, AssetRecord],
    nsfw_by_sha: dict[str, dict[str, object]],
) -> list[dict[str, Any]]:
    hydrated: list[dict[str, Any]] = []
    for item in outputs:
        entry = dict(item)
        stage = output_stage(workflow_id, str(entry.get("nodeExecutionId") or ""), str(entry.get("type") or ""))
        entry["stage"] = stage
        sha = entry.get("localSha256")
        if isinstance(sha, str) and sha:
            asset = assets.get(sha)
            if asset is not None:
                entry["localImageUrl"] = ctx.image_url(sha)
                entry["width"] = asset.width
                entry["height"] = asset.height
                entry["sizeBytes"] = asset.size_bytes
                if stage != "pose" and sha in nsfw_by_sha:
                    entry["nsfw"] = nsfw_by_sha[sha]
            else:
                entry["localImageUrl"] = None
        hydrated.append(entry)
    return hydrated


def _hydrate_runs(ctx: StudioContext, runs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    groups = [cast(list[dict[str, Any]], run["outputs"]) for run in runs]
    shas = {str(out["localSha256"]) for outputs in groups for out in outputs if is_valid_sha256(out.get("localSha256"))}
    visible_assets = {
        sha: asset
        for sha, asset in ctx.asset_store.get_assets(shas).items()
        if ctx.resolve_stored_path(asset.source_path).is_file()
    }
    nsfw_by_sha = ctx.nsfw_service.peek_assets(list(visible_assets))
    return [
        {**run, "outputs": _hydrate_outputs(ctx, str(run["workflowId"]), outputs, visible_assets, nsfw_by_sha)}
        for run, outputs in zip(runs, groups, strict=True)
    ]


def route(ctx: StudioContext, method: str, path: str, _body: dict[str, Any]) -> dict[str, Any]:
    parts = [part for part in path.strip("/").split("/") if part]
    if parts == ["api", "history", "runs"] and method == "GET":
        return {"runs": _hydrate_runs(ctx, ctx.prompt_store.list_runs())}
    if len(parts) == 4 and parts[:3] == ["api", "history", "runs"]:
        if method == "GET":
            run = ctx.prompt_store.get_run(parts[3], include_raw=False)
            if run is None:
                raise FileNotFoundError("找不到这次生成的记录。")
            return _hydrate_runs(ctx, [run])[0]
        if method == "DELETE":
            if ctx.batches.retains_run(parts[3]):
                raise StudioApiError("BATCH_IN_PROGRESS", "这条记录仍用于合集批次。请先完成生成与回传。", status=409)
            ctx.prompt_store.delete_run(parts[3])
            return {"ok": True}
    raise NotImplementedError("Route not found")
