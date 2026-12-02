"""Asset, vision, prompt, and workflow API operations."""

from __future__ import annotations

import base64
import hashlib
import io
import os
import re
import threading
import tomllib
import urllib.parse
from dataclasses import asdict
from pathlib import Path
from typing import TYPE_CHECKING, Any

from PIL import Image

from comfy_kit.manifest import find_repo_root
from comfy_kit.types import as_opt_table
from comfy_studio.assets.models import AssetPaletteRecord, AssetRecord, AssetTagEntry, PaletteSwatch, RunRecord
from comfy_studio.assets.store import AssetStore

from . import runtime_bridge
from .prompt_store import PromptStore, now

if TYPE_CHECKING:
    from comfy_studio.vision.pixai_onnx import PixaiOnnxTagger
    from comfy_studio.vision.translations import TagTranslator
    from comfy_studio.vision.u2net import SubjectMask, U2NetExtractor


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
        from comfy_studio.vision.model_store import StudioModelStore, default_data_dir

        self.data_dir = (data_dir or default_data_dir()).expanduser().resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.blob_dir = self.data_dir / "assets" / "blobs"
        self.blob_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.data_dir / "studio.sqlite3"
        self.lock = threading.Lock()
        self.project_lock = threading.RLock()
        self._vision_lock = threading.Lock()
        self._tagger: PixaiOnnxTagger | None = None
        self._tagger_key: tuple[Path, Path] | None = None
        self._u2net: U2NetExtractor | None = None
        self._u2net_key: Path | None = None
        self._translator: TagTranslator | None = None
        self._translator_key: tuple[Path | None, int | None, Path | None, int | None] | None = None
        self.model_store = StudioModelStore(self.data_dir)
        self.token = token
        with self.lock, AssetStore(self.db_path):
            pass

    def image_url(self, sha256: str) -> str:
        url = f"/api/assets/{validate_sha(sha256)}/image"
        return f"{url}?{urllib.parse.urlencode({'token': self.token})}" if self.token else url

    def asset_json(self, asset: AssetRecord) -> dict[str, Any]:
        return camel(asdict(asset)) | {"imageUrl": self.image_url(asset.sha256)}

    def asset(self, sha256: str) -> AssetRecord:
        with self.lock, AssetStore(self.db_path) as store:
            asset = store.get_asset(validate_sha(sha256))
        if asset is None:
            raise FileNotFoundError("Asset not found")
        return asset

    def image_path(self, sha256: str) -> Path:
        asset = self.asset(sha256)
        source = Path(asset.source_path)
        if not source.is_file():
            raise FileNotFoundError("Asset image not found")
        return source

    def import_bytes(self, data: bytes) -> dict[str, Any]:
        with Image.open(io.BytesIO(data)) as image:
            image.load()
            width, height = image.size
            image_format = (image.format or "").upper()
        formats = {
            "PNG": (".png", "image/png"),
            "JPEG": (".jpg", "image/jpeg"),
            "WEBP": (".webp", "image/webp"),
            "BMP": (".bmp", "image/bmp"),
            "GIF": (".gif", "image/gif"),
        }
        if image_format not in formats:
            raise ValueError("Unsupported image format")
        extension, mime = formats[image_format]
        sha256 = hashlib.sha256(data).hexdigest()
        blob = self.blob_dir / f"{sha256}{extension}"
        if blob.resolve().parent != self.blob_dir.resolve():
            raise ValueError("Asset path escapes blob directory")
        with self.lock, AssetStore(self.db_path) as store:
            old = store.get_asset(sha256)
            timestamp = now()
            blob.write_bytes(data)
            asset = AssetRecord(
                sha256, str(blob), width, height, mime, len(data), old.created_at if old else timestamp, timestamp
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
            source = Path(asset.source_path).resolve()
            if source.parent == self.blob_dir.resolve() and source.stem == sha256:
                source.unlink(missing_ok=True)

    def _resolve_nsfw_csv(self) -> Path | None:
        local_csv = self.model_store.models_dir / "pixai-tagger-v1.0" / "tags_enhanced.csv"
        if local_csv.is_file():
            return local_csv
        candidates: list[Path] = []
        try:
            env_local = os.environ.get("COMFY_KIT_LOCAL")
            local_toml = Path(env_local).expanduser() if env_local else find_repo_root() / "local.toml"
            if local_toml.is_file():
                config = tomllib.loads(local_toml.read_text(encoding="utf-8"))
                local_section = as_opt_table(config.get("local"))
                raw_root = local_section.get("comfy_root") if local_section else None
                if isinstance(raw_root, str) and raw_root.strip():
                    root_path = Path(raw_root).expanduser()
                    if not root_path.is_absolute():
                        root_path = local_toml.resolve().parent / root_path
                    candidates.append(root_path)
        except (OSError, ValueError, TypeError, tomllib.TOMLDecodeError):
            pass
        candidates.append(Path.home() / "ComfyUI" / "ComfyUI_windows_portable" / "ComfyUI")
        rel = Path("user/prompt-ide/integrations/semantic/data/origin_database/tags_enhanced.csv")
        for root in candidates:
            candidate = root / rel
            if candidate.is_file():
                return candidate
        return None

    def translator(self) -> TagTranslator:
        from comfy_studio.vision.translations import TagTranslator

        try:
            path: Path | None = self.model_store.resolve_path("tag_translations")
        except FileNotFoundError:
            path = None
        nsfw = self._resolve_nsfw_csv()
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
        tag_json: list[dict[str, Any]] = []
        for tag in tags:
            annotation = translator.annotate(tag.category, tag.tag)
            tag_json.append(
                {
                    "category": tag.category,
                    "tag": tag.tag,
                    "score": tag.score,
                    "chinese": annotation.chinese,
                    "isNsfw": annotation.is_nsfw,
                }
            )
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

        path = self.image_path(sha256)
        with Image.open(path) as image:
            raw = self.tag_raw_cached(image, raw_threshold=0.09999999)
            mask = self.extract_mask_cached(image) if data.get("useSubjectMask", True) else None
            result = analyze_image(
                image, mask, threshold=float(data.get("threshold", 0.5)), color_count=int(data.get("colorCount", 5))
            )
        tags = [
            AssetTagEntry(sha256, category, tag, score)
            for category, values in raw.items()
            for tag, score in values.items()
            if score >= 0.10
        ]
        swatches = tuple(
            PaletteSwatch(s.color.hex, s.color.r, s.color.g, s.color.b, s.fraction) for s in result.palette
        )
        palette = AssetPaletteRecord(
            sha256, result.is_subject, result.coverage, result.average.hex, result.selected_average.hex, swatches, now()
        )
        with self.lock, AssetStore(self.db_path) as store:
            store.replace_asset_tags(sha256, tags)
            store.upsert_asset_palette(palette)
        return self.detail(sha256)

    def run_json(self, run: RunRecord) -> dict[str, Any]:
        return camel(asdict(run)) | {
            "outputImageUrl": self.image_url(run.output_asset_sha256) if run.output_asset_sha256 else None
        }

    def run(self, data: dict[str, Any]) -> dict[str, Any]:
        input_sha = data.get("inputAssetSha256")
        if input_sha:
            self.asset(str(input_sha))
        run_id, png = runtime_bridge.run_workflow(data)
        output = self.import_bytes(png)
        record = RunRecord(
            run_id,
            str(data["instanceUrl"]),
            "SDXL",
            str(data.get("promptWorkId") or ""),
            str(input_sha) if input_sha else None,
            output["sha256"],
            "completed",
            now(),
        )
        with self.lock, AssetStore(self.db_path) as store:
            store.record_run(record)
        return {"run": self.run_json(record), "outputAsset": output}


def route(
    ctx: StudioContext, method: str, path: str, query: dict[str, list[str]], body: dict[str, Any]
) -> dict[str, Any] | tuple[bytes, str]:
    parts = path.strip("/").split("/")
    if path == "/api/models/status" and method == "GET":
        return {"models": [camel(asdict(item)) for item in ctx.model_store.status_all()]}
    if path == "/api/models/download" and method == "POST":
        return {"ok": True, "model": camel(asdict(ctx.model_store.download(str(body["id"]))))}
    if path == "/api/assets" and method == "GET":
        with ctx.lock, AssetStore(ctx.db_path) as store:
            return {"assets": [ctx.asset_json(item) for item in store.list_assets()]}
    if path == "/api/assets/import" and method == "POST":
        if "imageBase64" in body:
            encoded = str(body["imageBase64"]).split(",", 1)[-1]
            data = base64.b64decode(encoded, validate=True)
        else:
            data = Path(str(body["path"])).expanduser().read_bytes()
        return {"asset": ctx.import_bytes(data)}
    if len(parts) in (3, 4) and parts[:2] == ["api", "assets"]:
        sha = validate_sha(parts[2])
        if len(parts) == 4 and parts[3] == "image" and method == "GET":
            asset = ctx.asset(sha)
            return (ctx.image_path(sha).read_bytes(), asset.mime_type)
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
    if path == "/api/prompts" and method in {"GET", "POST"}:
        with ctx.lock, PromptStore(ctx.db_path) as store:
            return {"works": store.list()} if method == "GET" else {"work": store.save(body)}
    if path == "/api/prompts/push-comfyui" and method == "POST":
        return runtime_bridge.push_prompt(
            str(body["instanceUrl"]), str(body.get("positive", "")), str(body.get("negative", "")), body.get("title")
        )
    if len(parts) == 3 and parts[:2] == ["api", "prompts"] and method == "DELETE":
        with ctx.lock, PromptStore(ctx.db_path) as store:
            store.delete(parts[2])
        return {"ok": True}
    if path == "/api/instances" and method == "GET":
        return {"instances": runtime_bridge.instances()}
    if path == "/api/workflows/run" and method == "POST":
        return ctx.run(body)
    if path == "/api/runs" and method == "GET":
        with ctx.lock, AssetStore(ctx.db_path) as store:
            return {"runs": [ctx.run_json(item) for item in store.list_runs()]}
    raise NotImplementedError("Route not found")
