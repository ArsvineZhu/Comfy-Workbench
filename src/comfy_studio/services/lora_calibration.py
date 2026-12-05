"""LoRA Studio color calibration workspace persistence, override management, and profile publishing."""

from __future__ import annotations

import json
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

from comfy_studio.lora.color_calibration import calibrate_lora_project, publish_color_profile
from comfy_studio.lora.project import ProjectPaths, atomic_write_json
from comfy_studio.paths import resolve_color_profile_dirs, resolve_local_comfy_root

from . import lora_workspace as ws

if TYPE_CHECKING:
    from comfy_studio.api.routes_core import StudioContext

_OVERRIDES_FILENAME = "color_calibration_overrides.json"
_CALIBRATION_FILENAME = "color_calibration.json"


def resolve_publish_dirs(ctx: StudioContext) -> list[Path]:
    """Return runtime directories where `.json` CIELAB calibration profiles are published."""
    return resolve_color_profile_dirs(data_dir=ctx.data_dir, comfy_root=resolve_local_comfy_root())


def _read_json_dict(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        raw: object = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(raw, dict):
        return None
    return {str(k): v for k, v in cast(dict[object, object], raw).items()}


def load_project_calibration(root: Path) -> dict[str, Any] | None:
    """Load cached `03_reports/color_calibration.json` workspace if available."""
    paths = ProjectPaths(root)
    return _read_json_dict(paths.reports_dir / _CALIBRATION_FILENAME)


def _load_override_state(root: Path) -> dict[str, Any]:
    paths = ProjectPaths(root)
    data = _read_json_dict(paths.reports_dir / _OVERRIDES_FILENAME) or {}
    raw_by_strat = data.get("overridesByStrategy")
    by_strat: dict[str, dict[str, str]] = {}
    if isinstance(raw_by_strat, dict):
        for s_key, s_map in cast(dict[object, object], raw_by_strat).items():
            if isinstance(s_map, dict):
                by_strat[str(s_key)] = {str(k): str(v) for k, v in cast(dict[object, object], s_map).items() if v}
    cached_ws = load_project_calibration(root) or {}
    cached_prof = cast(dict[str, Any], cached_ws.get("profile")) if isinstance(cached_ws.get("profile"), dict) else {}
    active_strategy = str(data.get("activeStrategy") or cached_prof.get("strategy") or "semantic")
    if active_strategy not in {"semantic", "cluster"}:
        active_strategy = "semantic"
    raw_k = data.get("clusterCount", cached_prof.get("clusterCount", 3))
    cluster_count = int(raw_k) if isinstance(raw_k, int) and not isinstance(raw_k, bool) else 3
    return {
        "activeStrategy": active_strategy,
        "clusterCount": max(2, min(4, cluster_count)),
        "overridesByStrategy": by_strat,
    }


def _save_override_state(root: Path, state: dict[str, Any]) -> None:
    paths = ProjectPaths(root)
    atomic_write_json(
        paths.reports_dir / _OVERRIDES_FILENAME,
        {"version": 1, **state},
        indent=2,
    )


def run_project_calibration(
    ctx: StudioContext,
    name: str,
    root: Path,
    body: dict[str, Any],
) -> dict[str, Any]:
    """Run (or recalculate) multi-lighting CIELAB calibration for a LoRA project and publish its profile."""
    state = _load_override_state(root)
    strategy = str(body.get("strategy") or state["activeStrategy"] or "semantic").strip()
    if strategy not in {"semantic", "cluster"}:
        raise ValueError("strategy must be 'semantic' or 'cluster'")
    raw_k = body.get("clusterCount", state["clusterCount"])
    if isinstance(raw_k, bool) or not isinstance(raw_k, int):
        raise ValueError("clusterCount must be an integer between 2 and 4")
    cluster_count = max(2, min(4, int(raw_k)))
    force = bool(body.get("force", False))
    reset_overrides = bool(body.get("resetOverrides", False))

    by_strat = cast(dict[str, dict[str, str]], state["overridesByStrategy"])
    if reset_overrides:
        by_strat[strategy] = {}
    strategy_overrides = by_strat.get(strategy, {})
    state["activeStrategy"] = strategy
    state["clusterCount"] = cluster_count
    _save_override_state(root, state)

    workspace = calibrate_lora_project(
        root,
        strategy=strategy,
        cluster_count=cluster_count,
        overrides=strategy_overrides,
        caption_overrides=ws.load_caption_overrides(ctx, name),
        force_reextract=force,
    )
    profile = cast(dict[str, Any], workspace["profile"])
    published = publish_color_profile(profile, targets=resolve_publish_dirs(ctx))
    return {"calibration": workspace, "publishedPaths": [str(p) for p in published]}


def update_calibration_override(
    ctx: StudioContext,
    name: str,
    root: Path,
    body: dict[str, Any],
) -> dict[str, Any]:
    """Persist per-image lighting bucket overrides, recalculate profile from cache, and republish."""
    state = _load_override_state(root)
    strategy = str(body.get("strategy") or state["activeStrategy"] or "semantic").strip()
    if strategy not in {"semantic", "cluster"}:
        raise ValueError("strategy must be 'semantic' or 'cluster'")
    raw_k = body.get("clusterCount", state["clusterCount"])
    cluster_count = (
        max(2, min(4, int(raw_k))) if isinstance(raw_k, int) and not isinstance(raw_k, bool) else state["clusterCount"]
    )

    by_strat = cast(dict[str, dict[str, str]], state["overridesByStrategy"])
    current = dict(by_strat.get(strategy, {}))

    updates: dict[str, str | None] = {}
    if isinstance(body.get("relPath"), str) and str(body["relPath"]).strip():
        raw_reg = body.get("regime")
        updates[str(body["relPath"]).strip()] = str(raw_reg).strip() if raw_reg is not None else None
    elif isinstance(body.get("overrides"), dict):
        for rel_key, raw_reg in cast(dict[object, object], body["overrides"]).items():
            updates[str(rel_key).strip()] = str(raw_reg).strip() if raw_reg is not None else None
    else:
        raise ValueError("relPath or overrides map is required")

    for rel_key, reg_val in updates.items():
        if not reg_val or reg_val == "auto":
            current.pop(rel_key, None)
        else:
            current[rel_key] = reg_val

    by_strat[strategy] = current
    state["activeStrategy"] = strategy
    state["clusterCount"] = cluster_count
    _save_override_state(root, state)

    workspace = calibrate_lora_project(
        root,
        strategy=strategy,
        cluster_count=cluster_count,
        overrides=current,
        caption_overrides=ws.load_caption_overrides(ctx, name),
        force_reextract=False,
    )
    profile = cast(dict[str, Any], workspace["profile"])
    published = publish_color_profile(profile, targets=resolve_publish_dirs(ctx))
    return {"calibration": workspace, "publishedPaths": [str(p) for p in published]}
