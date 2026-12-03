"""Asset, vision, system settings, and job API operations."""

from __future__ import annotations

import base64
import hashlib
import io
import os
import re
import threading
import urllib.parse
from dataclasses import asdict
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

from PIL import Image

from comfy_kit.cloud.colab_runner import ColabCliError
from comfy_studio.assets.models import AssetPaletteRecord, AssetRecord, AssetTagEntry, PaletteSwatch
from comfy_studio.assets.store import AssetStore
from comfy_studio.vision.cloud_vision import run_colab_vision_batch
from comfy_studio.vision.model_store import StudioModelStore, default_data_dir

from .jobs import JobManager
from .prompt_store import PromptStore, now
from .settings_store import build_system_info, read_settings, resolve_nsfw_csv, write_settings
from .system_fonts import list_system_fonts

_IMAGE_FORMATS = {
    "PNG": (".png", "image/png"),
    "JPEG": (".jpg", "image/jpeg"),
    "WEBP": (".webp", "image/webp"),
    "BMP": (".bmp", "image/bmp"),
    "GIF": (".gif", "image/gif"),
}

if TYPE_CHECKING:
    from comfy_studio.vision.pixai_onnx import PixaiOnnxTagger
    from comfy_studio.vision.translations import TagTranslator
    from comfy_studio.vision.u2net import SubjectMask, U2NetExtractor


