"""Build the locked MIT bilingual Danbooru keyword dictionary in compact-v1 JSON format."""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import TypedDict, TypeGuard

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "data" / "tags"
OUTPUT = ROOT / "frontend" / "src" / "integrations" / "keyword" / "data" / "tags.json"
CATEGORY_ORDER = ("General", "Artist", "Copyright", "Character", "Meta", "Unknown")
CATEGORY_INDEX = {name: index for index, name in enumerate(CATEGORY_ORDER)}
CATEGORIES = {"0": "General", "1": "Artist", "3": "Copyright", "4": "Character", "5": "Meta"}
MAX_ARTIST_ALIASES = 12
AMENORIRA_FILES = (
    "amenorira/general.csv",
    "amenorira/character.csv",
    "amenorira/copyright.csv",
    "amenorira/meta.csv",
    "amenorira/artist.csv",
)


class LockFileEntry(TypedDict):
    filename: str
    bytes: int
    sha256: str
    nonemptyRecords: int


@dataclass(slots=True)
class WorkingTag:
    canonical: str
    category: str
    count: int
    aliases: list[str] = field(default_factory=list)
    translation: str | None = None
    wiki: str | None = None
    _seen_aliases: set[str] = field(default_factory=set)

    def add_alias(self, value: str, *, limit: int | None = None) -> None:
        cleaned = value.strip()
        if not cleaned:
            return
        if limit is not None and len(self.aliases) >= limit:
            return
        folded = cleaned.casefold()
        if folded == self.canonical.casefold():
            return
        if self.translation and folded == self.translation.casefold():
            return
        if folded in self._seen_aliases:
            return
        self._seen_aliases.add(folded)
        self.aliases.append(cleaned)


def _is_raw_dict(value: object) -> TypeGuard[dict[object, object]]:
    return isinstance(value, dict)


def _is_str_dict(value: object) -> TypeGuard[dict[str, object]]:
    return _is_raw_dict(value) and all(isinstance(key, str) for key in value)


def _is_obj_list(value: object) -> TypeGuard[list[object]]:
    return isinstance(value, list)


def _expect_str(obj: Mapping[str, object], key: str) -> str:
    value = obj.get(key)
    if not isinstance(value, str):
        raise ValueError(f"Expected str for {key}")
    return value


def _expect_int(obj: Mapping[str, object], key: str) -> int:
    value = obj.get(key)
    if type(value) is not int:
        raise ValueError(f"Expected int for {key}")
    return value


def read_csv(file: LockFileEntry, columns: int) -> list[list[str]]:
    path = SOURCE / file["filename"]
    data = path.read_bytes()
    if len(data) != file["bytes"] or hashlib.sha256(data).hexdigest() != file["sha256"]:
        raise ValueError(f"Locked dictionary checksum mismatch: {path.name}")
    with path.open(encoding="utf-8-sig", newline="") as stream:
        records = [row for row in csv.reader(stream, strict=True) if any(row)]
    if len(records) != file["nonemptyRecords"]:
        raise ValueError(f"Wrong record count: {path.name}")
    if any(len(row) != columns or not row[0] for row in records):
        raise ValueError(f"Unexpected CSV columns: {path.name}")
    return records


def _split_byzod_variants(raw_translation: str) -> list[str]:
    if "|" not in raw_translation:
        cleaned = raw_translation.strip()
        return [cleaned] if cleaned else []
    parts = [part.strip() for part in raw_translation.split("|") if part.strip()]
    return parts


