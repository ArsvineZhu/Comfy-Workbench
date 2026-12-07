"""Asset, vision, system settings, and job API operations."""

from __future__ import annotations

import base64
import hashlib
import io
import os
import re
import shutil
import threading
import urllib.parse
from dataclasses import asdict, replace
from functools import cached_property
from pathlib import Path
from stat import S_ISREG
from tempfile import TemporaryDirectory, TemporaryFile
from typing import Any, BinaryIO, cast

from PIL import Image

from comfy_kit.cloud.colab_sdk_adapter import ColabCliError
from comfy_studio.assets.models import AssetPaletteRecord, AssetRecord, AssetTagEntry, PaletteSwatch
from comfy_studio.assets.store import AssetStore
from comfy_studio.db import StudioDatabase, utc_now_iso
from comfy_studio.image_regions import parse_mask_rects
from comfy_studio.paths import (
    LocalRuntime,
    atomic_output,
    atomic_write_bytes,
    default_data_dir,
    resolve_studio_runtime,
    studio_repo_root,
)
from comfy_studio.services.character_colors import CharacterColorWorker
from comfy_studio.services.compute_manager import ComputeManager
from comfy_studio.services.media_nsfw import NsfwMediaService
from comfy_studio.services.studio_batches import StudioBatchService
from comfy_studio.settings import WorkbenchSettings
from comfy_studio.studio.comfy_bridge import ComfyEventBridge
from comfy_studio.studio.comfy_http import ComfyHttp
from comfy_studio.studio.media.gallery import get_or_create_asset_thumbnail
from comfy_studio.studio.prompt_store import PromptStore
from comfy_studio.studio.store import StudioStore
from comfy_studio.studio.types import JsonObject
from comfy_studio.tags import unified_tags_json_path
from comfy_studio.vision.cloud_vision import run_colab_vision_batch
from comfy_studio.vision.model_store import StudioModelStore
from comfy_studio.vision.oklab import analyze_image
from comfy_studio.vision.pixai_onnx import PixaiOnnxTagger
from comfy_studio.vision.translations import TagTranslator
from comfy_studio.vision.u2net import SubjectMask, U2NetExtractor
from comfy_studio.vision.watermark import WatermarkDetector

from . import runtime_bridge
from .jobs import JobManager
from .system_fonts import list_system_fonts

_IMAGE_FORMATS = {
    "PNG": (".png", "image/png"),
    "JPEG": (".jpg", "image/jpeg"),
    "WEBP": (".webp", "image/webp"),
    "BMP": (".bmp", "image/bmp"),
    "GIF": (".gif", "image/gif"),
}


def _palette_from_analysis(sha256: str, res: Any) -> AssetPaletteRecord:
    swatches = tuple(PaletteSwatch(s.color.hex, s.color.r, s.color.g, s.color.b, s.fraction) for s in res.palette)
    return AssetPaletteRecord(
        sha256, res.is_subject, res.coverage, res.average.hex, res.selected_average.hex, swatches, utc_now_iso()
    )


def camel(data: dict[str, Any]) -> dict[str, Any]:
    def key(name: str) -> str:
        first, *rest = name.split("_")
        return first + "".join(part.title() for part in rest)

    return {key(k): str(v) if isinstance(v, Path) else v for k, v in data.items()}


def validate_sha(value: str) -> str:
    if not re.fullmatch(r"[0-9a-f]{64}", value):
        raise ValueError("Invalid SHA-256 asset ID")
    return value


