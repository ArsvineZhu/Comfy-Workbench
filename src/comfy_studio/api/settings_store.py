"""Portable ComfyStudio runtime settings persistence and environment summary."""

from __future__ import annotations

import json
import os
import threading
import tomllib
from pathlib import Path
from typing import Any, cast

from comfy_kit.manifest import find_repo_root
from comfy_kit.types import as_opt_table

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
    tmp = settings_path.with_name(f".settings.tmp.{os.getpid()}.{threading.get_ident()}")
    tmp.write_text(json.dumps(current, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, settings_path)
    return current


def resolve_nsfw_csv(models_dir: Path) -> Path | None:
    local_csv = models_dir / "pixai-tagger-v1.0" / "tags_enhanced.csv"
    if local_csv.is_file():
        return local_csv
    try:
        env_local = os.environ.get("COMFY_KIT_LOCAL")
        local_toml = Path(env_local).expanduser() if env_local else find_repo_root() / "local.toml"
        if not local_toml.is_file():
            return None
        config = tomllib.loads(local_toml.read_text(encoding="utf-8"))
        local_section = as_opt_table(config.get("local"))
        raw_root = local_section.get("comfy_root") if local_section else None
        if not isinstance(raw_root, str) or not raw_root.strip():
            return None
        root_path = Path(raw_root).expanduser()
        if not root_path.is_absolute():
            root_path = local_toml.resolve().parent / root_path
        rel = Path("user/prompt-ide/integrations/semantic/data/origin_database/tags_enhanced.csv")
        candidate = root_path / rel
        return candidate if candidate.is_file() else None
    except (OSError, ValueError, TypeError, tomllib.TOMLDecodeError):
        return None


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
