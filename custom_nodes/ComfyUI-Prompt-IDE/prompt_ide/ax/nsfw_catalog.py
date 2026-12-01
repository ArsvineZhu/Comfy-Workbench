"""Data-driven NSFW tag catalog built from semantic and custom CSV tag dictionaries."""

from __future__ import annotations

import csv
import io
import json
import logging
import re
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from threading import RLock

from .._types import JsonObject, is_json_dict, is_object_list

LOGGER = logging.getLogger(__name__)
MAX_CSV_BYTES = 50 * 1024 * 1024
MAX_CACHED_CATALOGS = 16

_HEADER_ALIASES: dict[str, str] = {
    "name": "canonical", "tag": "canonical", "canonical": "canonical",
    "category": "category", "cat": "category", "type": "category", "nsfw": "nsfw",
}
_TRUTHY_FLAGS = frozenset({"1", "true", "yes"})
_FALSY_FLAGS = frozenset({"0", "false", "no"})
_GENERAL_CATEGORIES = frozenset({"", "0", "general"})
_WHITESPACE_RE = re.compile(r"\s+")
_WORD_RE = re.compile(r"[a-z]+(?:-[a-z]+)*")
_TOKEN_RE = re.compile(r"[a-z0-9-]+")
_SINGLE_BOUNDARY_RE = re.compile(r"[a-z0-9-]+")
_SUBSTRING_ASCII_RE = re.compile(r"[a-z]{5,}")
_ASCII_ALNUM_RE = re.compile(r"[a-z0-9]")
_WEIGHT_SUFFIX_RE = re.compile(r":\s*-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$")

type _CatalogStamp = tuple[tuple[str, int, int], ...]
type _CacheKey = tuple[Path, Path | None]
_CACHE_LOCK = RLock()
_CACHE: dict[_CacheKey, tuple[_CatalogStamp, NsfwCatalog]] = {}


def _normalize_term(raw: str) -> str:
    text = raw.strip().casefold().replace("\\(", "(").replace("\\)", ")").replace("\\[", "[").replace("\\]", "]")
    return _WHITESPACE_RE.sub(" ", text.replace("_", " ")).strip()


def _is_matching_outer_wrap(text: str) -> bool:
    closer = {"(": ")", "[": "]"}.get(text[0]) if len(text) >= 2 else None
    if closer is None or text[-1] != closer:
        return False
    depth = 0
    for index, ch in enumerate(text):
        if ch == text[0]:
            depth += 1
        elif ch == closer:
            depth -= 1
            if depth == 0 and index < len(text) - 1:
                return False
    return depth == 0


def _strip_prompt_weight(normalized: str) -> str:
    current = normalized.strip()
    while _is_matching_outer_wrap(current):
        inner = _WEIGHT_SUFFIX_RE.sub("", current[1:-1].strip()).strip()
        if not inner:
            break
        current = inner
    return current


def _decode_text(raw: bytes) -> str:
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        return raw.decode("gb18030", errors="replace")


def _parse_nsfw_flag(value: str) -> bool | None:
    folded = value.strip().casefold()
    return True if folded in _TRUTHY_FLAGS else (False if folded in _FALSY_FLAGS else None)


def _is_boundary_char(ch: str) -> bool:
    return ("a" <= ch <= "z") or ("0" <= ch <= "9") or ch == "-"


def _contains_with_boundary(text: str, phrase: str) -> bool:
    start, step = 0, len(phrase)
    while (idx := text.find(phrase, start)) >= 0:
        before_ok = idx == 0 or not _is_boundary_char(text[idx - 1])
        end = idx + step
        if before_ok and (end == len(text) or not _is_boundary_char(text[end])):
            return True
        start = idx + 1
    return False