class StudioContext:
    def __init__(self, data_dir: Path | None = None, token: str = "") -> None:
        self.repo_root = studio_repo_root()
        self.data_dir = (data_dir or default_data_dir()).expanduser().resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.blob_dir = self.data_dir / "assets" / "blobs"
        self.mask_dir = self.data_dir / "assets" / "masks"
        self.blob_dir.mkdir(parents=True, exist_ok=True)
        self.mask_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.data_dir / "studio.sqlite3"
        self.settings = WorkbenchSettings(self.data_dir / "settings.json")
        self.lock = threading.RLock()
        self.project_lock = threading.RLock()
        self._vision_lock = threading.Lock()
        self._watermark_lock = threading.Lock()
        self._watermark_detector: WatermarkDetector | None = None
        self.jobs = JobManager()
        self._tagger: PixaiOnnxTagger | None = None
        self._tagger_key: tuple[Path, Path] | None = None
        self._u2net: U2NetExtractor | None = None
        self._u2net_key: Path | None = None
        self._translator: TagTranslator | None = None
        self._translator_key: tuple[Path | None, int | None] | None = None
        self.model_store = StudioModelStore(self.data_dir)
        self.token = token
        self.db = StudioDatabase(self.db_path)
        self.asset_store = AssetStore(self.db)
        self.studio_store = StudioStore(self.db)
        self.prompt_store = PromptStore(self.db)
        self.compute = ComputeManager(self)
        self.comfy_http = ComfyHttp()
        self.comfy_bridge = ComfyEventBridge(
            http=self.comfy_http,
            instance_provider=self._discover_instances,
            get_saved_url=self._get_saved_instance_url,
            set_saved_url=self._set_saved_instance_url,
            client_id=self.studio_store.comfy_client_id(),
        )
        self.nsfw_service = NsfwMediaService(self)
        self.character_colors = CharacterColorWorker()
        self.batches = StudioBatchService(self)

    @cached_property
    def local_runtime(self) -> LocalRuntime:
        return resolve_studio_runtime()

    def refresh_local_runtime(self) -> LocalRuntime:
        runtime = resolve_studio_runtime()
        self.local_runtime = runtime
        return runtime

    def _discover_instances(self) -> list[dict[str, object]]:
        return runtime_bridge.instances(
            include_models=False,
            include_catalog=False,
            local_ports=self.local_runtime.ports,
            http=self.comfy_http,
        )

    def _get_saved_instance_url(self) -> str | None:
        raw = self.studio_store.get_kv("active_instance_url")
        return raw if isinstance(raw, str) and raw else None

    def _set_saved_instance_url(self, url: str | None) -> None:
        self.studio_store.put_kv("active_instance_url", url)

    def record_studio_run(self, record: dict[str, Any]) -> None:
        self.prompt_store.upsert_run(record)

    def archive_comfy_output(self, url: str, output: JsonObject, stop: threading.Event) -> str:
        if stop.is_set():
            raise InterruptedError
        with TemporaryDirectory(dir=self.data_dir, prefix="output-") as directory:
            destination = Path(directory) / "image"
            self.comfy_bridge.download_view(
                str(output["filename"]),
                str(output.get("subfolder") or ""),
                str(output["type"]),
                destination,
                base_url=url,
                timeout=20.0,
                stop_event=stop,
            )
            return str(self.import_file(destination)["sha256"])

    def close(self) -> None:
        self.character_colors.close()
        self.batches.close()
        self.compute.close()
        self.nsfw_service.close()
        self.comfy_bridge.close()
        self.comfy_http.close()
        self.db.close()

    def to_stored_path(self, path: Path) -> str:
        resolved = path.resolve()
        if resolved.is_relative_to(self.data_dir):
            return resolved.relative_to(self.data_dir).as_posix()
        return str(path)

    def resolve_stored_path(self, raw: str) -> Path:
        candidate = Path(raw)
        return candidate if candidate.is_absolute() else (self.data_dir / candidate).resolve()

    def get_settings(self) -> dict[str, str]:
        return self.settings.snapshot()

    def update_settings(self, patch: dict[str, Any]) -> dict[str, str]:
        return self.settings.update(patch)

    def system_info(self) -> dict[str, Any]:
        return {
            "dataDir": str(self.data_dir),
            "repoRoot": str(self.repo_root) if self.repo_root else "",
            "loraProjectsDir": str(self.data_dir / "lora_projects"),
            "blobsDir": str(self.blob_dir),
            "settings": self.settings.snapshot(),
        }

    def _asset_media_url(self, sha256: str, endpoint: str, **params: str | int) -> str:
        url = f"/api/assets/{validate_sha(sha256)}/{endpoint}"
        query: dict[str, str] = {}
        if self.token:
            query["token"] = self.token
        for key, value in params.items():
            query[key] = str(value)
        return f"{url}?{urllib.parse.urlencode(query)}" if query else url

    def image_url(self, sha256: str) -> str:
        return self._asset_media_url(sha256, "image")

    def thumb_url(self, sha256: str, *, width: int = 320) -> str:
        return self._asset_media_url(sha256, "thumb", w=width)

    def mask_path(self, sha256: str) -> Path:
        return self.mask_dir / f"{validate_sha(sha256)}.png"

    def mask_url(self, sha256: str) -> str:
        return self._asset_media_url(sha256, "mask", v=self.mask_path(sha256).stat().st_mtime_ns)

    def asset_json(self, asset: AssetRecord, *, nsfw: dict[str, object] | None = None) -> dict[str, Any]:
        resolved = self.resolve_stored_path(asset.source_path)
        try:
            mask_url = self.mask_url(asset.sha256)
        except FileNotFoundError:
            mask_url = None
        payload: dict[str, Any] = camel(asdict(asset)) | {
            "imageUrl": self.image_url(asset.sha256),
            "thumbUrl": self.thumb_url(asset.sha256),
            "maskUrl": mask_url,
            "resolvedPath": str(resolved),
        }
        if nsfw is not None:
            payload["nsfw"] = nsfw
        return payload

    def asset(self, sha256: str) -> AssetRecord:
        asset = self.asset_store.get_asset(validate_sha(sha256))
        if asset is None:
            raise FileNotFoundError("Asset not found")
        return asset

    def image_path(self, sha256: str) -> Path:
        source = self.resolve_stored_path(self.asset(sha256).source_path)
        if not source.is_file():
            raise FileNotFoundError("Asset image not found")
        return source

    def import_bytes(self, data: bytes) -> dict[str, Any]:
        with io.BytesIO(data) as stream:
            return self._import_image(stream, hashlib.sha256(data).hexdigest(), len(data))

    def import_stream(self, source: io.BufferedIOBase, size: int) -> dict[str, Any]:
        if size <= 0:
            raise ValueError("图片内容为空。")
        digest = hashlib.sha256()
        with TemporaryFile(dir=self.data_dir) as stream:
            left = size
            while left:
                block = source.read(min(left, 256 * 1024))
                if not block:
                    raise ValueError("图片上传未完整接收。")
                digest.update(block)
                stream.write(block)
                left -= len(block)
            stream.seek(0)
            return self._import_image(stream, digest.hexdigest(), size)

    def add_vision_asset(self, sha256: str) -> dict[str, Any]:
        asset = self.asset(sha256)
        self.image_path(sha256)
        self.asset_store.add_vision_asset(sha256, utc_now_iso())
        return self.asset_json(asset)

    def detect_watermarks(self, sha256: str) -> list[dict[str, float]]:
        path = self.image_path(sha256)
        with self._watermark_lock:
            if self._watermark_detector is None:
                if not self.model_store.status("watermark_detector").installed:
                    self.model_store.download("watermark_detector", timeout=60)
                self._watermark_detector = WatermarkDetector(self.model_store.resolve_path("watermark_detector"))
            detector = self._watermark_detector
        with Image.open(path) as image:
            return detector.detect(image)

    def import_file(self, source: Path) -> dict[str, Any]:
        with source.open("rb") as stream:
            size = os.fstat(stream.fileno()).st_size
            sha256 = hashlib.file_digest(stream, "sha256").hexdigest()
            stream.seek(0)
            return self._import_image(stream, sha256, size)

    def _reuse_asset(self, asset: AssetRecord | None, size: int) -> AssetRecord | None:
        if asset is None or asset.size_bytes != size:
            return None
        blob = self.resolve_stored_path(asset.source_path)
        if blob.parent != self.blob_dir or blob.stem != asset.sha256:
            return None
        try:
            stat = blob.stat()
            if not S_ISREG(stat.st_mode) or stat.st_size != size:
                return None
        except OSError:
            return None
        updated = replace(asset, updated_at=utc_now_iso())
        self.asset_store.upsert_asset(updated)
        return updated

    def _import_image(self, stream: BinaryIO, sha256: str, size: int) -> dict[str, Any]:
        with self.lock:
            reused = self._reuse_asset(self.asset_store.get_asset(sha256), size)
            if reused is not None:
                return self.asset_json(reused)

        with Image.open(stream) as image:
            image.load()
            width, height = image.size
            image_format = (image.format or "").upper()
        if image_format not in _IMAGE_FORMATS:
            raise ValueError("Unsupported image format")
        extension, mime = _IMAGE_FORMATS[image_format]
        blob = self.blob_dir / f"{sha256}{extension}"
        if blob.resolve().parent != self.blob_dir.resolve():
            raise ValueError("Asset path escapes blob directory")
        with self.lock:
            old = self.asset_store.get_asset(sha256)
            reused = self._reuse_asset(old, size)
            if reused is not None:
                return self.asset_json(reused)
            timestamp = utc_now_iso()
            stream.seek(0)
            with atomic_output(blob) as target:
                shutil.copyfileobj(stream, target, length=256 * 1024)
            asset = AssetRecord(
                sha256,
                self.to_stored_path(blob),
                width,
                height,
                mime,
                size,
                old.created_at if old else timestamp,
                timestamp,
            )
            self.asset_store.upsert_asset(asset)
        return self.asset_json(asset)

    def delete_asset(self, sha256: str) -> None:
        sha256 = validate_sha(sha256)
        with self.lock:
            asset = self.asset_store.get_asset(sha256)
            if asset is None:
                raise FileNotFoundError("Asset not found")
            self.asset_store.delete_asset(sha256)
            source = self.resolve_stored_path(asset.source_path).resolve()
            if source.parent == self.blob_dir.resolve() and source.stem == sha256:
                source.unlink(missing_ok=True)
            self.mask_path(sha256).unlink(missing_ok=True)

    def _write_mask_bytes(self, sha256: str, data: bytes) -> None:
        atomic_write_bytes(self.mask_path(sha256), data)

    def translator(self) -> TagTranslator:
        compact = unified_tags_json_path()
        compact_path = compact if compact.is_file() else None
        key = (compact_path, compact_path.stat().st_mtime_ns if compact_path is not None else None)
        with self._vision_lock:
            if self._translator is None or self._translator_key != key:
                self._translator = TagTranslator.load(compact_tags_path=compact_path)
                self._translator_key = key
            return self._translator

    def tag_raw_cached(self, image: Image.Image, *, raw_threshold: float) -> dict[str, dict[str, float]]:
        model_path = self.model_store.resolve_path("pixai_onnx")
        config_path = self.model_store.resolve_path("pixai_config")
        key = (model_path, config_path)
        with self._vision_lock:
            if self._tagger is None or self._tagger_key != key:
                self._tagger = PixaiOnnxTagger(model_path, config_path)
                self._tagger_key = key
            return self._tagger.tag_raw(image, raw_threshold=raw_threshold)

    def extract_mask_cached(self, image: Image.Image) -> SubjectMask:
        u2net_path = self.model_store.resolve_path("u2net")
        with self._vision_lock:
            if self._u2net is None or self._u2net_key != u2net_path:
                self._u2net = U2NetExtractor(u2net_path)
                self._u2net_key = u2net_path
            return self._u2net.extract(image)

    def detail(self, sha256: str) -> dict[str, Any]:
        sha256 = validate_sha(sha256)
        with self.lock:
            asset = self.asset_store.get_asset(sha256)
            tags = self.asset_store.get_asset_tags(sha256)
            palettes = [
                self.asset_store.get_asset_palette(sha256, True),
                self.asset_store.get_asset_palette(sha256, False),
            ]
            palette = max((p for p in palettes if p is not None), key=lambda p: p.updated_at, default=None)
        if asset is None:
            raise FileNotFoundError("Asset not found")
        translator = self.translator()
        tag_json = [
            {
                "category": t.category,
                "tag": t.tag,
                "score": t.score,
                "chinese": (ann := translator.annotate(t.category, t.tag)).chinese,
                "isNsfw": ann.is_nsfw,
            }
            for t in tags
        ]
        palette_json = (
            None
            if palette is None
            else {
                "isSubject": palette.is_subject,
                "coverage": palette.coverage,
                "averageHex": palette.average_hex,
                "selectedAverageHex": palette.selected_average_hex,
                "swatches": [asdict(s) for s in palette.swatches],
            }
        )
        nsfw = self.nsfw_service.peek_assets([sha256]).get(sha256)
        return {"asset": self.asset_json(asset, nsfw=nsfw), "tags": tag_json, "palette": palette_json}

    def analyze(self, sha256: str, data: dict[str, Any]) -> dict[str, Any]:
        path = self.image_path(sha256)
        threshold = float(data.get("threshold", 0.5))
        color_count = int(data.get("colorCount", 5))
        use_mask = bool(data.get("useSubjectMask", True))
        palette_only = bool(data.get("paletteOnly", False)) and not bool(data.get("force", False))
        mask_file = self.mask_path(sha256)
        if palette_only and (not use_mask or mask_file.is_file()):
            with Image.open(path) as image:
                mask = SubjectMask.from_png_bytes(mask_file.read_bytes()) if use_mask else None
                res = analyze_image(image, mask, threshold=threshold, color_count=color_count)
            self.asset_store.upsert_asset_palette(_palette_from_analysis(sha256, res))
            return self.detail(sha256) | {"compute": {"backend": "cached", "session": None, "fallbackReason": None}}

        vision_mode = str(data.get("visionCompute") or self.get_settings()["visionCompute"])
        fallback_reason: str | None = None
        cloud_session: str | None = None
        backend = "local"
        raw: dict[str, dict[str, float]] = {}
        palette: AssetPaletteRecord | None = None

        if vision_mode in {"auto", "cloud"}:
            try:
                cloud_session, payload = run_colab_vision_batch(
                    [(sha256, path)],
                    raw_threshold=0.10,
                    with_palette=True,
                    threshold=threshold,
                    color_count=color_count,
                    use_subject_mask=use_mask,
                )
                item = payload[sha256]
                raw = cast(dict[str, dict[str, float]], item["categories"])
                pal = cast(dict[str, Any], item["palette"])
                mask_b64 = item.get("maskPngBase64")
                if isinstance(mask_b64, str) and mask_b64:
                    self._write_mask_bytes(sha256, base64.b64decode(mask_b64))
                swatches = tuple(
                    PaletteSwatch(s["hex"], s["r"], s["g"], s["b"], s["fraction"]) for s in pal["swatches"]
                )
                palette = AssetPaletteRecord(
                    sha256,
                    bool(pal["isSubject"]),
                    float(pal["coverage"]),
                    str(pal["averageHex"]),
                    str(pal["selectedAverageHex"]),
                    swatches,
                    utc_now_iso(),
                )
                backend = "cloud"
            except (ColabCliError, OSError, RuntimeError, ValueError, KeyError) as exc:
                if vision_mode == "cloud":
                    raise RuntimeError(f"云端视觉推理失败: {exc}") from exc
                fallback_reason = str(exc)

        if palette is None:
            with Image.open(path) as image:
                raw = self.tag_raw_cached(image, raw_threshold=0.10)
                mask = self.extract_mask_cached(image) if use_mask else None
                if mask is not None:
                    self._write_mask_bytes(sha256, mask.to_png_bytes())
                res = analyze_image(image, mask, threshold=threshold, color_count=color_count)
            palette = _palette_from_analysis(sha256, res)

        tags = [
            AssetTagEntry(sha256, category, tag, float(score))
            for category, values in raw.items()
            for tag, score in values.items()
            if float(score) >= 0.10
        ]
        with self.lock:
            self.asset_store.replace_asset_tags(sha256, tags)
            self.asset_store.upsert_asset_palette(palette)
        return self.detail(sha256) | {
            "compute": {"backend": backend, "session": cloud_session, "fallbackReason": fallback_reason}
        }


