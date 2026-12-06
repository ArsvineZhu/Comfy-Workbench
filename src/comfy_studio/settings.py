"""Definitions and persistence for portable Workbench preferences."""

from __future__ import annotations

import json
import threading
from collections.abc import Mapping
from functools import cache
from importlib.resources import files
from pathlib import Path
from typing import NotRequired, TypedDict, cast

from comfy_studio.paths import atomic_write_json


class SettingDefinition(TypedDict):
    default: str
    choices: NotRequired[dict[str, bool]]


@cache
def settings_schema() -> dict[str, dict[str, SettingDefinition]]:
    raw = files("comfy_studio").joinpath("settings.json").read_text(encoding="utf-8")
    return cast(dict[str, dict[str, SettingDefinition]], json.loads(raw))


def _normalize(value: object, setting: SettingDefinition) -> str | None:
    if not isinstance(value, str):
        return None
    value = value.strip()
    choices = setting.get("choices")
    if choices is not None:
        return value if value in choices else None
    return value if value or setting["default"] == "" else None


class WorkbenchSettings:
    """Cache a portable preference file and merge writes across daemon processes."""

    def __init__(self, path: Path) -> None:
        from filelock import FileLock

        self._path = path
        self._lock = threading.Lock()
        self._file_lock = FileLock(path.with_suffix(".lock"), timeout=3, preserve_lock_file=True)
        self._definitions = {key: spec for group in settings_schema().values() for key, spec in group.items()}
        self._defaults = {key: spec["default"] for key, spec in self._definitions.items()}
        self._current = self._defaults
        self._stamp: tuple[int, int, int] | None = None

    def _disk_stamp(self) -> tuple[int, int, int] | None:
        try:
            stat = self._path.stat()
            return stat.st_mtime_ns, stat.st_size, stat.st_ino
        except OSError:
            return None

    def _refresh(self) -> None:
        stamp = self._disk_stamp()
        if stamp == self._stamp:
            return
        current = self._defaults.copy()
        try:
            raw: object = json.loads(self._path.read_text(encoding="utf-8")) if stamp is not None else None
        except (OSError, ValueError):
            raw = None
        if isinstance(raw, dict):
            data = cast(dict[str, object], raw)
            for key, definition in self._definitions.items():
                if (value := _normalize(data.get(key), definition)) is not None:
                    current[key] = value
        self._current = current
        self._stamp = stamp

    def snapshot(self) -> dict[str, str]:
        with self._lock:
            if self._disk_stamp() != self._stamp:
                with self._file_lock:
                    self._refresh()
            return self._current.copy()

    def update(self, patch: Mapping[str, object]) -> dict[str, str]:
        with self._lock, self._file_lock:
            self._refresh()
            current = self._current.copy()
            for key, value in patch.items():
                if (definition := self._definitions.get(key)) is None:
                    continue
                normalized = _normalize(value, definition)
                if normalized is None:
                    raise ValueError(f"Invalid setting {key}={value}")
                current[key] = normalized
            if current != self._current:
                atomic_write_json(self._path, current, indent=2)
                self._current = current
                self._stamp = self._disk_stamp()
            return current.copy()