@dataclass(slots=True)
class NsfwCatalog:
    """Immutable compiled NSFW catalog shared between Python redaction and WS welcome sync."""

    loaded: bool
    tag_count: int
    sources: tuple[str, ...]
    exact: tuple[str, ...]
    substring: tuple[str, ...]
    boundary: tuple[str, ...]
    _exact_set: frozenset[str]
    _substring_re: re.Pattern[str] | None
    _single_boundary: frozenset[str]
    _multi_by_first: dict[str, tuple[str, ...]]
    _other_boundary: tuple[str, ...]

    @classmethod
    def empty(cls) -> NsfwCatalog:
        return _EMPTY_CATALOG

    @classmethod
    def from_terms(
        cls, exact: Iterable[str], substring: Iterable[str], boundary: Iterable[str],
        *, sources: Sequence[str] = (), tag_count: int | None = None,
    ) -> NsfwCatalog:
        exact_tuple = tuple(sorted({t for t in (_normalize_term(item) for item in exact) if t}))
        sub_tuple = tuple(sorted({t for t in (_normalize_term(item) for item in substring) if t}))
        bnd_tuple = tuple(sorted({t for t in (_normalize_term(item) for item in boundary) if t}))
        total = tag_count if tag_count is not None else len(set(exact_tuple) | set(sub_tuple) | set(bnd_tuple))
        if not exact_tuple and not sub_tuple and not bnd_tuple:
            return _EMPTY_CATALOG

        sub_re = re.compile("|".join(re.escape(t) for t in sorted(sub_tuple, key=len, reverse=True))) if sub_tuple else None
        single_bnd: set[str] = set()
        multi_buckets: dict[str, list[str]] = {}
        other_bnd: list[str] = []
        for term in bnd_tuple:
            if _SINGLE_BOUNDARY_RE.fullmatch(term):
                single_bnd.add(term)
            elif (lead := _TOKEN_RE.match(term)) is not None:
                multi_buckets.setdefault(lead.group(0), []).append(term)
            else:
                other_bnd.append(term)

        return cls(
            loaded=True, tag_count=total, sources=tuple(sources),
            exact=exact_tuple, substring=sub_tuple, boundary=bnd_tuple,
            _exact_set=frozenset(exact_tuple), _substring_re=sub_re,
            _single_boundary=frozenset(single_bnd),
            _multi_by_first={key: tuple(values) for key, values in multi_buckets.items()},
            _other_boundary=tuple(other_bnd),
        )

    def matches_text(self, text: str) -> bool:
        if not self.loaded or not text or not (norm := _normalize_term(text)):
            return False
        if self._exact_set and (norm in self._exact_set or _strip_prompt_weight(norm) in self._exact_set):
            return True
        if self._substring_re is not None and self._substring_re.search(norm) is not None:
            return True
        tokens = _TOKEN_RE.findall(norm)
        if any(tok in self._single_boundary for tok in tokens):
            return True
        seen: set[str] = set()
        for tok in tokens:
            if tok in seen:
                continue
            seen.add(tok)
            candidates = self._multi_by_first.get(tok)
            if candidates and any(_contains_with_boundary(norm, phrase) for phrase in candidates):
                return True
        return any(_contains_with_boundary(norm, phrase) for phrase in self._other_boundary)

    def public_summary(self) -> JsonObject:
        return {"loaded": self.loaded, "tagCount": self.tag_count, "sources": list(self.sources)}

    def to_wire_payload(self) -> JsonObject:
        return {**self.public_summary(), "exact": list(self.exact), "substring": list(self.substring), "boundary": list(self.boundary)}


_EMPTY_CATALOG = NsfwCatalog(False, 0, (), (), (), (), frozenset(), None, frozenset(), {}, ())


def _append_csv_if_valid(
    found: list[tuple[Path, bool, int, int]], candidate: Path, *, is_custom: bool, parent_dir: Path | None = None,
) -> None:
    if candidate.is_symlink():
        return
    resolved = candidate.resolve()
    if (parent_dir is not None and resolved.parent != parent_dir) or not resolved.is_file():
        return
    stat = resolved.stat()
    if stat.st_size <= MAX_CSV_BYTES:
        found.append((resolved, is_custom, int(stat.st_mtime_ns), int(stat.st_size)))


def _discover_csv_sources(resolved_root: Path) -> list[tuple[Path, bool, int, int]]:
    found: list[tuple[Path, bool, int, int]] = []
    semantic_csv = resolved_root / "integrations" / "semantic" / "data" / "origin_database" / "tags_enhanced.csv"
    _append_csv_if_valid(found, semantic_csv, is_custom=False)
    custom_dir = resolved_root / "tags"
    if custom_dir.is_dir():
        resolved_dir = custom_dir.resolve()
        for child in sorted(resolved_dir.iterdir(), key=lambda item: item.name.casefold()):
            if not child.name.startswith(".") and child.suffix.lower() == ".csv":
                _append_csv_if_valid(found, child, is_custom=True, parent_dir=resolved_dir)
    return found