def _palette_from_analysis(sha256: str, res: Any) -> AssetPaletteRecord:
    swatches = tuple(PaletteSwatch(s.color.hex, s.color.r, s.color.g, s.color.b, s.fraction) for s in res.palette)
    return AssetPaletteRecord(
        sha256, res.is_subject, res.coverage, res.average.hex, res.selected_average.hex, swatches, now()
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
        self.data_dir = (data_dir or default_data_dir()).expanduser().resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.blob_dir = self.data_dir / "assets" / "blobs"
        self.mask_dir = self.data_dir / "assets" / "masks"
        self.blob_dir.mkdir(parents=True, exist_ok=True)
        self.mask_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.data_dir / "studio.sqlite3"
        self.settings_path = self.data_dir / "settings.json"
        self.lock = threading.Lock()
        self.project_lock = threading.RLock()
        self._vision_lock = threading.Lock()
        self.jobs = JobManager()
        self._tagger: PixaiOnnxTagger | None = None
        self._tagger_key: tuple[Path, Path] | None = None
        self._u2net: U2NetExtractor | None = None
        self._u2net_key: Path | None = None
        self._translator: TagTranslator | None = None
        self._translator_key: tuple[Path | None, int | None, Path | None, int | None] | None = None
        self.model_store = StudioModelStore(self.data_dir)
        self.token = token
        with self.lock, AssetStore(self.db_path), PromptStore(self.db_path):
            pass

    def to_stored_path(self, path: Path) -> str:
        resolved = path.resolve()
        if resolved.is_relative_to(self.data_dir):
            return resolved.relative_to(self.data_dir).as_posix()
        return str(path)

    def resolve_stored_path(self, raw: str) -> Path:
        candidate = Path(raw)
        return candidate if candidate.is_absolute() else (self.data_dir / candidate).resolve()

    def get_settings(self) -> dict[str, str]:
        return read_settings(self.settings_path)

    def update_settings(self, patch: dict[str, Any]) -> dict[str, str]:
        return write_settings(self.settings_path, patch)

    def system_info(self) -> dict[str, Any]:
        return build_system_info(self.data_dir, self.blob_dir, self.settings_path)

    def _asset_media_url(self, sha256: str, endpoint: str) -> str:
        url = f"/api/assets/{validate_sha(sha256)}/{endpoint}"
        return f"{url}?{urllib.parse.urlencode({'token': self.token})}" if self.token else url

    def image_url(self, sha256: str) -> str:
        return self._asset_media_url(sha256, "image")

    def mask_path(self, sha256: str) -> Path:
        return self.mask_dir / f"{validate_sha(sha256)}.png"

    def mask_url(self, sha256: str) -> str:
        return self._asset_media_url(sha256, "mask")

    def asset_json(self, asset: AssetRecord) -> dict[str, Any]:
        resolved = self.resolve_stored_path(asset.source_path)
        mask_url = self.mask_url(asset.sha256) if self.mask_path(asset.sha256).is_file() else None
        return camel(asdict(asset)) | {
            "imageUrl": self.image_url(asset.sha256),
            "maskUrl": mask_url,
            "resolvedPath": str(resolved),
        }

    def asset(self, sha256: str) -> AssetRecord:
        with self.lock, AssetStore(self.db_path) as store:
            asset = store.get_asset(validate_sha(sha256))
        if asset is None:
            raise FileNotFoundError("Asset not found")
        return asset

    def image_path(self, sha256: str) -> Path:
        source = self.resolve_stored_path(self.asset(sha256).source_path)
        if not source.is_file():
            raise FileNotFoundError("Asset image not found")
        return source

    def import_bytes(self, data: bytes) -> dict[str, Any]:
        with Image.open(io.BytesIO(data)) as image:
            image.load()
            width, height = image.size
            image_format = (image.format or "").upper()
        if image_format not in _IMAGE_FORMATS:
            raise ValueError("Unsupported image format")
        extension, mime = _IMAGE_FORMATS[image_format]
        sha256 = hashlib.sha256(data).hexdigest()
        blob = self.blob_dir / f"{sha256}{extension}"
        if blob.resolve().parent != self.blob_dir.resolve():
            raise ValueError("Asset path escapes blob directory")
        with self.lock, AssetStore(self.db_path) as store:
            old = store.get_asset(sha256)
            timestamp = now()
            blob.write_bytes(data)
            asset = AssetRecord(
                sha256,
                self.to_stored_path(blob),
                width,
                height,
                mime,
                len(data),
                old.created_at if old else timestamp,
                timestamp,
            )
            store.upsert_asset(asset)
        return self.asset_json(asset)

    def delete_asset(self, sha256: str) -> None:
        sha256 = validate_sha(sha256)
        with self.lock, AssetStore(self.db_path) as store:
            asset = store.get_asset(sha256)
            if asset is None:
                raise FileNotFoundError("Asset not found")
            store.delete_asset(sha256)
            source = self.resolve_stored_path(asset.source_path).resolve()
            if source.parent == self.blob_dir.resolve() and source.stem == sha256:
                source.unlink(missing_ok=True)
            self.mask_path(sha256).unlink(missing_ok=True)

    def _write_mask_bytes(self, sha256: str, data: bytes) -> None:
        target = self.mask_path(sha256)
        tmp = target.with_name(f".{target.name}.tmp.{os.getpid()}.{threading.get_ident()}")
        tmp.write_bytes(data)
        os.replace(tmp, target)

    def translator(self) -> TagTranslator:
        from comfy_studio.vision.translations import TagTranslator

        try:
            path: Path | None = self.model_store.resolve_path("tag_translations")
        except FileNotFoundError:
            path = None
        nsfw = resolve_nsfw_csv(self.model_store.models_dir)
        key = (
            path,
            path.stat().st_mtime_ns if path is not None and path.is_file() else None,
            nsfw,
            nsfw.stat().st_mtime_ns if nsfw is not None and nsfw.is_file() else None,
        )
        with self._vision_lock:
            if self._translator is None or self._translator_key != key:
                self._translator = TagTranslator.load(path, nsfw_csv_path=nsfw)
                self._translator_key = key
            return self._translator

    def tag_raw_cached(self, image: Image.Image, *, raw_threshold: float) -> dict[str, dict[str, float]]:
        from comfy_studio.vision.pixai_onnx import PixaiOnnxTagger

        model_path = self.model_store.resolve_path("pixai_onnx")
        config_path = self.model_store.resolve_path("pixai_config")
        key = (model_path, config_path)
        with self._vision_lock:
            if self._tagger is None or self._tagger_key != key:
                self._tagger = PixaiOnnxTagger(model_path, config_path)
                self._tagger_key = key
            return self._tagger.tag_raw(image, raw_threshold=raw_threshold)

    def extract_mask_cached(self, image: Image.Image) -> SubjectMask:
        from comfy_studio.vision.u2net import U2NetExtractor

        u2net_path = self.model_store.resolve_path("u2net")
        with self._vision_lock:
            if self._u2net is None or self._u2net_key != u2net_path:
                self._u2net = U2NetExtractor(u2net_path)
                self._u2net_key = u2net_path
            return self._u2net.extract(image)

    def detail(self, sha256: str) -> dict[str, Any]:
        sha256 = validate_sha(sha256)
        with self.lock, AssetStore(self.db_path) as store:
            asset = store.get_asset(sha256)
            tags = store.get_asset_tags(sha256)
            palettes = [store.get_asset_palette(sha256, True), store.get_asset_palette(sha256, False)]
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
        return {"asset": self.asset_json(asset), "tags": tag_json, "palette": palette_json}

    def analyze(self, sha256: str, data: dict[str, Any]) -> dict[str, Any]:
        from comfy_studio.vision.oklab import analyze_image
        from comfy_studio.vision.u2net import SubjectMask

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
            with self.lock, AssetStore(self.db_path) as store:
                store.upsert_asset_palette(_palette_from_analysis(sha256, res))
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
                    now(),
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
        with self.lock, AssetStore(self.db_path) as store:
            store.replace_asset_tags(sha256, tags)
            store.upsert_asset_palette(palette)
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
        with ctx.lock, AssetStore(ctx.db_path) as store:
            return {"assets": [ctx.asset_json(item) for item in store.list_assets()]}
    if path == "/api/assets/import" and method == "POST":
        if "imageBase64" in body:
            data = base64.b64decode(str(body["imageBase64"]).split(",", 1)[-1], validate=True)
        else:
            data = Path(str(body["path"])).expanduser().read_bytes()
        return {"asset": ctx.import_bytes(data)}
    if len(parts) in (3, 4) and parts[:2] == ["api", "assets"]:
        sha = validate_sha(parts[2])
        if len(parts) == 4 and parts[3] == "image" and method == "GET":
            return (ctx.image_path(sha).read_bytes(), ctx.asset(sha).mime_type)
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
    if path == "/api/vision/tags/search" and method == "GET":
        hits = ctx.translator().search(query.get("q", [""])[0], limit=int(query.get("limit", ["30"])[0]))
        return {"items": [camel(asdict(hit)) for hit in hits]}
    if path == "/api/vision/tags/translate" and method == "POST":
        return {"translations": ctx.translator().translate_batch(body.get("tags"))}
    raise NotImplementedError("Route not found")
