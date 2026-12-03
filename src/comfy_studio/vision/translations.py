from __future__ import annotations

import csv
import io
import json
from dataclasses import dataclass
from pathlib import Path
from typing import cast


@dataclass(frozen=True, slots=True)
class TagAnnotation:
    chinese: str
    is_nsfw: bool


@dataclass(frozen=True, slots=True)
class TagSearchHit:
    tag: str
    chinese: str
    is_nsfw: bool


def _normalize(tag: str) -> str:
    return "_".join(tag.replace("_", " ").casefold().split())


class TagTranslator:
    def __init__(self, entries: dict[str, tuple[str, str]], nsfw: set[str]) -> None:
        self._entries = entries
        self._lookup = {_normalize(tag): value for tag, value in entries.items()}
        self._nsfw = nsfw

    @classmethod
    def load(cls, translations_path: Path | None, *, nsfw_csv_path: Path | None = None) -> TagTranslator:
        entries: dict[str, tuple[str, str]] = {}
        if translations_path is not None and translations_path.is_file():
            data = cast(dict[str, dict[str, list[str]]], json.loads(translations_path.read_text(encoding="utf-8")))
            entries = {tag: (values[0], values[1]) for tag, values in data["entries"].items()}

        nsfw: set[str] = set()
        if nsfw_csv_path is not None and nsfw_csv_path.is_file():
            content = nsfw_csv_path.read_bytes()
            try:
                text = content.decode("utf-8-sig")
            except UnicodeDecodeError:
                text = content.decode("gb18030")
            reader = csv.DictReader(io.StringIO(text))
            if {"name", "category", "nsfw"}.issubset(reader.fieldnames or []):
                for row in reader:
                    category = (row.get("category") or "").strip().casefold()
                    flag = (row.get("nsfw") or "").strip().casefold()
                    name = (row.get("name") or "").strip()
                    if name and category in ("", "0", "general") and flag in ("1", "true", "yes"):
                        nsfw.add(_normalize(name))
        return cls(entries, nsfw)

    def annotate(self, category: str, tag: str) -> TagAnnotation:
        chinese, canonical = self._lookup.get(_normalize(tag), ("", ""))
        is_nsfw = (category == "rating" and tag in ("rating:q", "rating:e")) or (
            category == "general" and (_normalize(tag) in self._nsfw or _normalize(canonical) in self._nsfw)
        )
        return TagAnnotation(chinese, is_nsfw)

    def search(self, query: str, limit: int = 30) -> list[TagSearchHit]:
        needle = _normalize(query)
        if not needle or limit <= 0:
            return []
        matches: list[tuple[int, str, TagSearchHit]] = []
        for tag, (chinese, _) in self._entries.items():
            normalized_tag = _normalize(tag)
            normalized_chinese = _normalize(chinese)
            if needle in normalized_tag or needle in normalized_chinese:
                prefix = normalized_tag.startswith(needle) or normalized_chinese.startswith(needle)
                category = "rating" if tag in ("rating:q", "rating:e") else "general"
                hit = TagSearchHit(tag, chinese, self.annotate(category, tag).is_nsfw)
                matches.append((0 if prefix else 1, normalized_tag, hit))
        matches.sort(key=lambda match: (match[0], match[1]))
        return [hit for _, _, hit in matches[:limit]]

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
            out[text] = {"chinese": ann.chinese, "isNsfw": ann.is_nsfw}
        return out
