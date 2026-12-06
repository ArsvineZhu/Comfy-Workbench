"""SQLite persistence for content-addressed assets, tags, palettes, LoRA projects, and NSFW cache."""

from __future__ import annotations

import json
from collections.abc import Iterable, Sequence
from dataclasses import astuple
from pathlib import Path
from types import TracebackType
from typing import Self, cast

from comfy_studio.db import StudioDatabase
from comfy_studio.image_regions import MaskRect, parse_mask_rects

from .models import (
    AssetPaletteRecord,
    AssetRecord,
    AssetTagEntry,
    LoraProjectItem,
    LoraProjectRecord,
    NsfwCacheRecord,
    PaletteSwatch,
)

_SCHEMA = """
CREATE TABLE IF NOT EXISTS assets (
    sha256 TEXT PRIMARY KEY NOT NULL,
    source_path TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS vision_workspace (
    sha256 TEXT PRIMARY KEY NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    added_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS asset_watermark_regions (
    sha256 TEXT PRIMARY KEY NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    rects_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS asset_watermark_candidates (
    sha256 TEXT PRIMARY KEY NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    candidates_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS asset_character_colors (
    sha256 TEXT PRIMARY KEY NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    colors_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS asset_tags (
    sha256 TEXT NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    category TEXT NOT NULL,
    tag TEXT NOT NULL,
    score REAL NOT NULL,
    PRIMARY KEY (sha256, category, tag)
);
CREATE TABLE IF NOT EXISTS asset_palettes (
    sha256 TEXT NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    is_subject INTEGER NOT NULL,
    coverage REAL NOT NULL,
    average_hex TEXT NOT NULL,
    selected_average_hex TEXT NOT NULL,
    swatches TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (sha256, is_subject)
);
CREATE TABLE IF NOT EXISTS lora_projects (
    name TEXT PRIMARY KEY NOT NULL,
    preset TEXT NOT NULL,
    base_model TEXT NOT NULL,
    trigger_word TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lora_project_items (
    project_name TEXT NOT NULL REFERENCES lora_projects(name) ON DELETE CASCADE,
    sha256 TEXT NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    group_folder TEXT NOT NULL,
    caption_override TEXT,
    excluded INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project_name, sha256)
);
CREATE INDEX IF NOT EXISTS lora_items_sha256 ON lora_project_items(sha256);
CREATE TABLE IF NOT EXISTS media_nsfw_cache (
    cache_key TEXT PRIMARY KEY NOT NULL,
    mtime_ns INTEGER NOT NULL,
    size_bytes INTEGER NOT NULL,
    is_nsfw INTEGER NOT NULL,
    level TEXT NOT NULL,
    score REAL NOT NULL,
    source TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""

_UPSERT_NSFW_SQL = """
INSERT INTO media_nsfw_cache VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (cache_key) DO UPDATE SET mtime_ns = excluded.mtime_ns,
    size_bytes = excluded.size_bytes, is_nsfw = excluded.is_nsfw,
    level = excluded.level, score = excluded.score,
    source = excluded.source, updated_at = excluded.updated_at
