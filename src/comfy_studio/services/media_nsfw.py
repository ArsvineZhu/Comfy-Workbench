"""Cached multi-tier NSFW classification service and lazy background PixAI refinement."""

from __future__ import annotations

import contextlib
import io
import os
import queue
import threading
from pathlib import Path
from stat import S_ISREG
from typing import TYPE_CHECKING, Any, Literal, cast

from PIL import Image

from comfy_studio.assets.models import AssetTagEntry, NsfwCacheRecord
from comfy_studio.db import utc_now_iso
from comfy_studio.lora.project import load_raw_tags_cache
from comfy_studio.paths import safe_rel_path
from comfy_studio.studio.media.gallery import read_scoped_bytes
from comfy_studio.studio.media.gallery_entries import gallery_remote_origin, remote_nsfw_key
from comfy_studio.studio.media.metadata import extract_metadata_fields, read_image_info_file
from comfy_studio.studio.media.models import find_sidecar_preview, resolve_model_file
from comfy_studio.studio.types import StudioApiError, is_json_dict
from comfy_studio.studio.validation import is_valid_sha256
from comfy_studio.vision.nsfw_guard import (
    NsfwVerdict,
    evaluate_image_fast_visual,
    evaluate_prompt_text_nsfw,
    evaluate_tags_nsfw,
)

if TYPE_CHECKING:
    from comfy_studio.api.routes_core import StudioContext
    from comfy_studio.assets.models import AssetRecord

_PIXAI_RAW_MIN_SCORE = 0.10
_REMOTE_NSFW_READ_TIMEOUT = 3.0
type _RawTagReport = tuple[int, int, dict[str, NsfwVerdict]]


def _verdict_from_record(rec: NsfwCacheRecord) -> NsfwVerdict:
    level: Literal["safe", "questionable", "explicit"] = (
        "explicit" if rec.level == "explicit" else ("questionable" if rec.level == "questionable" else "safe")
    )
    return NsfwVerdict(rec.is_nsfw, level, rec.score, rec.source)


def _record_from_verdict(
    cache_key: str,
    mtime_ns: int,
    size_bytes: int,
    verdict: NsfwVerdict,
    *,
    timestamp: str,
) -> NsfwCacheRecord:
    return NsfwCacheRecord(
        cache_key=cache_key,
        mtime_ns=mtime_ns,
        size_bytes=size_bytes,
        is_nsfw=verdict.is_nsfw,
        level=verdict.level,
        score=round(float(verdict.score), 4),
        source=verdict.source,
        updated_at=timestamp,
    )


