"""Publish and inspect private GitHub Release model assets via `gh` CLI."""

from __future__ import annotations

import json
import os
import pathlib
import shutil
import subprocess
import tempfile

from comfy_kit.model_manager import sha256_file
from comfy_kit.types import (
    KitConfig,
    ModelSpec,
    PublishReleaseResult,
    ReleaseAssetItem,
    ReleaseStatusResult,
    as_int,
    as_str,
    as_table,
    as_table_list,
)


class ReleaseError(RuntimeError):
    """Raised when `gh` release inspection or asset upload fails."""


def _find_gh() -> str:
    gh_exe = shutil.which("gh")
    if not gh_exe:
        raise ReleaseError("`gh` CLI not found in PATH. Install GitHub CLI first.")
    return gh_exe


def list_release_assets(repo: str, tag: str) -> tuple[bool, list[dict[str, object]]]:
    """Return `(exists, assets)` for GitHub release `tag`."""
    gh_exe = _find_gh()
    res = subprocess.run(
        [gh_exe, "release", "view", tag, "-R", repo, "--json", "assets"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if res.returncode != 0:
        combined = (res.stdout or "") + (res.stderr or "")
        if "release not found" in combined.lower() or "not found" in combined.lower():
            return False, []
        raise ReleaseError(f"`gh release view {tag}` failed (exit {res.returncode}): {combined.strip()}")
    raw: object = json.loads(res.stdout or "{}")
    data = as_table(raw, f"gh release view {tag}")
    assets = as_table_list(data.get("assets", []), "release.assets")
    return True, assets


def ensure_release_exists(cfg: KitConfig) -> None:
    exists, _ = list_release_assets(cfg.repo.github, cfg.repo.release_tag)
    if exists:
        return
    gh_exe = _find_gh()
    release_models = cfg.release_models
    notes_lines = [
        "Private model archive (LoRAs + TAESD tiny previews) for `comfy-kit`.",
        "",
        "| Asset Name | Dest Path | Bytes | SHA256 (prefix) |",
        "|---|---|---:|---|",
    ]
    for m in release_models:
        asset_name = m.release_asset or m.save_as
        notes_lines.append(f"| `{asset_name}` | `{m.rel_posix}` | {m.bytes} | `{m.sha256[:16]}` |")

    notes_file: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", suffix=".md", prefix="comfy_kit_rel_", delete=False, encoding="utf-8"
        ) as tf:
            tf.write("\n".join(notes_lines) + "\n")
            notes_file = tf.name
        res = subprocess.run(
            [
                gh_exe,
                "release",
                "create",
                cfg.repo.release_tag,
                "-R",
                cfg.repo.github,
                "--title",
                f"ComfyUI Private Models ({cfg.repo.release_tag})",
                "--notes-file",
                notes_file,
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        if res.returncode != 0:
            raise ReleaseError(
                f"Failed creating release `{cfg.repo.release_tag}`: {(res.stderr or res.stdout).strip()}"
            )
    finally:
        if notes_file and os.path.exists(notes_file):
            os.unlink(notes_file)


def _locate_local_model(spec: ModelSpec, search_roots: list[pathlib.Path]) -> pathlib.Path:
    for root in search_roots:
        for rel in (spec.rel_path, pathlib.Path(spec.dest) / (spec.release_asset or spec.save_as)):
            candidate = root / rel
            if candidate.is_file():
                return candidate
        dest_no_prefix = spec.dest.removeprefix("models/")
        for fname in {spec.save_as, spec.release_asset or spec.save_as}:
            candidate = root / dest_no_prefix / fname
            if candidate.is_file():
                return candidate
    raise ReleaseError(f"Local file not found for release asset `{spec.id}` ({spec.rel_posix}).")


def publish_release(
    cfg: KitConfig,
    *,
    source_models_dir: pathlib.Path | None = None,
    dry_run: bool = False,
    clobber: bool = False,
) -> PublishReleaseResult:
    """Verify and upload all `github_release` models from `manifest.toml` to the GitHub Release."""
    gh_exe = _find_gh()
    roots: list[pathlib.Path] = []
    if source_models_dir is not None:
        roots.append(source_models_dir.resolve())
    roots.append(cfg.local.models_root)
    roots.append(cfg.colab.staging_root / "models")
    roots.append(cfg.colab.staging_root)

    release_specs = cfg.release_models
    staged_sources: list[tuple[ModelSpec, pathlib.Path]] = []
    for spec in release_specs:
        src = _locate_local_model(spec, roots)
        actual_size = src.stat().st_size
        if actual_size != spec.bytes:
            raise ReleaseError(f"Size mismatch for {src}: {actual_size} != {spec.bytes}")
        actual_sha = sha256_file(src)
        if actual_sha != spec.sha256:
            raise ReleaseError(f"SHA256 mismatch for {src}: {actual_sha} != {spec.sha256}")
        staged_sources.append((spec, src))

    if not dry_run:
        ensure_release_exists(cfg)
    exists, assets = list_release_assets(cfg.repo.github, cfg.repo.release_tag)
    existing_map: dict[str, int] = {
        as_str(a["name"], "asset.name"): as_int(a.get("size", 0), "asset.size") for a in assets if "name" in a
    }

    uploaded: list[str] = []
    skipped: list[str] = []

    with tempfile.TemporaryDirectory(prefix="comfy_kit_stage_") as tmp_dir:
        tmp_root = pathlib.Path(tmp_dir)
        for spec, src in staged_sources:
            asset_name = spec.release_asset or spec.save_as
            if not clobber and existing_map.get(asset_name) == spec.bytes:
                print(f"[SKIP] {asset_name} (already uploaded, {spec.bytes / (1024**2):.1f} MB)", flush=True)
                skipped.append(asset_name)
                continue

            if dry_run:
                print(f"[DRY ] Would upload {src.name} as {asset_name} ({spec.bytes / (1024**2):.1f} MB)", flush=True)
                uploaded.append(asset_name)
                continue

            upload_path = tmp_root / asset_name
            try:
                os.link(src, upload_path)
            except OSError:
                shutil.copy2(src, upload_path)

            print(f"[UP  ] Uploading {asset_name} ({spec.bytes / (1024**2):.1f} MB)...", flush=True)
            cmd = [gh_exe, "release", "upload", cfg.repo.release_tag, str(upload_path), "-R", cfg.repo.github]
            if clobber or asset_name in existing_map:
                cmd.append("--clobber")
            res = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", check=False)
            if upload_path.exists():
                upload_path.unlink()
            if res.returncode != 0:
                raise ReleaseError(f"Upload failed for {asset_name}: {(res.stderr or res.stdout).strip()}")
            uploaded.append(asset_name)

    return {
        "repo": cfg.repo.github,
        "release_tag": cfg.repo.release_tag,
        "release_exists": exists or (not dry_run),
        "uploaded": uploaded,
        "skipped": skipped,
        "total_assets": len(staged_sources),
    }


def release_status(cfg: KitConfig) -> ReleaseStatusResult:
    exists, assets = list_release_assets(cfg.repo.github, cfg.repo.release_tag)
    existing_map: dict[str, int] = {
        as_str(a["name"], "asset.name"): as_int(a.get("size", 0), "asset.size") for a in assets if "name" in a
    }
    items: list[ReleaseAssetItem] = []
    missing: list[str] = []
    for spec in cfg.release_models:
        asset_name = spec.release_asset or spec.save_as
        remote_size = existing_map.get(asset_name)
        ok = remote_size == spec.bytes
        if not ok:
            missing.append(asset_name)
        items.append(
            {
                "id": spec.id,
                "asset_name": asset_name,
                "save_as": spec.save_as,
                "expected_bytes": spec.bytes,
                "remote_bytes": remote_size,
                "ok": ok,
            }
        )
    return {
        "repo": cfg.repo.github,
        "release_tag": cfg.repo.release_tag,
        "release_exists": exists,
        "assets": items,
        "missing": missing,
    }
