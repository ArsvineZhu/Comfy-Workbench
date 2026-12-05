"""Custom CSV tag overlays and atomic whitelist persistence inside Studio data_dir/tags."""

from __future__ import annotations

import csv
import hashlib
import io
import json
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from threading import RLock

from comfy_studio.paths import atomic_write_text
from comfy_studio.studio.types import JsonObject, StudioApiError
from comfy_studio.tags import normalize_under_tag

from .tag_taxonomy import TagCategory, parse_tag_category

MAX_CSV_BYTES = 50 * 1024 * 1024
MAX_CACHED_DIRS = 16

_HEADER_ALIASES: dict[str, str] = {
    "tag": "canonical",
    "name": "canonical",
    "canonical": "canonical",
    "en": "canonical",
    "english": "canonical",
    "keyword": "canonical",
    "zh": "translation",
    "zh_cn": "translation",
    "zh-cn": "translation",
    "cn": "translation",
    "cn_name": "translation",
    "translation": "translation",
    "chinese": "translation",
    "中文": "translation",
    "翻译": "translation",
    "译名": "translation",
    "category": "category",
    "cat": "category",
    "type": "category",
    "分类": "category",
    "类别": "category",
    "aliases": "aliases",
    "alias": "aliases",
    "别名": "aliases",
    "同义词": "aliases",
    "count": "count",
    "post_count": "count",
    "posts": "count",
    "热度": "count",
    "次数": "count",
    "图数": "count",
    "notes": "wiki",
    "note": "wiki",
    "wiki": "wiki",
    "description": "wiki",
    "desc": "wiki",
    "释义": "wiki",
    "说明": "wiki",
    "备注": "wiki",
    "注释": "wiki",
}

type Stamp = tuple[tuple[str, int, int], ...]
_CACHE_LOCK = RLock()
_CACHE: dict[Path, tuple[Stamp, JsonObject]] = {}


@dataclass(slots=True)
class _MergedEntry:
    canonical: str
    translation: str | None = None
    category: TagCategory | None = None
    count: int | None = None
    aliases: list[str] = field(default_factory=list)
    wiki: str | None = None
    _seen_aliases: set[str] = field(default_factory=set)

    def add_alias(self, value: str) -> None:
        cleaned = value.strip()
        if not cleaned:
            return
        folded = cleaned.casefold()
        if folded == normalize_under_tag(self.canonical) or folded == self.canonical.casefold():
            return
        if self.translation and folded == self.translation.casefold():
            return
        if folded in self._seen_aliases:
            return
        self._seen_aliases.add(folded)
        self.aliases.append(cleaned)


def _decode_text(raw: bytes) -> str:
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        return raw.decode("gb18030", errors="replace")


def _parse_count(value: str) -> int | None:
    cleaned = value.strip()
    return int(cleaned) if cleaned.isdigit() else None


def _split_aliases(value: str) -> list[str]:
    if not value.strip():
        return []
    separator = "|" if "|" in value else ","
    return [part.strip() for part in value.split(separator) if part.strip()]


def _split_translation_variants(value: str) -> list[str]:
    cleaned = value.strip()
    if not cleaned:
        return []
    if "|" in cleaned:
        return [part.strip() for part in cleaned.split("|") if part.strip()]
    if "," in cleaned:
        parts = [part.strip() for part in cleaned.split(",") if part.strip()]
        if len(parts) > 1:
            return parts
    return [cleaned]


def _detect_header(row: list[str]) -> dict[str, int] | None:
    mapping: dict[str, int] = {}
    for index, raw_cell in enumerate(row):
        field_name = _HEADER_ALIASES.get(raw_cell.strip().casefold())
        if field_name and field_name not in mapping:
            mapping[field_name] = index
    if "canonical" in mapping and any(key in mapping for key in ("translation", "aliases", "wiki")):
        return mapping
    return None


def _cell(row: list[str], index: int | None) -> str:
    return row[index].strip() if index is not None and 0 <= index < len(row) else ""


def _parse_csv_records(
    text: str,
) -> tuple[list[tuple[str, TagCategory | None, int | None, list[str], str | None, str | None]], int]:
    rows = [row for row in csv.reader(text.splitlines()) if any(cell.strip() for cell in row)]
    if not rows:
        return [], 0
    header = _detect_header(rows[0])
    data_rows = rows[1:] if header is not None else rows
    parsed: list[tuple[str, TagCategory | None, int | None, list[str], str | None, str | None]] = []
    skipped = 0

    for row in data_rows:
        if header is not None:
            canonical = _cell(row, header["canonical"])
            raw_translation = _cell(row, header.get("translation"))
            category = parse_tag_category(_cell(row, header.get("category"))) if "category" in header else None
            count = _parse_count(_cell(row, header.get("count"))) if "count" in header else None
            aliases = _split_aliases(_cell(row, header.get("aliases"))) if "aliases" in header else []
            wiki = _cell(row, header.get("wiki")) or None
        elif len(row) == 2:
            canonical, raw_translation = row[0].strip(), row[1].strip()
            category, count, aliases, wiki = None, None, [], None
        elif 3 <= len(row) <= 5:
            canonical = row[0].strip()
            category = parse_tag_category(row[1])
            count = _parse_count(row[2])
            aliases = _split_aliases(row[3]) if len(row) >= 4 else []
            raw_translation = row[4].strip() if len(row) == 5 else ""
            wiki = None
        else:
            skipped += 1
            continue

        if not canonical or len(canonical) > 256:
            skipped += 1
            continue
        variants = _split_translation_variants(raw_translation)
        translation = variants[0] if variants else None
        extra_aliases = variants[1:]
        if translation is None and not aliases and wiki is None and category is None and count is None:
            skipped += 1
            continue
        parsed.append((canonical, category, count, [*aliases, *extra_aliases], translation, wiki))

    return parsed, skipped


