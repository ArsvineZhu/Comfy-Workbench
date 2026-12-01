"""Runtime AX access mode and persisted auto-redaction policy store."""

from __future__ import annotations

import json
import logging
from collections.abc import Callable
from pathlib import Path
from threading import RLock
from typing import Literal, cast

from .._types import JsonObject, is_json_dict, is_object_list
from ..storage import atomic_write_json
from .nsfw_catalog import NsfwCatalog, load_nsfw_catalog

type AxAccessMode = Literal["off", "restricted", "full-access"]
VALID_ACCESS_MODES: frozenset[str] = frozenset({"off", "restricted", "full-access"})
LOGGER = logging.getLogger(__name__)


def parse_access_mode(value: object) -> AxAccessMode | None:
    if isinstance(value, str) and value in VALID_ACCESS_MODES:
        return cast(AxAccessMode, value)
    return None


class AxPolicyStore:
    """Tracks volatile access mode in memory and persists redaction rules atomically."""

    def __init__(self, data_root: Callable[[], Path]) -> None:
        self._data_root = data_root
        self._lock = RLock()
        self._access_mode: AxAccessMode = "off"
        self._patterns: list[str] = []
        self._redact_model_triggers = False
        self._loaded_path: Path | None = None

    def _policy_path(self) -> Path:
        return self._data_root() / "ax-policy.json"

    def _ensure_loaded(self) -> None:
        path = self._policy_path()
        if self._loaded_path == path:
            return
        patterns: list[str] = []
        redact_triggers = False
        if path.is_file():
            try:
                raw: object = json.loads(path.read_text(encoding="utf-8"))
                if is_json_dict(raw):
                    raw_patterns = raw.get("autoRedactPatterns")
                    if is_object_list(raw_patterns):
                        patterns = [
                            entry.strip()
                            for entry in raw_patterns
                            if isinstance(entry, str) and entry.strip()
                        ]
                    redact_triggers = bool(raw.get("redactModelTriggers", False))
            except (OSError, ValueError) as exc:
                LOGGER.warning("Ignoring unreadable AX policy file %s: %s", path, exc)
                patterns = []
                redact_triggers = False
        self._patterns = patterns
        self._redact_model_triggers = redact_triggers
        self._loaded_path = path

    def _save_locked(self) -> None:
        path = self._policy_path()
        payload: JsonObject = {
            "autoRedactPatterns": list(self._patterns),
            "redactModelTriggers": self._redact_model_triggers,
        }
        atomic_write_json(path, payload, indent=2)
        self._loaded_path = path

    @property
    def access_mode(self) -> AxAccessMode:
        with self._lock:
            return self._access_mode

    def set_runtime_mode(self, mode: AxAccessMode) -> AxAccessMode:
        with self._lock:
            self._access_mode = mode
            return self._access_mode

    def patterns(self) -> list[str]:
        with self._lock:
            self._ensure_loaded()
            return list(self._patterns)

    def redact_model_triggers(self) -> bool:
        with self._lock:
            self._ensure_loaded()
            return self._redact_model_triggers

    def update_rules(self, patterns: list[str], redact_model_triggers: bool) -> None:
        cleaned = [entry.strip() for entry in patterns if entry.strip()]
        with self._lock:
            self._ensure_loaded()
            self._patterns = cleaned
            self._redact_model_triggers = bool(redact_model_triggers)
            self._save_locked()

    def nsfw_catalog(self) -> NsfwCatalog:
        return load_nsfw_catalog(self._data_root())

    def public_status(self) -> JsonObject:
        with self._lock:
            self._ensure_loaded()
            mode = self._access_mode
            pattern_count = len(self._patterns)
            redact_triggers = self._redact_model_triggers
        full_access = mode == "full-access"
        return {
            "enabled": mode != "off",
            "accessMode": mode,
            "imageAccess": full_access,
            "redaction": {
                "enabled": not full_access,
                "alwaysRedactNsfw": True,
                "patternCount": pattern_count,
                "redactModelTriggers": redact_triggers,
                "nsfwCatalog": self.nsfw_catalog().public_summary(),
            },
        }

    def browser_welcome(self) -> JsonObject:
        with self._lock:
            self._ensure_loaded()
            mode = self._access_mode
            patterns = list(self._patterns)
            redact_triggers = self._redact_model_triggers
        return {
            "type": "welcome",
            "accessMode": mode,
            "autoRedactPatterns": patterns,
            "redactModelTriggers": redact_triggers,
            "nsfwCatalog": self.nsfw_catalog().to_wire_payload(),
        }