def _resolve_alias_source(alias_source: Path | None) -> Path | None:
    if alias_source is not None:
        return alias_source.resolve() if alias_source.is_file() and not alias_source.is_symlink() else None
    plugin_root = Path(__file__).resolve().parents[2]
    assets_dir = plugin_root / "web" / "assets"
    if assets_dir.is_dir():
        for candidate in sorted(assets_dir.glob("tags-*.json"), key=lambda item: item.name.casefold()):
            if candidate.is_file() and not candidate.is_symlink():
                return candidate.resolve()
    danbooru_csv = plugin_root / "data" / "tags" / "danbooru.csv"
    return danbooru_csv.resolve() if danbooru_csv.is_file() and not danbooru_csv.is_symlink() else None


def _detect_header(row: list[str]) -> dict[str, int] | None:
    mapping: dict[str, int] = {}
    for index, raw_cell in enumerate(row):
        if (mapped := _HEADER_ALIASES.get(raw_cell.strip().casefold())) and mapped not in mapping:
            mapping[mapped] = index
    return mapping if "canonical" in mapping and "nsfw" in mapping else None


def _ingest_csv_source(
    path: Path, is_custom: bool, nsfw_terms: set[str],
    custom_excluded: set[str], sfw_canonicals: set[str], sfw_words: set[str],
) -> bool:
    try:
        reader = csv.reader(io.StringIO(_decode_text(path.read_bytes())))
        header = next((_detect_header(row) for row in reader if any(cell.strip() for cell in row)), None)
        if header is None:
            return False
        canon_idx, nsfw_idx, cat_idx = header["canonical"], header["nsfw"], header.get("category")
        contributed = False
        for row in reader:
            if canon_idx >= len(row) or nsfw_idx >= len(row):
                continue
            canon = _normalize_term(row[canon_idx])
            if not canon or len(canon) > 256 or (flag := _parse_nsfw_flag(row[nsfw_idx])) is None:
                continue
            contributed = True
            cat_raw = row[cat_idx].strip().casefold() if cat_idx is not None and cat_idx < len(row) else ""
            if flag:
                if cat_idx is None or cat_raw in _GENERAL_CATEGORIES:
                    nsfw_terms.add(canon)
                    custom_excluded.discard(canon)
            else:
                if is_custom:
                    nsfw_terms.discard(canon)
                    custom_excluded.add(canon)
                sfw_canonicals.add(canon)
                sfw_words.update(_WORD_RE.findall(canon))
        return contributed
    except (OSError, csv.Error, ValueError) as exc:
        LOGGER.warning("Ignoring unreadable NSFW tag CSV %s: %s", path, exc)
        return False


def _accept_alias(raw_alias: str, sfw_canonicals: set[str], custom_excluded: set[str]) -> str | None:
    if not raw_alias.isascii():
        return None
    norm = _normalize_term(raw_alias)
    if len(norm) < 3 or norm.startswith("/") or _ASCII_ALNUM_RE.search(norm) is None:
        return None
    if norm in sfw_canonicals or norm in custom_excluded:
        return None
    return norm


def _iter_general_alias_rows(path: Path) -> Iterator[tuple[str, Sequence[str]]] | None:
    if path.suffix.lower() == ".json":
        raw: object = json.loads(path.read_text(encoding="utf-8"))
        if not is_json_dict(raw) or not is_object_list(rows := raw.get("rows")):
            return None

        def _json_rows() -> Iterator[tuple[str, Sequence[str]]]:
            for row in rows:
                if not is_object_list(row) or len(row) < 2 or row[1] != 0 or not isinstance(row[0], str):
                    continue
                aliases = [item for item in row[3] if isinstance(item, str)] if len(row) >= 4 and is_object_list(row[3]) else ()
                yield row[0], aliases

        return _json_rows()

    def _csv_rows() -> Iterator[tuple[str, Sequence[str]]]:
        with path.open("r", encoding="utf-8-sig", newline="") as stream:
            for row in csv.reader(stream):
                if len(row) >= 2 and row[1].strip() == "0":
                    yield row[0], (row[3].split(",") if len(row) >= 4 and row[3].strip() else ())

    return _csv_rows()


