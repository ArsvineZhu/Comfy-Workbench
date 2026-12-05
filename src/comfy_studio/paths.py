"""Shared path resolution, local.toml lookup, path containment, and atomic file I/O."""

from __future__ import annotations

import json
import os
import sys
import threading
import tomllib
from pathlib import Path
from typing import cast


def find_studio_repo_root() -> Path:
    """Locate the repository root containing `manifest.toml`."""
    here = Path(__file__).resolve()
    for parent in here.parents:
        if (parent / "manifest.toml").is_file():
            return parent
    raise FileNotFoundError("Could not locate repository root containing manifest.toml")


def resolve_local_toml_path() -> Path | None:
    """Return the active `local.toml` path from `COMFY_KIT_LOCAL` or repo root if present."""
    env_local = os.environ.get("COMFY_KIT_LOCAL", "").strip()
    if env_local:
        candidate = Path(env_local).expanduser().resolve()
        return candidate if candidate.is_file() else None
    try:
        candidate = (find_studio_repo_root() / "local.toml").resolve()
    except FileNotFoundError:
        return None
    return candidate if candidate.is_file() else None


def resolve_local_toml_section(section: str) -> tuple[dict[str, object], Path] | None:
    """Read one top-level table from `local.toml`, returning `(table, toml_path)` or `None`."""
    toml_path = resolve_local_toml_path()
    if toml_path is None:
        return None
    try:
        parsed = tomllib.loads(toml_path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError):
        return None
    raw_section = parsed.get(section)
    if not isinstance(raw_section, dict):
        return None
    return {str(k): v for k, v in cast(dict[object, object], raw_section).items()}, toml_path


def default_data_dir() -> Path:
    """Resolve the portable Comfy Workbench `studio_data` directory."""
    if override := os.environ.get("COMFY_STUDIO_DATA_DIR", "").strip():
        return Path(override).expanduser().resolve()

    studio_cfg = resolve_local_toml_section("studio")
    if studio_cfg is not None:
        table, toml_path = studio_cfg
        raw_dir = table.get("data_dir")
        if isinstance(raw_dir, str) and raw_dir.strip():
            candidate = Path(raw_dir.strip()).expanduser()
            return (candidate if candidate.is_absolute() else (toml_path.parent / candidate)).resolve()

    try:
        return (find_studio_repo_root() / "studio_data").resolve()
    except FileNotFoundError:
        pass

    if getattr(sys, "frozen", False):
        return (Path(sys.executable).resolve().parent / "studio_data").resolve()
    return (Path.cwd() / "studio_data").resolve()


def resolve_local_comfy_root() -> Path | None:
    """Resolve the local ComfyUI installation directory from `local.toml`."""
    local_cfg = resolve_local_toml_section("local")
    if local_cfg is None:
        return None
    table, toml_path = local_cfg
    raw_root = table.get("comfy_root")
    if not isinstance(raw_root, str) or not raw_root.strip():
        return None
    candidate = Path(raw_root.strip()).expanduser()
    resolved = candidate.resolve() if candidate.is_absolute() else (toml_path.parent / candidate).resolve()
    return resolved if resolved.is_dir() else None


def resolve_local_ports() -> list[int]:
    """Return loopback ComfyUI probe ports prioritizing `[local].port` from `local.toml`."""
    ports = [8188, 8189]
    local_cfg = resolve_local_toml_section("local")
    if local_cfg is not None:
        table, _ = local_cfg
        port = table.get("port")
        if type(port) is int and 0 < port < 65536 and port not in ports:
            ports.insert(0, port)
    return ports


def resolve_color_profile_dirs(data_dir: Path | None = None, comfy_root: Path | None = None) -> list[Path]:
    """Return runtime directories storing CIELAB calibration profiles (never repository source trees)."""
    base_data = (data_dir if data_dir is not None else default_data_dir()).expanduser().resolve()
    dirs: list[Path] = [base_data / "color_profiles"]
    if comfy_root is not None:
        dirs.append(comfy_root.resolve() / "models" / "color_profiles")
    return dirs


def atomic_write_bytes(path: Path, data: bytes) -> None:
    """Atomically write bytes to `path` via a PID/TID-scoped temporary file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}.{threading.get_ident()}")
    try:
        tmp.write_bytes(data)
        os.replace(tmp, path)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise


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
