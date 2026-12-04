"""O(1) bilingual Danbooru lexicon backed by compact JSON and optional semantic CSV."""

from __future__ import annotations

import csv
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from threading import RLock

from .._types import is_json_dict, is_object_list
from .tag_taxonomy import TagCategory, parse_tag_category

SENSITIVE_RATINGS = frozenset({"rating:explicit", "rating:questionable"})
_WHITESPACE_RE = re.compile(r"\s+")
_CJK_WORD_RE = re.compile(r"[\u4e00-\u9fff]+")


@dataclass(frozen=True, slots=True)
class LexiconEntry:
    canonical: str
    category: TagCategory
    count: int
    translation: str = ""
    wiki: str = ""
    nsfw: bool = False


def norm_tag_key(text: str) -> str:
    cleaned = text.strip().casefold().replace("\\(", "(").replace("\\)", ")")
    return _WHITESPACE_RE.sub("_", cleaned)


def _key_variants(text: str) -> tuple[str, ...]:
    trimmed = text.strip().casefold().replace("\\(", "(").replace("\\)", ")")
    if not trimmed:
        return ()
    under = _WHITESPACE_RE.sub("_", trimmed)
    spaced = under.replace("_", " ")
    compact = re.sub(r"[_\s]+", "", trimmed)
    variants: list[str] = []
    for candidate in (trimmed, under, spaced, compact):
        if candidate and candidate not in variants:
            variants.append(candidate)
    return tuple(variants)


def _decode_text(raw: bytes) -> str:
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        return raw.decode("gb18030", errors="replace")


@dataclass(slots=True)
class DanbooruLexicon:
    by_canonical: dict[str, LexiconEntry] = field(default_factory=dict)
    by_alias: dict[str, LexiconEntry] = field(default_factory=dict)
    cn_terms: dict[str, str] = field(default_factory=dict)
    max_cn_len: int = 8

    def register_entry(self, entry: LexiconEntry, aliases: list[str]) -> None:
        key = norm_tag_key(entry.canonical)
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
            for variant in _key_variants(entry.canonical):
                self.by_canonical.setdefault(variant, merged)
            entry = merged

        alias_pool = list(aliases)
        if entry.translation:
            alias_pool.extend(part.strip() for part in re.split(r"[,，/、]", entry.translation) if part.strip())
        for raw_alias in alias_pool:
            cleaned = raw_alias.strip()
            if not cleaned:
                continue
            for variant in _key_variants(cleaned):
                prev = self.by_alias.get(variant)
                if prev is None or entry.count > prev.count:
                    self.by_alias[variant] = entry
            compact_cjk = cleaned.replace(" ", "")
            if _CJK_WORD_RE.fullmatch(compact_cjk) and 2 <= len(cleaned) <= 12:
                prev_tag = self.cn_terms.get(cleaned)
                prev_entry = self.by_canonical.get(norm_tag_key(prev_tag)) if prev_tag else None
                if prev_entry is None or entry.count > prev_entry.count:
                    self.cn_terms[cleaned] = entry.canonical
                    self.max_cn_len = max(self.max_cn_len, len(cleaned))

    def load_compact_json(self, path: Path) -> None:
        raw: object = json.loads(path.read_text(encoding="utf-8"))
        if not is_json_dict(raw):
            return
        raw_cats = raw.get("categories")
        categories: list[TagCategory] = []
        if is_object_list(raw_cats):
            for item in raw_cats:
                parsed = parse_tag_category(str(item)) if isinstance(item, str) else None
                categories.append(parsed or "Unknown")
        rows = raw.get("rows")
        if not is_object_list(rows):
            return
        for row in rows:
            if not is_object_list(row) or len(row) < 3:
                continue
            canonical = row[0] if isinstance(row[0], str) else ""
            cat_idx = row[1] if type(row[1]) is int else -1
            count = row[2] if type(row[2]) is int else 0
            aliases_raw = row[3] if len(row) > 3 and is_object_list(row[3]) else []
            translation = row[4] if len(row) > 4 and isinstance(row[4], str) else ""
            wiki = row[5] if len(row) > 5 and isinstance(row[5], str) else ""
            category = categories[cat_idx] if 0 <= cat_idx < len(categories) else "Unknown"
            aliases = [item for item in aliases_raw if isinstance(item, str)]
            self.register_entry(
                LexiconEntry(
                    canonical=canonical,
                    category=category,
                    count=count,
                    translation=translation,
                    wiki=wiki,
                    nsfw=canonical in SENSITIVE_RATINGS,
                ),
                aliases,
            )

    def load_enhanced_csv(self, path: Path) -> None:
        text = _decode_text(path.read_bytes())
        for row in csv.DictReader(text.splitlines()):
            canonical = (row.get("name") or "").strip()
            if not canonical:
                continue
            cn_raw = (row.get("cn_name") or "").strip()
            aliases = [part.strip() for part in cn_raw.split(",") if part.strip()]
            translation = aliases[0] if aliases else ""
            wiki = (row.get("wiki") or "").strip()
            count_raw = (row.get("post_count") or "").strip()
            count = int(count_raw) if count_raw.isdigit() else 0
            category = parse_tag_category(row.get("category") or "") or "Unknown"
            nsfw = (row.get("nsfw") or "").strip().lower() in {"1", "true"}
            self.register_entry(
                LexiconEntry(canonical=canonical, category=category, count=count, translation=translation, wiki=wiki, nsfw=nsfw),
                aliases,
            )

    def lookup(self, phrase: str, *, include_sensitive: bool) -> tuple[LexiconEntry, str] | None:
        for variant in _key_variants(phrase):
            hit = self.by_canonical.get(variant)
            if hit is not None and (include_sensitive or not hit.nsfw):
                return hit, "exact"
        for variant in _key_variants(phrase):
            hit = self.by_alias.get(variant)
            if hit is not None and (include_sensitive or not hit.nsfw):
                return hit, "alias"
        return None


_LEXICON_LOCK = RLock()
_LEXICON_CACHE: dict[tuple[str, str], DanbooruLexicon] = {}


def load_lexicon(*, semantic_root: Path | None = None, repo_root: Path | None = None) -> DanbooruLexicon:
    base_dir = repo_root or Path(__file__).resolve().parents[2]
    json_candidates = sorted((base_dir / "web" / "assets").glob("tags-*.json"))
    fallback_json = base_dir / "frontend" / "src" / "integrations" / "keyword" / "data" / "tags.json"
    json_path = json_candidates[0] if json_candidates else (fallback_json if fallback_json.is_file() else None)
    csv_path: Path | None = None
    if semantic_root is not None:
        candidate = semantic_root / "data" / "origin_database" / "tags_enhanced.csv"
        if candidate.is_file():
            csv_path = candidate

    cache_key = (str(json_path or ""), str(csv_path or ""))
    with _LEXICON_LOCK:
        cached = _LEXICON_CACHE.get(cache_key)
        if cached is not None:
            return cached
        lexicon = DanbooruLexicon()
        if json_path is not None and json_path.is_file():
            lexicon.load_compact_json(json_path)
        if csv_path is not None and csv_path.is_file():
            lexicon.load_enhanced_csv(csv_path)
        _LEXICON_CACHE[cache_key] = lexicon
        return lexicon
