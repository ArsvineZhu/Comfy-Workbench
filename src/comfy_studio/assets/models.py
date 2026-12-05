from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class AssetRecord:
    sha256: str
    source_path: str
    width: int
    height: int
    mime_type: str
    size_bytes: int
    created_at: str
    updated_at: str


@dataclass(frozen=True, slots=True)
class AssetTagEntry:
    sha256: str
    category: str
    tag: str
    score: float


@dataclass(frozen=True, slots=True)
class PaletteSwatch:
    hex: str
    r: int
    g: int
    b: int
    fraction: float


@dataclass(frozen=True, slots=True)
class AssetPaletteRecord:
    sha256: str
    is_subject: bool
    coverage: float
    average_hex: str
    selected_average_hex: str
    swatches: tuple[PaletteSwatch, ...]
    updated_at: str


@dataclass(frozen=True, slots=True)
class LoraProjectRecord:
    name: str
    preset: str
    base_model: str
    trigger_word: str
    created_at: str
    updated_at: str


@dataclass(frozen=True, slots=True)
class LoraProjectItem:
    project_name: str
    sha256: str
    group_folder: str
    caption_override: str | None
    excluded: bool
    updated_at: str


@dataclass(frozen=True, slots=True)
class NsfwCacheRecord:
    cache_key: str
    mtime_ns: int
    size_bytes: int
    is_nsfw: bool
    level: str
    score: float
    source: str
    updated_at: str