"""


def _nsfw_params(record: NsfwCacheRecord) -> tuple[object, ...]:
    return (
        record.cache_key,
        record.mtime_ns,
        record.size_bytes,
        int(record.is_nsfw),
        record.level,
        record.score,
        record.source,
        record.updated_at,
    )


class AssetStore:
    def __init__(self, db_or_path: StudioDatabase | Path) -> None:
        self._owns_db = isinstance(db_or_path, Path)
        self._db = StudioDatabase(db_or_path) if isinstance(db_or_path, Path) else db_or_path
        try:
            self._db.ensure_schema("assets", _SCHEMA)
        except Exception:
            if self._owns_db:
                self._db.close()
            raise

    def close(self) -> None:
        if self._owns_db:
            self._db.close()

    def __enter__(self) -> Self:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc_value: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        self.close()

    def upsert_asset(self, record: AssetRecord) -> None:
        self._db.execute(
            """
            INSERT INTO assets VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (sha256) DO UPDATE SET source_path = excluded.source_path,
                width = excluded.width, height = excluded.height, mime_type = excluded.mime_type,
                size_bytes = excluded.size_bytes, updated_at = excluded.updated_at
            """,
            astuple(record),
        )

    def get_asset(self, sha256: str) -> AssetRecord | None:
        row = cast(
            tuple[str, str, int, int, str, int, str, str] | None,
            self._db.query_one("SELECT * FROM assets WHERE sha256 = ?", (sha256,)),
        )
        return AssetRecord(*row) if row is not None else None

    def get_assets(self, sha256s: Iterable[str]) -> dict[str, AssetRecord]:
        keys = tuple(dict.fromkeys(sha256s))
        if not keys:
            return {}
        rows = cast(
            list[tuple[str, str, int, int, str, int, str, str]],
            self._db.query_all(
                "SELECT * FROM assets WHERE sha256 IN (SELECT value FROM json_each(?))",
                (json.dumps(keys),),
            ),
        )
        return {row[0]: AssetRecord(*row) for row in rows}

    def list_assets(self) -> list[AssetRecord]:
        rows = cast(
            list[tuple[str, str, int, int, str, int, str, str]],
            self._db.query_all("SELECT * FROM assets ORDER BY created_at DESC, sha256"),
        )
        return [AssetRecord(*row) for row in rows]

    def list_vision_assets(self) -> list[AssetRecord]:
        rows = cast(
            list[tuple[str, str, int, int, str, int, str, str]],
            self._db.query_all(
                "SELECT a.* FROM assets a JOIN vision_workspace w ON w.sha256 = a.sha256 "
                "ORDER BY w.added_at DESC, a.sha256"
            ),
        )
        return [AssetRecord(*row) for row in rows]

    def add_vision_asset(self, sha256: str, added_at: str) -> None:
        self._db.execute(
            "INSERT INTO vision_workspace VALUES (?, ?) "
            "ON CONFLICT (sha256) DO UPDATE SET added_at = excluded.added_at",
            (sha256, added_at),
        )

    def remove_vision_asset(self, sha256: str) -> None:
        self._db.execute("DELETE FROM vision_workspace WHERE sha256 = ?", (sha256,))

    def get_watermark_regions(self, sha256: str) -> list[MaskRect]:
        row = cast(
            tuple[str] | None,
            self._db.query_one("SELECT rects_json FROM asset_watermark_regions WHERE sha256 = ?", (sha256,)),
        )
        return parse_mask_rects(json.loads(row[0])) if row else []

    def get_character_colors(self, sha256: str) -> list[str] | None:
        row = cast(
            tuple[str] | None,
            self._db.query_one("SELECT colors_json FROM asset_character_colors WHERE sha256 = ?", (sha256,)),
        )
        return cast(list[str], json.loads(row[0])) if row else None

    def set_character_colors(self, sha256: str, colors: Sequence[str], updated_at: str) -> None:
        self._db.execute(
            "INSERT INTO asset_character_colors VALUES (?, ?, ?) "
            "ON CONFLICT (sha256) DO UPDATE SET colors_json = excluded.colors_json, updated_at = excluded.updated_at",
            (sha256, json.dumps(list(colors)), updated_at),
        )

    def set_watermark_regions(self, sha256: str, rects: Sequence[MaskRect], updated_at: str) -> None:
        if not rects:
            self._db.execute("DELETE FROM asset_watermark_regions WHERE sha256 = ?", (sha256,))
            return
        self._db.execute(
            "INSERT INTO asset_watermark_regions VALUES (?, ?, ?) "
            "ON CONFLICT (sha256) DO UPDATE SET rects_json = excluded.rects_json, updated_at = excluded.updated_at",
            (sha256, json.dumps([rect.to_dict() for rect in rects]), updated_at),
        )

    def get_watermark_candidates(self, sha256: str) -> list[dict[str, float]] | None:
        row = cast(
            tuple[str] | None,
            self._db.query_one("SELECT candidates_json FROM asset_watermark_candidates WHERE sha256 = ?", (sha256,)),
        )
        return cast(list[dict[str, float]], json.loads(row[0])) if row else None

    def get_watermark_candidates_many(self, sha256s: Iterable[str]) -> dict[str, list[dict[str, float]]]:
        keys = tuple(dict.fromkeys(sha256s))
        if not keys:
            return {}
        rows = cast(
            list[tuple[str, str]],
            self._db.query_all(
                "SELECT sha256, candidates_json FROM asset_watermark_candidates "
                "WHERE sha256 IN (SELECT value FROM json_each(?))",
                (json.dumps(keys),),
            ),
        )
        return {sha: cast(list[dict[str, float]], json.loads(payload)) for sha, payload in rows}

    def set_watermark_candidates(self, sha256: str, candidates: Sequence[dict[str, float]], updated_at: str) -> None:
        self._db.execute(
            "INSERT INTO asset_watermark_candidates VALUES (?, ?, ?) "
            "ON CONFLICT (sha256) DO UPDATE SET candidates_json = excluded.candidates_json, "
            "updated_at = excluded.updated_at",
            (sha256, json.dumps(list(candidates)), updated_at),
        )

    def clear_watermark_candidates(self, sha256: str) -> None:
        self._db.execute("DELETE FROM asset_watermark_candidates WHERE sha256 = ?", (sha256,))

    def delete_asset(self, sha256: str) -> None:
        self._db.execute("DELETE FROM assets WHERE sha256 = ?", (sha256,))

    def is_asset_referenced(self, sha256: str) -> bool:
        row = cast(
            tuple[int] | None,
            self._db.query_one("SELECT EXISTS(SELECT 1 FROM lora_project_items WHERE sha256 = ?)", (sha256,)),
        )
        return bool(row and row[0])

    def replace_asset_tags(self, sha256: str, entries: Iterable[AssetTagEntry]) -> None:
        tags = tuple(entries)
        if any(entry.sha256 != sha256 for entry in tags):
            raise ValueError("All tags must belong to the asset being updated.")
        with self._db.transaction() as conn:
            conn.execute("DELETE FROM asset_tags WHERE sha256 = ?", (sha256,))
            conn.executemany("INSERT INTO asset_tags VALUES (?, ?, ?, ?)", (astuple(entry) for entry in tags))

    def get_asset_tags(self, sha256: str) -> list[AssetTagEntry]:
        rows = cast(
            list[tuple[str, str, str, float]],
            self._db.query_all(
                "SELECT * FROM asset_tags WHERE sha256 = ? ORDER BY category, score DESC, tag",
                (sha256,),
            ),
        )
        return [AssetTagEntry(*row) for row in rows]

    def upsert_asset_palette(self, record: AssetPaletteRecord) -> None:
        self._db.execute(
            """
            INSERT INTO asset_palettes VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (sha256, is_subject) DO UPDATE SET coverage = excluded.coverage,
                average_hex = excluded.average_hex, selected_average_hex = excluded.selected_average_hex,
                swatches = excluded.swatches, updated_at = excluded.updated_at
            """,
            (
                record.sha256,
                record.is_subject,
                record.coverage,
                record.average_hex,
                record.selected_average_hex,
                json.dumps([astuple(swatch) for swatch in record.swatches]),
                record.updated_at,
            ),
        )

    def get_asset_palette(self, sha256: str, is_subject: bool = False) -> AssetPaletteRecord | None:
        row = cast(
            tuple[str, int, float, str, str, str, str] | None,
            self._db.query_one(
                "SELECT * FROM asset_palettes WHERE sha256 = ? AND is_subject = ?",
                (sha256, is_subject),
            ),
        )
        if row is None:
            return None
        _, subject, coverage, average_hex, selected_average_hex, payload, updated_at = row
        swatches = cast(list[tuple[str, int, int, int, float]], json.loads(payload))
        return AssetPaletteRecord(
            sha256,
            bool(subject),
            coverage,
            average_hex,
            selected_average_hex,
            tuple(PaletteSwatch(*swatch) for swatch in swatches),
            updated_at,
        )

    def upsert_lora_project(self, record: LoraProjectRecord) -> None:
        self._db.execute(
            """
            INSERT INTO lora_projects VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT (name) DO UPDATE SET preset = excluded.preset, base_model = excluded.base_model,
                trigger_word = excluded.trigger_word, updated_at = excluded.updated_at
            """,
            astuple(record),
        )

    def get_lora_project(self, name: str) -> LoraProjectRecord | None:
        row = cast(
            tuple[str, str, str, str, str, str] | None,
            self._db.query_one("SELECT * FROM lora_projects WHERE name = ?", (name,)),
        )
        return LoraProjectRecord(*row) if row is not None else None

    def list_lora_projects(self) -> list[tuple[LoraProjectRecord, int]]:
        rows = cast(
            list[tuple[str, str, str, str, str, str, int]],
            self._db.query_all(
                "SELECT p.name, p.preset, p.base_model, p.trigger_word, p.created_at, p.updated_at, "
                "(SELECT COUNT(*) FROM lora_project_items i WHERE i.project_name = p.name) "
                "FROM lora_projects p ORDER BY p.updated_at DESC, p.name"
            ),
        )
        return [(LoraProjectRecord(n, pr, bm, tw, ca, ua), int(cnt)) for n, pr, bm, tw, ca, ua, cnt in rows]

    def touch_lora_project(self, name: str, updated_at: str) -> None:
        self._db.execute("UPDATE lora_projects SET updated_at = ? WHERE name = ?", (updated_at, name))

    def upsert_lora_item(self, item: LoraProjectItem) -> None:
        self._db.execute(
            """
            INSERT INTO lora_project_items VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT (project_name, sha256) DO UPDATE SET group_folder = excluded.group_folder,
                caption_override = excluded.caption_override, excluded = excluded.excluded,
                updated_at = excluded.updated_at
            """,
            astuple(item),
        )

    def get_lora_item(self, project_name: str, sha256: str) -> LoraProjectItem | None:
        row = cast(
            tuple[str, str, str, str | None, int, str] | None,
            self._db.query_one(
                "SELECT * FROM lora_project_items WHERE project_name = ? AND sha256 = ?",
                (project_name, sha256),
            ),
        )
        if row is None:
            return None
        name, item_sha, folder, caption, excluded, updated_at = row
        return LoraProjectItem(name, item_sha, folder, caption, bool(excluded), updated_at)

    def count_lora_items(self, project_name: str) -> int:
        row = cast(
            tuple[int],
            self._db.query_one(
                "SELECT COUNT(*) FROM lora_project_items WHERE project_name = ?",
                (project_name,),
            ),
        )
        return int(row[0])

    def list_lora_items(self, project_name: str) -> list[LoraProjectItem]:
        rows = cast(
            list[tuple[str, str, str, str | None, int, str]],
            self._db.query_all(
                "SELECT * FROM lora_project_items WHERE project_name = ? ORDER BY group_folder, sha256",
                (project_name,),
            ),
        )
        return [
            LoraProjectItem(name, sha256, folder, caption, bool(excluded), updated_at)
            for name, sha256, folder, caption, excluded, updated_at in rows
        ]

    def delete_lora_item(self, project_name: str, sha256: str) -> None:
        self._db.execute(
            "DELETE FROM lora_project_items WHERE project_name = ? AND sha256 = ?",
            (project_name, sha256),
        )

    def get_asset_tags_many(self, sha256s: Iterable[str]) -> dict[str, list[AssetTagEntry]]:
        keys = [s for s in sha256s if s]
        out: dict[str, list[AssetTagEntry]] = {}
        if not keys:
            return out
        rows = cast(
            list[tuple[str, str, str, float]],
            self._db.query_all(
                "SELECT * FROM asset_tags WHERE sha256 IN (SELECT value FROM json_each(?)) "
                "ORDER BY sha256, category, score DESC, tag",
                (json.dumps(keys),),
            ),
        )
        for row in rows:
            entry = AssetTagEntry(*row)
            out.setdefault(entry.sha256, []).append(entry)
        return out

    def get_nsfw_cache_many(self, cache_keys: Iterable[str]) -> dict[str, NsfwCacheRecord]:
        keys = [k for k in cache_keys if k]
        if not keys:
            return {}
        rows = cast(
            list[tuple[str, int, int, int, str, float, str, str]],
            self._db.query_all(
                "SELECT * FROM media_nsfw_cache WHERE cache_key IN (SELECT value FROM json_each(?))",
                (json.dumps(keys),),
            ),
        )
        return {
            row[0]: NsfwCacheRecord(row[0], row[1], row[2], bool(row[3]), row[4], row[5], row[6], row[7])
            for row in rows
        }

    def upsert_nsfw_cache(self, record: NsfwCacheRecord) -> None:
        self._db.execute(_UPSERT_NSFW_SQL, _nsfw_params(record))

    def upsert_nsfw_cache_many(self, records: Sequence[NsfwCacheRecord]) -> None:
        if not records:
            return
        self._db.executemany(_UPSERT_NSFW_SQL, (_nsfw_params(rec) for rec in records))