class NsfwMediaService:
    """Resolves, caches, and lazily refines NSFW status across all Studio & Hub image surfaces."""

    def __init__(self, ctx: StudioContext) -> None:
        self._ctx = ctx
        self._queue: queue.Queue[tuple[str, Path, int, int]] = queue.Queue(maxsize=256)
        self._queued_keys: set[str] = set()
        self._q_lock = threading.Lock()
        self._stop = threading.Event()
        self._worker: threading.Thread | None = None
        self._raw_tags_lock = threading.Lock()
        self._raw_tag_reports: dict[Path, _RawTagReport] = {}
        self._raw_tags_verdicts: dict[str, NsfwVerdict] = {}

    def close(self) -> None:
        self._stop.set()
        worker = self._worker
        if worker is not None and worker.is_alive():
            with contextlib.suppress(queue.Full):
                self._queue.put_nowait(("", Path(), 0, 0))
            worker.join(timeout=1.0)

    def _pixai_ready(self) -> bool:
        return (
            self._ctx.model_store.status("pixai_onnx").installed
            and self._ctx.model_store.status("pixai_config").installed
        )

    def _enqueue_refinement(self, cache_key: str, path: Path, mtime_ns: int, size_bytes: int) -> None:
        if self._stop.is_set() or not cache_key or not path.is_file() or not self._pixai_ready():
            return
        with self._q_lock:
            if cache_key in self._queued_keys:
                return
            self._queued_keys.add(cache_key)
            if self._worker is None or not self._worker.is_alive():
                self._worker = threading.Thread(target=self._worker_loop, daemon=True, name="studio-nsfw-pixai")
                self._worker.start()
        try:
            self._queue.put_nowait((cache_key, path, mtime_ns, size_bytes))
        except queue.Full:
            with self._q_lock:
                self._queued_keys.discard(cache_key)

    def _worker_loop(self) -> None:
        while not self._stop.is_set():
            try:
                cache_key, path, mtime_ns, size_bytes = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue
            if not cache_key:
                continue
            try:
                if not path.is_file():
                    continue
                with Image.open(path) as img:
                    raw = self._ctx.tag_raw_cached(img, raw_threshold=_PIXAI_RAW_MIN_SCORE)
                entries = [(cat, tag, float(score)) for cat, mapping in raw.items() for tag, score in mapping.items()]
                verdict = evaluate_tags_nsfw(entries)
                if verdict is not None:
                    self._save_cache(cache_key, mtime_ns, size_bytes, verdict)
                    self._ctx.comfy_bridge.publish_event(
                        "nsfw_verdict",
                        {"key": cache_key, "verdict": verdict.to_json()},
                    )
            except (OSError, ValueError, RuntimeError, FileNotFoundError):
                pass
            finally:
                with self._q_lock:
                    self._queued_keys.discard(cache_key)

    def _save_cache(self, cache_key: str, mtime_ns: int, size_bytes: int, verdict: NsfwVerdict) -> None:
        rec = _record_from_verdict(cache_key, mtime_ns, size_bytes, verdict, timestamp=utc_now_iso())
        self._ctx.asset_store.upsert_nsfw_cache(rec)

    def _lora_raw_tag_verdicts(self) -> dict[str, NsfwVerdict]:
        lora_dir = self._ctx.data_dir / "lora_projects"
        with self._raw_tags_lock:
            reports: dict[Path, _RawTagReport] = {}
            for raw_json in sorted(lora_dir.glob("*/03_reports/raw_tags.json")):
                try:
                    st = raw_json.stat()
                except OSError:
                    continue
                if not S_ISREG(st.st_mode):
                    continue
                cached = self._raw_tag_reports.get(raw_json)
                if cached is not None and cached[:2] == (st.st_mtime_ns, st.st_size):
                    reports[raw_json] = cached
                    continue
                verdicts: dict[str, NsfwVerdict] = {}
                project_root = raw_json.parents[1]
                for img_sha, entry_obj in load_raw_tags_cache(project_root).items():
                    cats = entry_obj.get("categories")
                    if not isinstance(cats, dict):
                        continue
                    rows: list[tuple[str, str, float]] = []
                    for cat_name, tag_map in cast(dict[object, object], cats).items():
                        if isinstance(cat_name, str) and isinstance(tag_map, dict):
                            for t_name, t_score in cast(dict[object, object], tag_map).items():
                                if isinstance(t_name, str) and isinstance(t_score, int | float):
                                    rows.append((cat_name, t_name, float(t_score)))
                    verdict = evaluate_tags_nsfw(rows)
                    if verdict is not None:
                        verdicts[img_sha] = verdict
                reports[raw_json] = (st.st_mtime_ns, st.st_size, verdicts)
            if reports != self._raw_tag_reports:
                self._raw_tag_reports = reports
                self._raw_tags_verdicts = {
                    sha: verdict for _, _, verdicts in reports.values() for sha, verdict in verdicts.items()
                }
            return self._raw_tags_verdicts

    def peek_assets(self, shas: list[str]) -> dict[str, dict[str, object]]:
        """Fast cache + existing PixAI tag lookup for asset lists (never decodes pixels)."""
        clean_shas = tuple(dict.fromkeys(s for s in shas if s))
        if not clean_shas:
            return {}
        cache_keys = [f"asset:{s}" for s in clean_shas]
        cached_map = self._ctx.asset_store.get_nsfw_cache_many(cache_keys)
        missing = [s for s in clean_shas if f"asset:{s}" not in cached_map]
        tag_map: dict[str, list[AssetTagEntry]] = self._ctx.asset_store.get_asset_tags_many(missing) if missing else {}

        out: dict[str, dict[str, object]] = {}
        lora_verdicts: dict[str, NsfwVerdict] | None = None
        to_persist: list[NsfwCacheRecord] = []
        ts = utc_now_iso()
        for sha in clean_shas:
            cached = cached_map.get(f"asset:{sha}")
            if cached is not None:
                out[sha] = _verdict_from_record(cached).to_json()
                continue
            verdict: NsfwVerdict | None = None
            if entries := tag_map.get(sha):
                verdict = evaluate_tags_nsfw([(e.category, e.tag, e.score) for e in entries])
            if verdict is None:
                if lora_verdicts is None:
                    lora_verdicts = self._lora_raw_tag_verdicts()
                verdict = lora_verdicts.get(sha)
            if verdict is not None:
                out[sha] = verdict.to_json()
                to_persist.append(_record_from_verdict(f"asset:{sha}", 0, 0, verdict, timestamp=ts))
        if to_persist:
            self._ctx.asset_store.upsert_nsfw_cache_many(to_persist)
        return out

    def peek_cache_keys(self, keys: list[str]) -> dict[str, dict[str, object]]:
        clean = [k for k in keys if k]
        if not clean:
            return {}
        cached = self._ctx.asset_store.get_nsfw_cache_many(clean)
        return {k: _verdict_from_record(rec).to_json() for k, rec in cached.items()}

    def _resolve_target_file(
        self,
        item: dict[str, Any],
        comfy_root: Path | None,
        assets: dict[str, AssetRecord],
    ) -> tuple[str | None, Path | None, str | None]:
        sha = str(item.get("sha256") or "").strip()
        if sha:
            key = f"asset-visual:{sha}" if item.get("imageOnly") is True else f"asset:{sha}"
            record = assets.get(sha)
            path = self._ctx.resolve_stored_path(record.source_path) if record is not None else None
            return key, path, sha
        model_kind = str(item.get("modelKind") or "").strip()
        model_path = str(item.get("modelPath") or "").strip()
        if model_kind in {"lora", "checkpoint"} and model_path:
            try:
                mfile = resolve_model_file(
                    model_kind,
                    model_path,
                    comfy_root=comfy_root,
                    lora_projects_dir=self._ctx.data_dir / "lora_projects",
                )
                preview = find_sidecar_preview(mfile)
                return f"model:{model_kind}:{model_path}", preview, None
            except StudioApiError:
                return f"model:{model_kind}:{model_path}", None, None
        scope = str(item.get("scope") or "").strip()
        rel_path = str(item.get("path") or "").strip()
        if scope in {"output", "input"} and rel_path:
            try:
                norm_rel, cand = safe_rel_path(rel_path, root=(comfy_root / scope) if comfy_root is not None else None)
            except ValueError:
                return None, None, None
            return f"studio:{scope}:{norm_rel}", cand, None
        return None, None, None

    def check_batch(self, items: list[dict[str, Any]]) -> dict[str, dict[str, object]]:
        """Evaluate a batch of image items with SQLite caching + PixAI evidence + fast visual fallback."""
        comfy_root = self._ctx.local_runtime.existing_root
        resolved: list[tuple[str, str | None, Path | None, str | None, str]] = []
        cache_keys: list[str] = []
        shas: list[str] = []
        remote_targets: dict[str, tuple[str, str, str]] = {}
        items = items[:48]
        asset_shas = (str(raw.get("sha256") or "").strip() for raw in items)
        assets = self._ctx.asset_store.get_assets(sha for sha in asset_shas if is_valid_sha256(sha))

        for raw in items:
            item_id = str(raw.get("id") or "").strip()
            if not item_id:
                continue
            remote = raw.get("remote")
            if is_json_dict(remote):
                scope, path = raw.get("scope"), raw.get("path")
                origin, version = remote.get("instance"), remote.get("version")
                if (
                    scope != "output"
                    or not isinstance(path, str)
                    or not isinstance(origin, str)
                    or not isinstance(version, str)
                ):
                    continue
                try:
                    rel, _ = safe_rel_path(path)
                except ValueError:
                    continue
                cache_key, file_path, sha = remote_nsfw_key(scope, rel, origin, version), None, None
                remote_targets[cache_key] = scope, rel, origin
            else:
                cache_key, file_path, sha = self._resolve_target_file(raw, comfy_root, assets)
            prompt_text = str(raw.get("promptText") or "").strip()
            resolved.append((item_id, cache_key, file_path, sha, prompt_text))
            if cache_key:
                cache_keys.append(cache_key)
            if sha:
                shas.append(sha)

        cached_map = self._ctx.asset_store.get_nsfw_cache_many(cache_keys) if cache_keys else {}
        tags_map = self._ctx.asset_store.get_asset_tags_many(shas) if shas else {}

        results: dict[str, dict[str, object]] = {}
        lora_verdicts: dict[str, NsfwVerdict] | None = None
        to_persist: list[NsfwCacheRecord] = []
        ts = utc_now_iso()
        for item_id, cache_key, file_path, sha, prompt_text in resolved:
            use_prompt = not (cache_key or "").startswith("asset-visual:")
            st: os.stat_result | None = None
            if file_path is not None:
                try:
                    file_stat = file_path.stat()
                    if S_ISREG(file_stat.st_mode):
                        st = file_stat
                except OSError:
                    st = None

            if cache_key and (rec := cached_map.get(cache_key)) is not None:
                same_file = st is None or (rec.mtime_ns == st.st_mtime_ns and rec.size_bytes == st.st_size)
                if same_file or rec.source == "pixai":
                    verdict = _verdict_from_record(rec)
                    results[item_id] = verdict.to_json()
                    if verdict.source == "fast_visual" and st is not None and file_path is not None:
                        self._enqueue_refinement(cache_key, file_path, st.st_mtime_ns, st.st_size)
                    continue

            verdict = None
            if sha:
                if asset_tags := tags_map.get(sha):
                    verdict = evaluate_tags_nsfw([(t.category, t.tag, t.score) for t in asset_tags])
                if verdict is None:
                    if lora_verdicts is None:
                        lora_verdicts = self._lora_raw_tag_verdicts()
                    verdict = lora_verdicts.get(sha)

            if verdict is None and use_prompt and prompt_text:
                prompt_verdict = evaluate_prompt_text_nsfw(prompt_text)
                if prompt_verdict is not None and prompt_verdict.is_nsfw:
                    verdict = prompt_verdict

            if verdict is None and use_prompt and file_path is not None and st is not None:
                _, info = read_image_info_file(file_path, st)
                if info:
                    fields = extract_metadata_fields({}, info)
                    pos = str(fields.get("positive") or "")
                    if pos:
                        meta_v = evaluate_prompt_text_nsfw(pos)
                        if meta_v is not None and meta_v.is_nsfw:
                            verdict = meta_v

            if verdict is None and file_path is not None and st is not None:
                try:
                    with Image.open(file_path) as img:
                        verdict = evaluate_image_fast_visual(img)
                except OSError:
                    verdict = NsfwVerdict(False, "safe", 0.0, "unavailable")

            if verdict is None and cache_key and (cache_key.startswith("studio:") or cache_key in remote_targets):
                try:
                    remote_target = remote_targets.get(cache_key)
                    base_url = None
                    if remote_target is not None:
                        scope, rel_path, origin = remote_target
                        base_url = gallery_remote_origin(self._ctx.comfy_bridge, origin)
                    else:
                        _, scope, rel_path = cache_key.split(":", 2)
                    raw_bytes, _ = read_scoped_bytes(
                        scope,
                        rel_path,
                        comfy_root=None if base_url else comfy_root,
                        bridge=self._ctx.comfy_bridge,
                        base_url=base_url,
                        remote_timeout=_REMOTE_NSFW_READ_TIMEOUT,
                    )
                    with Image.open(io.BytesIO(raw_bytes)) as img:
                        verdict = evaluate_image_fast_visual(img)
                except (StudioApiError, OSError):
                    verdict = NsfwVerdict(False, "safe", 0.0, "unavailable")

            if verdict is None:
                verdict = NsfwVerdict(False, "safe", 0.0, "none")

            results[item_id] = verdict.to_json()
            if cache_key and verdict.source not in {"none", "unavailable"}:
                m_ns = st.st_mtime_ns if st is not None else 0
                s_bytes = st.st_size if st is not None else 0
                to_persist.append(_record_from_verdict(cache_key, m_ns, s_bytes, verdict, timestamp=ts))
                if verdict.source == "fast_visual" and st is not None and file_path is not None:
                    self._enqueue_refinement(cache_key, file_path, m_ns, s_bytes)

        if to_persist:
            self._ctx.asset_store.upsert_nsfw_cache_many(to_persist)
        return results
