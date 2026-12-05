"""O(1) bilingual Danbooru lexicon backed by the shared compact-v1 dictionary."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from threading import RLock

from comfy_studio.tags import (
    SENSITIVE_RATINGS,
    CompactTagDataset,
    load_compact_tags,
    normalize_under_tag,
    tag_key_variants,
    unified_tags_json_path,
)

from .tag_taxonomy import TagCategory, parse_tag_category

__all__ = [
    "SENSITIVE_RATINGS",
    "DanbooruLexicon",
    "LexiconEntry",
    "load_lexicon",
    "norm_tag_key",
    "unified_tags_json_path",
]

_CJK_WORD_RE = re.compile(r"[\u4e00-\u9fff]+")
norm_tag_key = normalize_under_tag


@dataclass(frozen=True, slots=True)
class LexiconEntry:
    canonical: str
    category: TagCategory
    count: int
    translation: str = ""
    wiki: str = ""
    nsfw: bool = False


@dataclass(slots=True)
class DanbooruLexicon:
    by_canonical: dict[str, LexiconEntry] = field(default_factory=dict)
    by_alias: dict[str, LexiconEntry] = field(default_factory=dict)
    cn_terms: dict[str, str] = field(default_factory=dict)
    max_cn_len: int = 8

    def register_entry(self, entry: LexiconEntry, aliases: list[str] | tuple[str, ...]) -> None:
        key = normalize_under_tag(entry.canonical)
        if not key:
            return
        existing = self.by_canonical.get(key)
        if existing is None or entry.count > existing.count:
            merged = LexiconEntry(
                canonical=entry.canonical,
                category=entry.category,
                count=max(entry.count, existing.count if existing else 0),
                translation=entry.translation or (existing.translation if existing else ""),
                wiki=entry.wiki or (existing.wiki if existing else ""),
                nsfw=entry.nsfw or (existing.nsfw if existing else False),
            )
            self.by_canonical[key] = merged
            for variant in tag_key_variants(entry.canonical):
                self.by_canonical.setdefault(variant, merged)
            entry = merged

        alias_pool = list(aliases)
        if entry.translation:
            alias_pool.extend(part.strip() for part in re.split(r"[,\uff0c/\u3001]", entry.translation) if part.strip())
        for raw_alias in alias_pool:
            cleaned = raw_alias.strip()
            if not cleaned:
                continue
            for variant in tag_key_variants(cleaned):
                prev = self.by_alias.get(variant)
                if prev is None or entry.count > prev.count:
                    self.by_alias[variant] = entry
            compact_cjk = cleaned.replace(" ", "")
            if _CJK_WORD_RE.fullmatch(compact_cjk) and 2 <= len(cleaned) <= 12:
                prev_tag = self.cn_terms.get(cleaned)
                prev_entry = self.by_canonical.get(normalize_under_tag(prev_tag)) if prev_tag else None
                if prev_entry is None or entry.count > prev_entry.count:
                    self.cn_terms[cleaned] = entry.canonical
                    self.max_cn_len = max(self.max_cn_len, len(cleaned))

    def load_dataset(self, dataset: CompactTagDataset) -> None:
        for row in dataset.rows:
            category = parse_tag_category(row.category) or "Unknown"
            self.register_entry(
                LexiconEntry(
                    canonical=row.canonical,
                    category=category,
                    count=row.count,
                    translation=row.translation,
                    wiki=row.wiki,
                    nsfw=row.canonical in SENSITIVE_RATINGS,
                ),
                row.aliases,
            )

    def lookup(self, phrase: str, *, include_sensitive: bool) -> tuple[LexiconEntry, str] | None:
        for variant in tag_key_variants(phrase):
            hit = self.by_canonical.get(variant)
            if hit is not None and (include_sensitive or not hit.nsfw):
                return hit, "exact"
        for variant in tag_key_variants(phrase):
            hit = self.by_alias.get(variant)
            if hit is not None and (include_sensitive or not hit.nsfw):
                return hit, "alias"
        return None


_LEXICON_LOCK = RLock()
_LEXICON_CACHE: dict[str, tuple[int, DanbooruLexicon]] = {}


def load_lexicon(*, repo_root: Path | None = None) -> DanbooruLexicon:
    dataset = load_compact_tags(repo_root=repo_root)
    if dataset.path is None:
        return DanbooruLexicon()
    cache_key = str(dataset.path)
    with _LEXICON_LOCK:
        cached = _LEXICON_CACHE.get(cache_key)
        if cached is not None and cached[0] == dataset.mtime_ns:
            return cached[1]
        lexicon = DanbooruLexicon()
        lexicon.load_dataset(dataset)
        _LEXICON_CACHE[cache_key] = (dataset.mtime_ns, lexicon)
        return lexicon
