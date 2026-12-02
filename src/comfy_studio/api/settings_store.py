"""Portable ComfyStudio runtime settings persistence and environment summary."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, cast

from comfy_kit.manifest import find_repo_root

DEFAULT_SETTINGS: dict[str, str] = {
    "computeTarget": "cloud",
    "visionCompute": "auto",
    "defaultGpu": "L4",
    "defaultStageProfile": "cunnylite",
}

_ALLOWED: dict[str, set[str]] = {
    "computeTarget": {"cloud", "local"},
    "visionCompute": {"auto", "cloud", "local"},
    "defaultGpu": {"L4", "A100", "T4"},
}


def read_settings(settings_path: Path) -> dict[str, str]:
    result = dict(DEFAULT_SETTINGS)
    if settings_path.is_file():
        try:
            loaded: object = json.loads(settings_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                for key in DEFAULT_SETTINGS:
                    val = cast(dict[str, object], loaded).get(key)
                    if isinstance(val, str) and val:
                        result[key] = val
        except (OSError, ValueError):
            pass
    return result


def write_settings(settings_path: Path, patch: dict[str, Any]) -> dict[str, str]:
    current = read_settings(settings_path)
    for key, value in patch.items():
        if key not in DEFAULT_SETTINGS:
            continue
        val_str = str(value).strip()
        if key in _ALLOWED and val_str not in _ALLOWED[key]:
            raise ValueError(f"Invalid setting {key}={val_str}")
        if val_str:
            current[key] = val_str
    tmp = settings_path.with_name(f".settings.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(current, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, settings_path)
    return current


def build_system_info(data_dir: Path, blob_dir: Path, settings_path: Path) -> dict[str, Any]:
    try:
        repo_root = str(find_repo_root())
    except FileNotFoundError:
        repo_root = ""
    return {
        "dataDir": str(data_dir),
        "repoRoot": repo_root,
        "loraProjectsDir": str((data_dir / "lora_projects").resolve()),
        "blobsDir": str(blob_dir.resolve()),
        "settings": read_settings(settings_path),
    }