def build() -> tuple[dict[str, object], dict[str, tuple[int, int]]]:
    raw_lock: object = json.loads((ROOT / "sources" / "upstream-lock.json").read_text(encoding="utf-8"))
    if not _is_str_dict(raw_lock):
        raise ValueError("Invalid upstream-lock.json")
    lock = raw_lock.get("keyword")
    if not _is_str_dict(lock):
        raise ValueError("Invalid upstream-lock keyword section")
    raw_files = lock.get("files")
    if not _is_obj_list(raw_files):
        raise ValueError("Invalid upstream-lock files list")

    files: dict[str, LockFileEntry] = {}
    lock_entries: list[LockFileEntry] = []
    for raw_file in raw_files:
        if not _is_str_dict(raw_file):
            raise ValueError("Invalid lock file entry")
        entry: LockFileEntry = {
            "filename": _expect_str(raw_file, "filename"),
            "bytes": _expect_int(raw_file, "bytes"),
            "sha256": _expect_str(raw_file, "sha256"),
            "nonemptyRecords": _expect_int(raw_file, "nonemptyRecords"),
        }
        files[entry["filename"]] = entry
        lock_entries.append(entry)

    by_key: dict[str, WorkingTag] = {}
    for canonical, category_id, count_raw, aliases_raw in read_csv(files["danbooru.csv"], 4):
        category = CATEGORIES.get(category_id, "Unknown")
        alias_limit = MAX_ARTIST_ALIASES if category == "Artist" else None
        item = WorkingTag(canonical=canonical, category=category, count=int(count_raw))
        for alias in aliases_raw.split(","):
            item.add_alias(alias, limit=alias_limit)
        by_key[canonical.casefold()] = item

    for filename in AMENORIRA_FILES:
        records = read_csv(files[filename], 6)
        for index, (canonical_raw, category_id, aliases_raw, zh_raw, count_raw, notes_raw) in enumerate(records):
            canonical = canonical_raw.strip()
            if index == 0 and canonical == "tag":
                continue
            category = CATEGORIES.get(category_id.strip(), "Unknown")
            alias_limit = MAX_ARTIST_ALIASES if category == "Artist" else None
            count = int(count_raw) if count_raw.strip().isdigit() else 0
            zh = zh_raw.strip()
            if category == "Artist" and zh.casefold() == canonical.casefold():
                zh = ""
            notes = notes_raw.strip()

            folded = canonical.casefold()
            existing = by_key.get(folded)
            if existing is None:
                existing = WorkingTag(canonical=canonical, category=category, count=count)
                by_key[folded] = existing
            else:
                if count > existing.count:
                    existing.count = count
                if existing.category == "Unknown" and category != "Unknown":
                    existing.category = category

            if zh:
                existing.translation = zh
            if notes:
                existing.wiki = notes
            for alias in aliases_raw.split("|"):
                existing.add_alias(alias, limit=alias_limit)

    for tag_raw, translation_raw in read_csv(files["Tags-zh-full-pack.csv"], 2):
        item = by_key.get(tag_raw.strip().casefold())
        if item is None:
            continue
        variants = _split_byzod_variants(translation_raw)
        if not variants:
            continue
        alias_limit = MAX_ARTIST_ALIASES if item.category == "Artist" else None
        if not item.translation:
            item.translation = variants[0]
            for extra in variants[1:]:
                item.add_alias(extra, limit=alias_limit)
        else:
            for variant in variants:
                item.add_alias(variant, limit=alias_limit)

    ordered = sorted(by_key.values(), key=lambda entry: (-entry.count, entry.canonical.casefold(), entry.canonical))
    stats: dict[str, tuple[int, int]] = {}
    rows: list[list[object]] = []
    for item in ordered:
        translated_total, total_count = stats.get(item.category, (0, 0))
        has_tr = 1 if item.translation else 0
        stats[item.category] = (translated_total + has_tr, total_count + 1)

        row: list[object] = [item.canonical, CATEGORY_INDEX.get(item.category, 5), item.count]
        translation = item.translation or ""
        wiki = item.wiki or ""
        if wiki:
            row.extend([item.aliases, translation, wiki])
        elif translation:
            row.extend([item.aliases, translation])
        elif item.aliases:
            row.append(item.aliases)
        rows.append(row)

    dictionary: dict[str, object] = {
        "format": "compact-v1",
        "revision": _expect_str(lock, "dictionaryRevision"),
        "categories": list(CATEGORY_ORDER),
        "source": [
            {"filename": item["filename"], "sha256": item["sha256"]}
            for item in lock_entries
        ],
        "rows": rows,
    }
    return dictionary, stats


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    _ = parser.add_argument("--check", action="store_true", help="Verify the existing build output")
    parsed = parser.parse_args()
    check_mode = bool(getattr(parsed, "check", False))
    dictionary, stats = build()
    if check_mode:
        existing: object = json.loads(OUTPUT.read_text(encoding="utf-8"))
        if existing != dictionary:
            raise SystemExit("Keyword dictionary differs from the locked sources")
    else:
        OUTPUT.parent.mkdir(parents=True, exist_ok=True)
        _ = OUTPUT.write_text(json.dumps(dictionary, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    total_translated = sum(tr for tr, _ in stats.values())
    total_tags = sum(total for _, total in stats.values())
    pct = (total_translated / total_tags * 100.0) if total_tags else 0.0
    print(f"{total_tags:,} tags, {total_translated:,} translated ({pct:.1f}%)")
    for category in sorted(stats):
        tr, total = stats[category]
        cat_pct = (tr / total * 100.0) if total else 0.0
        print(f"  {category}: {tr:,} / {total:,} ({cat_pct:.1f}%)")


if __name__ == "__main__":
    main()