def route(
    ctx: StudioContext, method: str, path: str, query: dict[str, list[str]], body: dict[str, Any]
) -> dict[str, Any] | tuple[bytes, str]:
    parts = path.strip("/").split("/")
    if path == "/api/system/info" and method == "GET":
        return ctx.system_info()
    if path == "/api/system/fonts" and method == "GET":
        return {"fonts": list_system_fonts()}
    if path == "/api/system/settings":
        return {"settings": ctx.get_settings() if method == "GET" else ctx.update_settings(body)}
    if path == "/api/jobs" and method == "GET":
        return {"jobs": ctx.jobs.list()}
    if len(parts) in (3, 4) and parts[:2] == ["api", "jobs"]:
        if len(parts) == 3 and method == "GET":
            return ctx.jobs.snapshot(parts[2], offset=int(query.get("offset", ["0"])[0]))
        if len(parts) == 4 and parts[3] == "cancel" and method == "POST":
            return ctx.jobs.cancel(parts[2])
        if len(parts) == 4 and parts[3] == "input" and method == "POST":
            return ctx.jobs.submit_input(parts[2], str(body.get("text", "\n")))
    if path == "/api/models/status" and method == "GET":
        return {"models": [camel(asdict(item)) for item in ctx.model_store.status_all()]}
    if path == "/api/models/download" and method == "POST":
        return {"ok": True, "model": camel(asdict(ctx.model_store.download(str(body["id"]))))}
    if path == "/api/assets" and method == "GET":
        items = ctx.asset_store.list_assets()
        nsfw_map = ctx.nsfw_service.peek_assets([item.sha256 for item in items])
        return {"assets": [ctx.asset_json(item, nsfw=nsfw_map.get(item.sha256)) for item in items]}
    if path == "/api/vision/workspace":
        if method == "GET":
            items = ctx.asset_store.list_vision_assets()
            nsfw_map = ctx.nsfw_service.peek_assets([item.sha256 for item in items])
            return {"assets": [ctx.asset_json(item, nsfw=nsfw_map.get(item.sha256)) for item in items]}
        if method == "POST":
            return {"asset": ctx.add_vision_asset(str(body.get("sha256", "")))}
    if len(parts) == 4 and parts[:3] == ["api", "vision", "workspace"] and method == "DELETE":
        ctx.asset_store.remove_vision_asset(validate_sha(parts[3]))
        return {"ok": True}
    if len(parts) == 4 and parts[:3] == ["api", "vision", "character-colors"]:
        sha = validate_sha(parts[3])
        ctx.asset(sha)
        if method == "GET":
            return {"colors": ctx.asset_store.get_character_colors(sha)}
        if method == "POST":
            if body.get("reuseCached") is True and (saved_colors := ctx.asset_store.get_character_colors(sha)):
                return {"colors": saved_colors}
            colors = ctx.character_colors.extract(ctx.image_path(sha))
            ctx.asset_store.set_character_colors(sha, colors, utc_now_iso())
            return {"colors": colors}
    if len(parts) in (4, 5) and parts[:3] == ["api", "vision", "watermarks"]:
        sha = validate_sha(parts[3])
        ctx.asset(sha)
        if len(parts) == 4 and method == "GET":
            return {
                "maskRects": [rect.to_dict() for rect in ctx.asset_store.get_watermark_regions(sha)],
                "candidates": ctx.asset_store.get_watermark_candidates(sha),
            }
        if len(parts) == 4 and method == "PUT":
            rects = parse_mask_rects(body.get("maskRects"))
            ctx.asset_store.set_watermark_regions(sha, rects, utc_now_iso())
            return {"maskRects": [rect.to_dict() for rect in rects]}
        if len(parts) == 5 and parts[4] == "detect" and method == "POST":
            candidates = ctx.detect_watermarks(sha)
            ctx.asset_store.set_watermark_candidates(sha, candidates, utc_now_iso())
            return {"candidates": candidates}
        if len(parts) == 5 and parts[4] == "suggestions" and method == "DELETE":
            ctx.asset_store.clear_watermark_candidates(sha)
            return {"ok": True}
    if path == "/api/media/nsfw/check" and method == "POST":
        raw_items = body.get("items")
        if not isinstance(raw_items, list):
            raise ValueError("items must be a list")
        checked: list[dict[str, Any]] = [
            cast(dict[str, Any], entry) for entry in cast(list[object], raw_items) if isinstance(entry, dict)
        ]
        return {"results": ctx.nsfw_service.check_batch(checked)}
    if len(parts) in (3, 4) and parts[:2] == ["api", "assets"]:
        sha = validate_sha(parts[2])
        if len(parts) == 4 and parts[3] == "image" and method == "GET":
            return (ctx.image_path(sha).read_bytes(), ctx.asset(sha).mime_type)
        if len(parts) == 4 and parts[3] == "thumb" and method == "GET":
            width = int(query.get("w", ["320"])[0])
            thumb = get_or_create_asset_thumbnail(
                sha, ctx.image_path(sha), max_width=width, cache_dir=ctx.data_dir / ".cache" / "thumbs"
            )
            return (thumb.read_bytes(), "image/webp")
        if len(parts) == 4 and parts[3] == "mask" and method == "GET":
            mask_file = ctx.mask_path(sha)
            if not mask_file.is_file():
                raise FileNotFoundError("Asset mask not found")
            return (mask_file.read_bytes(), "image/png")
        if len(parts) == 3 and method == "GET":
            return ctx.detail(sha)
        if len(parts) == 3 and method == "DELETE":
            ctx.delete_asset(sha)
            return {"ok": True}
    if len(parts) == 4 and parts[:3] == ["api", "vision", "analyze"] and method == "POST":
        return ctx.analyze(parts[3], body)
    if path == "/api/vision/tags/translate" and method == "POST":
        return {"translations": ctx.translator().translate_batch(body.get("tags"))}
    raise NotImplementedError("Route not found")