def _empty_payload(directory: Path) -> JsonObject:
    return {"directory": str(directory), "revision": "empty", "files": [], "entries": []}


def _scan_csv_files(directory: Path) -> tuple[list[Path], Stamp]:
    resolved_dir = directory.resolve()
    candidates: list[Path] = []
    stamp_parts: list[tuple[str, int, int]] = []
    for path in sorted(directory.iterdir(), key=lambda item: item.name.casefold()):
        if path.name.startswith(".") or path.suffix.lower() != ".csv" or path.is_symlink():
            continue
        resolved_file = path.resolve()
        if resolved_file.parent != resolved_dir or not resolved_file.is_file():
            continue
        stat = resolved_file.stat()
        candidates.append(resolved_file)
        stamp_parts.append((path.name, int(stat.st_mtime_ns), int(stat.st_size)))
    return candidates, tuple(stamp_parts)


def load_custom_tags(directory: Path) -> JsonObject:
    if not directory.is_dir():
        return _empty_payload(directory)
    resolved_dir = directory.resolve()
    candidates, stamp = _scan_csv_files(resolved_dir)
    if not candidates:
        return _empty_payload(directory)

    with _CACHE_LOCK:
        cached = _CACHE.get(resolved_dir)
        if cached is not None and cached[0] == stamp:
            return cached[1]

    merged: dict[str, _MergedEntry] = {}
    files_meta: list[JsonObject] = []
    for path in candidates:
        stat = path.stat()
        file_bytes = int(stat.st_size)
        if file_bytes > MAX_CSV_BYTES:
            files_meta.append(
                {
                    "filename": path.name,
                    "entries": 0,
                    "skipped": 0,
                    "bytes": file_bytes,
                    "error": "文件超过 50 MB 大小限制。",
                }
            )
            continue
        try:
            records, skipped = _parse_csv_records(_decode_text(path.read_bytes()))
        except (OSError, csv.Error, ValueError) as error:
            files_meta.append(
                {
                    "filename": path.name,
                    "entries": 0,
                    "skipped": 0,
                    "bytes": file_bytes,
                    "error": str(error) or "无法解析 CSV 文件。",
                }
            )
            continue

        for canonical, category, count, aliases, translation, wiki in records:
            key = normalize_under_tag(canonical)
            if not key:
                skipped += 1
                continue
            existing = merged.setdefault(key, _MergedEntry(canonical=canonical))
            if translation:
                prev_tr = existing.translation
                existing.translation = translation
                if prev_tr and prev_tr.casefold() != translation.casefold():
                    existing.add_alias(prev_tr)
            if category is not None:
                existing.category = category
            if count is not None:
                existing.count = count
            if wiki:
                existing.wiki = wiki
            for alias in aliases:
                existing.add_alias(alias)
        files_meta.append({"filename": path.name, "entries": len(records), "skipped": skipped, "bytes": file_bytes})

    serialized: list[JsonObject] = []
    for entry in merged.values():
        item: JsonObject = {"canonical": entry.canonical}
        if entry.translation:
            item["translation"] = entry.translation
        if entry.category is not None:
            item["category"] = entry.category
        if entry.count is not None:
            item["count"] = entry.count
        if entry.aliases:
            item["aliases"] = list(entry.aliases)
        if entry.wiki:
            item["wiki"] = entry.wiki
        serialized.append(item)

    revision_source: Mapping[str, object] = {"stamp": [[n, m, s] for n, m, s in stamp], "entries": len(serialized)}
    rev_raw = json.dumps(revision_source, separators=(",", ":")).encode()
    revision = hashlib.sha256(rev_raw).hexdigest()[:16]
    payload: JsonObject = {
        "directory": str(directory),
        "revision": revision,
        "files": files_meta,
        "entries": serialized,
    }

    with _CACHE_LOCK:
        if len(_CACHE) >= MAX_CACHED_DIRS and resolved_dir not in _CACHE:
            _CACHE.clear()
        _CACHE[resolved_dir] = (stamp, payload)
    return payload


def append_whitelist_tag(
    directory: Path,
    tag: str,
    *,
    translation: str | None = None,
    category: TagCategory | None = None,
) -> JsonObject:
    cleaned = tag.strip()
    if not cleaned or len(cleaned) > 256 or "\n" in cleaned or "\r" in cleaned:
        raise StudioApiError("INVALID_REQUEST", "标签必须为 1-256 个单行字符。")
    directory.mkdir(parents=True, exist_ok=True)
    whitelist_path = directory / "user_whitelist.csv"
    rows: list[list[str]] = []
    seen: set[str] = set()
    if whitelist_path.is_file():
        parsed_rows = list(csv.reader(_decode_text(whitelist_path.read_bytes()).splitlines()))
        for idx, row in enumerate(parsed_rows):
            if idx == 0 and _detect_header(row) is not None:
                continue
            if not row or not row[0].strip():
                continue
            key = normalize_under_tag(row[0])
            if key in seen:
                continue
            seen.add(key)
            cat_val = (row[1].strip() if len(row) > 1 else "") or "General"
            tr_val = row[2].strip() if len(row) > 2 else ""
            rows.append([row[0].strip(), cat_val, tr_val])

    if normalize_under_tag(cleaned) not in seen:
        rows.append([cleaned, category or "General", (translation or "").strip()])

    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(["tag", "category", "zh"])
    writer.writerows(rows)
    atomic_write_text(whitelist_path, buf.getvalue())

    with _CACHE_LOCK:
        _CACHE.pop(directory.resolve(), None)
    return load_custom_tags(directory)
