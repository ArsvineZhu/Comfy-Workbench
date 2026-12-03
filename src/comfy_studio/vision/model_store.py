from __future__ import annotations

import hashlib
import os
import sys
import tempfile
import tomllib
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import cast

from comfy_kit.manifest import find_repo_root


def _studio_dir_from_local_toml(local_toml: Path) -> Path | None:
    if not local_toml.is_file():
        return None
    try:
        raw = tomllib.loads(local_toml.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError):
        return None
    studio = raw.get("studio")
    if not isinstance(studio, dict):
        return None
    raw_dir = cast(dict[str, object], studio).get("data_dir")
    if not isinstance(raw_dir, str) or not raw_dir.strip():
        return None
    candidate = Path(raw_dir.strip()).expanduser()
    return (candidate if candidate.is_absolute() else (local_toml.resolve().parent / candidate)).resolve()


def default_data_dir() -> Path:
    if override := os.environ.get("COMFY_STUDIO_DATA_DIR", "").strip():
        return Path(override).expanduser().resolve()

    local_toml_env = os.environ.get("COMFY_KIT_LOCAL", "").strip()
    if local_toml_env and (resolved := _studio_dir_from_local_toml(Path(local_toml_env).expanduser().resolve())):
        return resolved

    try:
        repo_root = find_repo_root()
    except FileNotFoundError:
        repo_root = None

    if repo_root is not None:
        if not local_toml_env and (resolved := _studio_dir_from_local_toml(repo_root / "local.toml")):
            return resolved
        return (repo_root / "studio_data").resolve()

    if getattr(sys, "frozen", False):
        return (Path(sys.executable).resolve().parent / "studio_data").resolve()
    return (Path.cwd() / "studio_data").resolve()


@dataclass(frozen=True, slots=True)
class ModelSpec:
    id: str
    name: str
    rel_path: str
    url: str
    expected_bytes: int | None
    sha256: str | None


@dataclass(frozen=True, slots=True)
class ModelStatus:
    id: str
    name: str
    installed: bool
    path: Path
    size_bytes: int
    expected_bytes: int | None


_MODEL_SPECS = {
    "pixai_onnx": ModelSpec(
        "pixai_onnx",
        "PixAI Tagger",
        "pixai-tagger-v1.0/model_fp16.onnx",
        "https://huggingface.co/Mexes/pixai-tagger-v1.0-onnx-fp32-fp16-int8/resolve/"
        "0800778563144a0e6fdf41ddadd84aae3cb0dbcf/model_fp16.onnx?download=true",
        992_916_002,
        "CD668E6760BB58EC400CE1B0286E5C9133F83B543CAAC6A378406B7D56F8C303",
    ),
    "pixai_config": ModelSpec(
        "pixai_config",
        "PixAI Tagger Configuration",
        "pixai-tagger-v1.0/config.json",
        "https://huggingface.co/pixai-labs/pixai-tagger-v1.0/resolve/main/config.json",
        None,
        None,
    ),
    "tag_translations": ModelSpec(
        "tag_translations", "Tag Translations", "pixai-tagger-v1.0/tag-translations.json", "", None, None
    ),
    "u2net": ModelSpec(
        "u2net",
        "U2Net",
        "u2net/u2net.onnx",
        "https://huggingface.co/skillsafe-ai/u2net/resolve/main/u2net.onnx",
        None,
        "8D10D2F3BB75AE3B6D527C77944FC5E7DCD94B29809D47A739A7A728A912B491",
    ),
}


def vision_model_specs_payload() -> dict[str, list[str | None]]:
    """Return remote-downloadable `(rel_path, url, sha256)` specs for cloud vision workers."""
    return {
        model_id: [spec.rel_path, spec.url, spec.sha256.lower() if spec.sha256 else None]
        for model_id in ("pixai_onnx", "pixai_config", "u2net")
        for spec in (_MODEL_SPECS[model_id],)
    }


class StudioModelStore:
    def __init__(self, data_dir: Path | None = None) -> None:
        self.models_dir = (data_dir if data_dir is not None else default_data_dir()) / "models"

    def status(self, model_id: str) -> ModelStatus:
        spec = _MODEL_SPECS[model_id]
        path = self.models_dir / spec.rel_path
        exists = path.is_file()
        size = path.stat().st_size if exists else 0
        installed = exists and (spec.expected_bytes is None or size == spec.expected_bytes)
        return ModelStatus(spec.id, spec.name, installed, path, size, spec.expected_bytes)

    def status_all(self) -> list[ModelStatus]:
        return [self.status(model_id) for model_id in _MODEL_SPECS]

    def resolve_path(self, model_id: str) -> Path:
        status = self.status(model_id)
        if not status.installed:
            raise FileNotFoundError(f"{status.name} is not installed at {status.path}.")
        return status.path

    def download(self, model_id: str) -> ModelStatus:
        spec = _MODEL_SPECS[model_id]
        status = self.status(model_id)
        if not spec.url:
            if status.installed:
                return status
            raise ValueError(f"{spec.name} has no download URL; supply the file at {status.path}.")

        status.path.parent.mkdir(parents=True, exist_ok=True)
        temporary: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                dir=status.path.parent, prefix=f".{status.path.name}.", suffix=".part", delete=False
            ) as target:
                temporary = Path(target.name)
                digest = hashlib.sha256()
                size = 0
                with urllib.request.urlopen(spec.url, timeout=1200) as source:
                    while chunk := source.read(1024 * 1024):
                        target.write(chunk)
                        digest.update(chunk)
                        size += len(chunk)
            if spec.expected_bytes is not None and size != spec.expected_bytes:
                raise ValueError(f"{spec.name} download has {size} bytes; expected {spec.expected_bytes}.")
            if spec.sha256 is not None and digest.hexdigest().casefold() != spec.sha256.casefold():
                raise ValueError(f"{spec.name} download failed SHA-256 verification.")
            os.replace(temporary, status.path)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
        return self.status(model_id)
