"""Shared path resolution, local.toml lookup, path containment, and atomic file I/O."""

from __future__ import annotations

import json
import os
import sys
from collections.abc import Generator
from contextlib import contextmanager
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import IO, cast

from comfy_kit.manifest import find_repo_root, load_local_overrides, local_runtime_endpoint


def find_studio_repo_root() -> Path:
    """Locate the repository root containing `manifest.toml`."""
    return _find_studio_repo_root(os.environ.get("COMFY_KIT_HOME"))


@lru_cache(maxsize=4)
def _find_studio_repo_root(_home: str | None) -> Path:
    return find_repo_root(start=Path(__file__).parent)


def studio_repo_root() -> Path | None:
    try:
        return find_studio_repo_root()
    except FileNotFoundError:
        return None


def _studio_overrides(repo_root: Path | None) -> tuple[dict[str, object], Path | None]:
    try:
        return load_local_overrides(repo_root)
    except (OSError, ValueError):
        return {}, None


def default_data_dir() -> Path:
    """Resolve the portable Comfy Workbench `studio_data` directory."""
    if override := os.environ.get("COMFY_STUDIO_DATA_DIR", "").strip():
        return Path(override).expanduser().resolve()

    repo_root = studio_repo_root()
    overrides, toml_path = _studio_overrides(repo_root)
    studio = overrides.get("studio")
    if isinstance(studio, dict) and toml_path is not None:
        raw_dir = cast(dict[str, object], studio).get("data_dir")
        if isinstance(raw_dir, str) and raw_dir.strip():
            candidate = Path(raw_dir.strip()).expanduser()
            return (candidate if candidate.is_absolute() else (toml_path.parent / candidate)).resolve()

    if repo_root is not None:
        return (repo_root / "studio_data").resolve()

    if getattr(sys, "frozen", False):
        return (Path(sys.executable).resolve().parent / "studio_data").resolve()
    return (Path.cwd() / "studio_data").resolve()


@dataclass(frozen=True, slots=True)
class LocalRuntime:
    comfy_root: Path | None
    ports: tuple[int, ...]

    @property
    def existing_root(self) -> Path | None:
        return self.comfy_root if self.comfy_root is not None and self.comfy_root.is_dir() else None


def resolve_studio_runtime() -> LocalRuntime:
    repo_root = studio_repo_root()
    overrides, source = _studio_overrides(repo_root)
    try:
        root, port = local_runtime_endpoint(repo_root, overrides, source)
    except (OSError, ValueError):
        root, port = None, None
    defaults = (8188, 8189)
    ports = (port, *defaults) if port is not None and port not in defaults else defaults
    return LocalRuntime(root, ports)


def resolve_color_profile_dirs(data_dir: Path | None = None, comfy_root: Path | None = None) -> list[Path]:
    """Return runtime directories storing CIELAB calibration profiles (never repository source trees)."""
    base_data = (data_dir if data_dir is not None else default_data_dir()).expanduser().resolve()
    dirs: list[Path] = [base_data / "color_profiles"]
    if comfy_root is not None:
        dirs.append(comfy_root.resolve() / "models" / "color_profiles")
    return dirs


@contextmanager
def atomic_output(path: Path) -> Generator[IO[bytes]]:
    """Replace `path` only after its new contents are complete."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp: Path | None = None
    try:
        with NamedTemporaryFile(mode="wb", prefix=f".{path.name}.", dir=path.parent, delete=False) as stream:
            tmp = Path(stream.name)
            yield stream.file
        os.replace(tmp, path)
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)


def atomic_write_bytes(path: Path, data: bytes) -> None:
    with atomic_output(path) as stream:
        _ = stream.write(data)


def atomic_write_text(path: Path, text: str) -> None:
    """Atomically write UTF-8 LF text to `path`."""
    atomic_write_bytes(path, text.replace("\r\n", "\n").encode("utf-8"))


def atomic_write_json(path: Path, payload: object, *, indent: int | None = None) -> None:
    """Atomically write JSON with UTF-8 encoding and trailing newline."""
    dumped = json.dumps(payload, ensure_ascii=False, indent=indent) + "\n"
    atomic_write_text(path, dumped)


def safe_rel_path(raw_path: str, *, root: Path | None = None) -> tuple[str, Path | None]:
    """Normalize a relative POSIX path and verify strict containment under `root` when provided."""
    stripped = raw_path.strip().replace("\\", "/")
    if (
        not stripped
        or stripped.startswith("/")
        or "\x00" in stripped
        or Path(stripped).is_absolute()
        or ".." in Path(stripped).parts
    ):
        raise ValueError("Invalid relative path")
    norm = stripped
    while norm.startswith("./"):
        norm = norm[2:]
    if not norm or ".." in Path(norm).parts:
        raise ValueError("Invalid relative path")
    if root is None:
        return norm, None
    resolved_root = root.resolve()
    candidate = (resolved_root / norm).resolve()
    if candidate == resolved_root or not candidate.is_relative_to(resolved_root):
        raise ValueError("Relative path escapes allowed directory")
    return norm, candidate
