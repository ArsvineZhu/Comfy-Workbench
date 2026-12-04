"""Per-project customizable quick-tag category parsing, normalization, and TOML serialization."""

from __future__ import annotations

import json
import re
from collections.abc import Sequence
from dataclasses import dataclass
from typing import cast

_WHITESPACE_RE = re.compile(r"\s+")
_KAOMOJI_RE = re.compile(
    r"^(?:[a-z0-9^<>+=\-@*;:'\".,/|\\!?~`]_+[a-z0-9^<>+=\-@*;:'\".,/|\\!?~`]"
    r"|[:;=8xX]['\"\-]?[)D(\[\]pPoO3/\\|*])$"
)
_MAX_GROUPS = 24
_MAX_GROUP_NAME_LEN = 64
_MAX_TAGS_PER_GROUP = 100


@dataclass(frozen=True, slots=True)
class QuickTagGroup:
    name: str
    tags: tuple[str, ...]


def _normalize_quick_tag(raw: str) -> str:
    cleaned = _WHITESPACE_RE.sub(" ", raw.strip().lower())
    if not cleaned or _KAOMOJI_RE.fullmatch(cleaned):
        return cleaned
    if "_" in cleaned and any(ch.isalpha() for ch in cleaned):
        return _WHITESPACE_RE.sub(" ", cleaned.replace("_", " ")).strip()
    return cleaned


def parse_quick_tag_groups(raw: object, *, strict: bool = True) -> tuple[QuickTagGroup, ...] | None:
    """Validate and normalize per-project quick-tag categories (`None` preserves default template)."""
    if raw is None:
        return None
    if not isinstance(raw, list):
        if strict:
            raise ValueError("quickTagGroups must be a list of category objects or null")
        return None
    raw_list = cast(list[object], raw)
    if strict and len(raw_list) > _MAX_GROUPS:
        raise ValueError(f"quickTagGroups supports at most {_MAX_GROUPS} categories")

    groups: list[QuickTagGroup] = []
    seen_names: set[str] = set()
    for entry in raw_list[:_MAX_GROUPS]:
        if not isinstance(entry, dict):
            if strict:
                raise ValueError("quickTagGroups items must be objects with name and tags")
            continue
        entry_map = cast(dict[object, object], entry)
        raw_name = entry_map.get("name")
        if not isinstance(raw_name, str) or not raw_name.strip():
            if strict:
                raise ValueError("Quick tag category name must be a non-empty string")
            continue
        name = _WHITESPACE_RE.sub(" ", raw_name.strip())
        if len(name) > _MAX_GROUP_NAME_LEN:
            if strict:
                raise ValueError(f"Quick tag category name exceeds {_MAX_GROUP_NAME_LEN} chars")
            name = name[:_MAX_GROUP_NAME_LEN].strip()
        folded_name = name.casefold()
        if folded_name in seen_names:
            if strict:
                raise ValueError(f"Duplicate quick tag category: {name}")
            continue
        seen_names.add(folded_name)

        raw_tags = entry_map.get("tags", [])
        if not isinstance(raw_tags, list):
            if strict:
                raise ValueError(f"Quick tag category '{name}' tags must be a list of strings")
            continue
        raw_tag_list = cast(list[object], raw_tags)
        if strict and len(raw_tag_list) > _MAX_TAGS_PER_GROUP:
            raise ValueError(f"Quick tag category '{name}' supports at most {_MAX_TAGS_PER_GROUP} tags")

        tags: list[str] = []
        seen_tags: set[str] = set()
        for item in raw_tag_list[:_MAX_TAGS_PER_GROUP]:
            if not isinstance(item, str):
                if strict:
                    raise ValueError(f"Quick tag category '{name}' tags must be strings")
                continue
            tag = _normalize_quick_tag(item)
            if tag and tag not in seen_tags:
                seen_tags.add(tag)
                tags.append(tag)
        groups.append(QuickTagGroup(name=name, tags=tuple(tags)))
    return tuple(groups)


def serialize_quick_tag_groups(groups: Sequence[QuickTagGroup] | None) -> list[dict[str, object]] | None:
    if groups is None:
        return None
    return [{"name": g.name, "tags": list(g.tags)} for g in groups]


def format_quick_tag_groups_toml(groups: Sequence[QuickTagGroup]) -> str:
    """Format `quick_tag_groups` as a single-line TOML inline-table array for `project.toml`."""
    entries = [
        f"{{name = {json.dumps(g.name, ensure_ascii=False)}, tags = {json.dumps(list(g.tags), ensure_ascii=False)}}}"
        for g in groups
    ]
    return "[" + ", ".join(entries) + "]"