def _ingest_alias_source(
    path: Path, nsfw_terms: set[str], custom_excluded: set[str], sfw_canonicals: set[str],
) -> bool:
    try:
        iterator = _iter_general_alias_rows(path)
        if iterator is None:
            return False
        for raw_canon, raw_aliases in iterator:
            if not (canon := _normalize_term(raw_canon)) or canon not in nsfw_terms:
                continue
            for item in raw_aliases:
                if (alias := _accept_alias(item, sfw_canonicals, custom_excluded)) is not None:
                    nsfw_terms.add(alias)
        return True
    except (OSError, ValueError, csv.Error) as exc:
        LOGGER.warning("Ignoring unreadable Danbooru alias dictionary %s: %s", path, exc)
        return False


def _partition_terms(
    nsfw_terms: set[str], sfw_canonicals: set[str], sfw_words: set[str], sources: list[str],
) -> NsfwCatalog:
    if not nsfw_terms:
        return NsfwCatalog.empty()
    sfw_blob = "\n" + "\n".join(sorted(sfw_words - nsfw_terms)) + "\n"
    non_ascii_sfw = [term for term in sfw_canonicals if not term.isascii()]
    exact_terms: list[str] = []
    substring_terms: list[str] = []
    raw_boundary: list[str] = []
    for term in sorted(nsfw_terms):
        if not any(ch.isalpha() for ch in term):
            exact_terms.append(term)
        elif (
            (_SUBSTRING_ASCII_RE.fullmatch(term) is not None and term not in sfw_blob)
            or (not term.isascii() and len(term) >= 2 and not any(term != sfw and term in sfw for sfw in non_ascii_sfw))
        ):
            substring_terms.append(term)
        else:
            raw_boundary.append(term)

    sub_re = re.compile("|".join(re.escape(t) for t in sorted(substring_terms, key=len, reverse=True))) if substring_terms else None
    single_boundary = {t for t in raw_boundary if _SINGLE_BOUNDARY_RE.fullmatch(t) is not None}
    boundary_terms = [
        t for t in raw_boundary
        if t in single_boundary
        or ((sub_re is None or sub_re.search(t) is None) and not any(tok in single_boundary for tok in _TOKEN_RE.findall(t)))
    ]
    return NsfwCatalog.from_terms(exact_terms, substring_terms, boundary_terms, sources=sources, tag_count=len(nsfw_terms))


def load_nsfw_catalog(data_root: Path, *, alias_source: Path | None = None) -> NsfwCatalog:
    """Load and cache the unconditional NSFW tag catalog from local tag CSV sources."""
    resolved_root = data_root.resolve()
    csv_sources = _discover_csv_sources(resolved_root)
    if not csv_sources:
        return NsfwCatalog.empty()

    resolved_alias = _resolve_alias_source(alias_source)
    stamp_entries = [(str(path), mtime_ns, size) for path, _is_custom, mtime_ns, size in csv_sources]
    if resolved_alias is not None:
        alias_stat = resolved_alias.stat()
        stamp_entries.append((str(resolved_alias), int(alias_stat.st_mtime_ns), int(alias_stat.st_size)))
    stamp: _CatalogStamp = tuple(stamp_entries)
    cache_key: _CacheKey = (resolved_root, resolved_alias)

    with _CACHE_LOCK:
        cached = _CACHE.get(cache_key)
        if cached is not None and cached[0] == stamp:
            return cached[1]

    nsfw_terms: set[str] = set()
    custom_excluded: set[str] = set()
    sfw_canonicals: set[str] = set()
    sfw_words: set[str] = set()
    sources: list[str] = []
    for path, is_custom, _mtime, _size in csv_sources:
        if _ingest_csv_source(path, is_custom, nsfw_terms, custom_excluded, sfw_canonicals, sfw_words):
            sources.append(path.name)

    if not nsfw_terms:
        catalog = NsfwCatalog.empty()
    else:
        if resolved_alias is not None and _ingest_alias_source(
            resolved_alias, nsfw_terms, custom_excluded, sfw_canonicals
        ):
            sources.append(resolved_alias.name)
        catalog = _partition_terms(nsfw_terms, sfw_canonicals, sfw_words, sources)

    with _CACHE_LOCK:
        if len(_CACHE) >= MAX_CACHED_CATALOGS and cache_key not in _CACHE:
            _CACHE.clear()
        _CACHE[cache_key] = (stamp, catalog)
    return catalog
