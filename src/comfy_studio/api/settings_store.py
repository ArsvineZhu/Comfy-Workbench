"""Portable Comfy Workbench runtime settings persistence and environment summary."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, cast

from comfy_kit.manifest import find_repo_root
from comfy_studio.paths import atomic_write_json

DEFAULT_SETTINGS: dict[str, str] = {
    "computeTarget": "cloud",
    "visionCompute": "auto",
    "defaultGpu": "L4",
    "defaultStageProfile": "cunnylite",
    "locale": "zh-CN",
    "appearance": "dark",
    "palette": "graphite",
    "accent": "blue",
    "uiFont": "system",
    "uiFontCustom": "",
    "monoFont": "system",
    "monoFontCustom": "",
    "uiFontSize": "normal",
    "monoFontSize": "12",
    "tagFont": "ui",
    "tagFontCustom": "",
    "tagFontSize": "11",
    "showTagTranslations": "on",
}

_ALLOW_EMPTY = {"uiFontCustom", "monoFontCustom", "tagFontCustom"}

_ALLOWED: dict[str, set[str]] = {
    "computeTarget": {"cloud", "local"},
    "visionCompute": {"auto", "cloud", "local"},
    "defaultGpu": {"L4", "A100", "T4"},
    "locale": {"zh-CN", "en-US"},
    "appearance": {"dark", "light", "system"},
    "palette": {"graphite", "slate", "warm", "oled"},
    "accent": {"blue", "indigo", "emerald", "amber", "rose"},
    "uiFont": {"system", "inter", "noto", "serif", "custom"},
    "monoFont": {"system", "jetbrains", "cascadia", "fira", "sarasa", "custom"},
    "uiFontSize": {"compact", "normal", "comfortable"},
    "monoFontSize": {"11", "12", "13", "14"},
    "tagFont": {"ui", "mono", "inter", "jetbrains", "cascadia", "fira", "sarasa", "custom"},
    "tagFontSize": {"10", "11", "12", "13", "14"},
    "showTagTranslations": {"on", "off"},
}


def read_settings(settings_path: Path) -> dict[str, str]:
    result = dict(DEFAULT_SETTINGS)
    if settings_path.is_file():
        try:
            loaded: object = json.loads(settings_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                for key in DEFAULT_SETTINGS:
                    val = cast(dict[str, object], loaded).get(key)
                    if isinstance(val, str) and (val or key in _ALLOW_EMPTY):
                        result[key] = val
        except (OSError, ValueError):
            pass
    return result


def write_settings(settings_path: Path, patch: dict[str, Any]) -> dict[str, str]:
    current = read_settings(settings_path)
    for key, value in patch.items():
        if key not in DEFAULT_SETTINGS:
            continue
        val_str = ("" if value is None else str(value)).strip()
        if key in _ALLOWED and val_str not in _ALLOWED[key]:
            raise ValueError(f"Invalid setting {key}={val_str}")
        if val_str or key in _ALLOW_EMPTY:
            current[key] = val_str
    atomic_write_json(settings_path, current, indent=2)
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
