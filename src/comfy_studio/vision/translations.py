"""Danbooru tag Chinese annotation and semantic group batch translation backed by compact-v1 tags."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import cast

from comfy_studio.tags import SENSITIVE_RATINGS, load_compact_tags, normalize_under_tag

from .tag_classifier import classify_tag_group, is_nsfw_tag


@dataclass(frozen=True, slots=True)
class TagAnnotation:
    chinese: str
    is_nsfw: bool


class TagTranslator:
    def __init__(
        self,
        entries: dict[str, tuple[str, str]],
        categories: dict[str, str] | None = None,
    ) -> None:
        self._lookup: dict[str, tuple[str, str]] = {normalize_under_tag(tag): value for tag, value in entries.items()}
        self._category_by_norm: dict[str, str] = (
            {normalize_under_tag(tag): cat.casefold() for tag, cat in categories.items()} if categories else {}
        )

    @classmethod
    def load(cls, *, compact_tags_path: Path | None = None) -> TagTranslator:
        if compact_tags_path is None:
            return cls({}, {})
        dataset = load_compact_tags(compact_tags_path)
        entries: dict[str, tuple[str, str]] = {}
        categories: dict[str, str] = {}
        for row in dataset.rows:
            norm = normalize_under_tag(row.canonical)
            entries[norm] = (row.translation, row.canonical)
            cat_fold = row.category.casefold()
            categories.setdefault(norm, cat_fold)
            for alias in row.aliases:
                alias_norm = normalize_under_tag(alias)
                if alias_norm:
                    entries.setdefault(alias_norm, (row.translation, row.canonical))
                    categories.setdefault(alias_norm, cat_fold)
        return cls(entries, categories)

    def annotate(self, category: str, tag: str) -> TagAnnotation:
        norm = normalize_under_tag(tag)
        chinese, canonical = self._lookup.get(norm, ("", ""))
        cat_fold = category.casefold()
        is_nsfw = (cat_fold == "rating" and tag.strip().casefold() in SENSITIVE_RATINGS) or (
            cat_fold == "general" and is_nsfw_tag(tag, canonical)
        )
        return TagAnnotation(chinese, is_nsfw)

    def translate_batch(self, raw_tags: object) -> dict[str, dict[str, object]]:
        if not isinstance(raw_tags, list):
            raise ValueError("tags must be a list of strings")
        out: dict[str, dict[str, object]] = {}
        for item in cast(list[object], raw_tags):
            text = str(item).strip()
            if not text or text in out:
                continue
            category = "rating" if text.startswith("rating:") else "general"
            ann = self.annotate(category, text)
            group_cat = self._category_by_norm.get(normalize_under_tag(text), category)
            group = classify_tag_group(text, is_nsfw=ann.is_nsfw, category=group_cat, chinese=ann.chinese)
            out[text] = {"chinese": ann.chinese, "isNsfw": ann.is_nsfw, "group": group}
        return out
