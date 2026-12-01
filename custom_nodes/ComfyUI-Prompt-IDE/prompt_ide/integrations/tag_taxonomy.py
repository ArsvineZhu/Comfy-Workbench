"""Shared Danbooru tag category definitions and CSV category parser."""

from __future__ import annotations

from typing import Literal

type TagCategory = Literal["General", "Artist", "Copyright", "Character", "Meta", "Unknown"]

QUERY_CATEGORIES: tuple[str, ...] = ("General", "Character", "Copyright", "Artist", "Meta")

CATEGORY_MAP: dict[str, TagCategory] = {
    "0": "General",
    "general": "General",
    "通用": "General",
    "1": "Artist",
    "artist": "Artist",
    "画师": "Artist",
    "3": "Copyright",
    "copyright": "Copyright",
    "作品": "Copyright",
    "版权": "Copyright",
    "4": "Character",
    "character": "Character",
    "角色": "Character",
    "5": "Meta",
    "meta": "Meta",
    "元标签": "Meta",
    "unknown": "Unknown",
}


def parse_tag_category(value: str) -> TagCategory | None:
    return CATEGORY_MAP.get(value.strip().casefold())
