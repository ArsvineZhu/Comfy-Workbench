"""Project layout discovery, configuration loading, and shared tag helpers."""

from __future__ import annotations

import hashlib
import json
import sys
import tomllib
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from functools import lru_cache
from os import stat_result
from pathlib import Path
from stat import S_ISREG
from typing import cast

from comfy_studio.paths import (
    atomic_write_json as atomic_write_json,
)
from comfy_studio.paths import (
    atomic_write_text as atomic_write_text,
)
from comfy_studio.paths import (
    safe_rel_path,
)
from comfy_studio.tags import normalize_lora_tag as normalize_tag

from .quick_tags import QuickTagGroup, parse_quick_tag_groups

IMAGE_SUFFIXES = frozenset({".png", ".jpg", ".jpeg", ".webp", ".bmp"})
CONFIGS_DIR = Path(__file__).resolve().parent / "configs"
REMOTE_DIR = Path(__file__).resolve().parent / "remote"
DEFAULT_DRIVE_ROOT = "/content/drive/MyDrive/ComfyUI_Cloud"
DEFAULT_LORA_CLOUD_ROOT = f"{DEFAULT_DRIVE_ROOT}/lora_training"

_DEFAULT_EXCLUDE_HEADER = (
    "# List relative paths under 01_raw/ (e.g. char_a/dup_02.png) or exact filenames to exclude.\n"
    "# Lines starting with # are ignored.\n"
)


@dataclass(frozen=True, slots=True)
class ProjectConfig:
    name: str
    preset: str = "locon"
    base_model: str = "waiIllustriousSDXL_v170.safetensors"
    prediction_type: str = "eps"
    general_threshold: float = 0.26
    raw_threshold: float = 0.10
    max_long_side: int = 2048
    min_short_side_warn: int = 512
    char_quota_warn_pct: float = 12.0
    target_steps: int = 2000
    effective_batch: int = 4
    dhash_max_distance: int = 8
    extra_blacklist: tuple[str, ...] = ()
    keep_tags: tuple[str, ...] = ()
    trigger_word: str = ""
    network_dim: int | None = None
    network_alpha: int | None = None
    conv_dim: int | None = None
    conv_alpha: int | None = None
    unet_lr: float | None = None
    quick_tag_groups: tuple[QuickTagGroup, ...] | None = None


@dataclass(frozen=True, slots=True)
class RawImage:
    path: Path
    rel_path: str
    group_folder: str
    sha256: str
    size_bytes: int


@dataclass(frozen=True, slots=True)
class ProjectPaths:
    root: Path
    raw_dir: Path = field(init=False)
    dataset_dir: Path = field(init=False)
    dataset_subset_dir: Path = field(init=False)
    reports_dir: Path = field(init=False)
    output_dir: Path = field(init=False)
    checkpoints_dir: Path = field(init=False)
    logs_dir: Path = field(init=False)
    state_dir: Path = field(init=False)
    config_file: Path = field(init=False)
    raw_tags_file: Path = field(init=False)
    audit_report_file: Path = field(init=False)
    exclude_file: Path = field(init=False)
    dataset_manifest_file: Path = field(init=False)
    watermark_masks_file: Path = field(init=False)

    def __post_init__(self) -> None:
        root = self.root
        object.__setattr__(self, "raw_dir", root / "01_raw")
        object.__setattr__(self, "dataset_dir", root / "02_dataset")
        object.__setattr__(self, "dataset_subset_dir", root / "02_dataset" / "1_style")
        object.__setattr__(self, "reports_dir", root / "03_reports")
        object.__setattr__(self, "output_dir", root / "04_output")
        object.__setattr__(self, "checkpoints_dir", root / "04_output" / "checkpoints")
        object.__setattr__(self, "logs_dir", root / "04_output" / "logs")
        object.__setattr__(self, "state_dir", root / "04_output" / "state")
        object.__setattr__(self, "config_file", root / "project.toml")
        object.__setattr__(self, "raw_tags_file", root / "03_reports" / "raw_tags.json")
        object.__setattr__(self, "audit_report_file", root / "03_reports" / "audit_report.md")
        object.__setattr__(self, "exclude_file", root / "03_reports" / "exclude.txt")
        object.__setattr__(self, "dataset_manifest_file", root / "03_reports" / "dataset_manifest.json")
        object.__setattr__(self, "watermark_masks_file", root / "03_reports" / "watermark_masks.json")


def load_word_list(path: Path) -> set[str]:
    if not path.is_file():
        return set()
    words: set[str] = set()
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.split("#", 1)[0].strip()
        if line:
            words.add(normalize_tag(line))
    return words


def build_blacklist(cfg: ProjectConfig, configs_dir: Path = CONFIGS_DIR) -> set[str]:
    blacklist = load_word_list(configs_dir / "tag_blacklist.txt")
    blacklist.update(normalize_tag(item) for item in cfg.extra_blacklist if item.strip())
    keep = {normalize_tag(item) for item in cfg.keep_tags if item.strip()}
    return blacklist - keep


def infer_prediction_type(base_model: str, explicit: str | None = None) -> str:
    if explicit is not None and explicit.strip():
        norm = explicit.strip().lower()
        if norm not in {"eps", "v_prediction"}:
            raise ValueError("prediction_type must be 'eps' or 'v_prediction'")
        return norm
    return "v_prediction" if "vpred" in base_model.casefold() else "eps"


def default_project_toml(
    name: str,
    *,
    preset: str = "locon",
    base_model: str = "waiIllustriousSDXL_v170.safetensors",
    prediction_type: str | None = None,
) -> str:
    pred = infer_prediction_type(base_model, prediction_type)
    return (
        f'name = "{name}"\n'
        f'preset = "{preset}"\n'
        f"base_model = {json.dumps(base_model, ensure_ascii=False)}\n"
        f'prediction_type = "{pred}"\n'
        "general_threshold = 0.26\n"
        "raw_threshold = 0.10\n"
        "max_long_side = 2048\n"
        "min_short_side_warn = 512\n"
        "char_quota_warn_pct = 12.0\n"
        "target_steps = 2000\n"
        "effective_batch = 4\n"
        "dhash_max_distance = 8\n"
        "extra_blacklist = []\n"
        "keep_tags = []\n"
        'trigger_word = ""\n'
    )


def ensure_project_dirs(project_dir: Path) -> ProjectPaths:
    paths = ProjectPaths(project_dir.resolve())
    for directory in (
        paths.raw_dir,
        paths.dataset_subset_dir,
        paths.reports_dir,
        paths.output_dir,
        paths.checkpoints_dir,
        paths.logs_dir,
        paths.state_dir,
    ):
        directory.mkdir(parents=True, exist_ok=True)
    return paths


def init_project(
    project_dir: Path,
    *,
    name: str | None = None,
    preset: str = "locon",
    base_model: str = "waiIllustriousSDXL_v170.safetensors",
    prediction_type: str | None = None,
) -> ProjectPaths:
    paths = ensure_project_dirs(project_dir)
    proj_name = name or paths.root.name
    if not paths.config_file.is_file():
        atomic_write_text(
            paths.config_file,
            default_project_toml(proj_name, preset=preset, base_model=base_model, prediction_type=prediction_type),
        )
    if not paths.exclude_file.is_file():
        atomic_write_text(paths.exclude_file, _DEFAULT_EXCLUDE_HEADER)
    return paths


def load_project_config(project_dir: Path) -> ProjectConfig:
    paths = ProjectPaths(project_dir.resolve())
    if not paths.config_file.is_file():
        return ProjectConfig(name=paths.root.name)
    raw = tomllib.loads(paths.config_file.read_text(encoding="utf-8"))
    base_model = str(raw.get("base_model", "waiIllustriousSDXL_v170.safetensors"))
    pred_raw = raw.get("prediction_type")
    prediction_type = infer_prediction_type(base_model, str(pred_raw) if pred_raw is not None else None)
    return ProjectConfig(
        name=str(raw.get("name", paths.root.name)),
        preset=str(raw.get("preset", "locon")),
        base_model=base_model,
        prediction_type=prediction_type,
        general_threshold=float(raw.get("general_threshold", 0.26)),
        raw_threshold=float(raw.get("raw_threshold", 0.10)),
        max_long_side=int(raw.get("max_long_side", 2048)),
        min_short_side_warn=int(raw.get("min_short_side_warn", 512)),
        char_quota_warn_pct=float(raw.get("char_quota_warn_pct", 12.0)),
        target_steps=int(raw.get("target_steps", 2000)),
        effective_batch=int(raw.get("effective_batch", 4)),
        dhash_max_distance=int(raw.get("dhash_max_distance", 8)),
        extra_blacklist=tuple(str(item) for item in raw.get("extra_blacklist", [])),
        keep_tags=tuple(str(item) for item in raw.get("keep_tags", [])),
        trigger_word=str(raw.get("trigger_word", "")),
        network_dim=int(raw["network_dim"]) if raw.get("network_dim") is not None else None,
        network_alpha=int(raw["network_alpha"]) if raw.get("network_alpha") is not None else None,
        conv_dim=int(raw["conv_dim"]) if raw.get("conv_dim") is not None else None,
        conv_alpha=int(raw["conv_alpha"]) if raw.get("conv_alpha") is not None else None,
        unet_lr=float(raw["unet_lr"]) if raw.get("unet_lr") is not None else None,
        quick_tag_groups=parse_quick_tag_groups(raw.get("quick_tag_groups"), strict=False)
        if "quick_tag_groups" in raw
        else None,
    )


def update_project_toml_keys(project_dir: Path, updates: Mapping[str, str | None]) -> None:
    """Atomically set or remove top-level keys in `project.toml` while preserving unrelated lines."""
    paths = ProjectPaths(project_dir.resolve())
    lines = paths.config_file.read_text(encoding="utf-8").splitlines() if paths.config_file.is_file() else []
    for key, value_literal in updates.items():
        prefix = f"{key} ="
        next_lines: list[str] = []
        replaced = False
        for line in lines:
            if line.lstrip().startswith(prefix):
                if value_literal is not None:
                    next_lines.append(f"{key} = {value_literal}")
                replaced = True
            else:
                next_lines.append(line)
        if not replaced and value_literal is not None:
            next_lines.append(f"{key} = {value_literal}")
        lines = next_lines
    atomic_write_text(paths.config_file, ("\n".join(lines).rstrip() + "\n") if lines else "")


def persist_project_target_steps(project_dir: Path, target_steps: int) -> None:
    """Persist updated `target_steps` in `project.toml` while preserving unrelated keys."""
    if isinstance(target_steps, bool) or not 50 <= target_steps <= 50000:
        raise ValueError("target_steps must be between 50 and 50000")
    paths = ProjectPaths(project_dir.resolve())
    if paths.config_file.is_file():
        update_project_toml_keys(project_dir, {"target_steps": repr(int(target_steps))})


def normalize_raw_rel_path(raw_rel: str, raw_dir: Path | None = None) -> tuple[str, Path | None]:
    """Normalize a relative `01_raw/` path and verify containment when `raw_dir` is provided."""
    return safe_rel_path(raw_rel, root=raw_dir)


def update_exclude_file(project_dir: Path, rel_paths: Iterable[str], *, exclude: bool) -> None:
    """Add or remove normalized relative paths in `03_reports/exclude.txt`."""
    paths = ProjectPaths(project_dir.resolve())
    norms = [normalize_raw_rel_path(rel)[0] for rel in rel_paths]
    if not norms:
        return
    remove_fold = {n.casefold() for n in norms}
    lines = paths.exclude_file.read_text(encoding="utf-8").splitlines() if paths.exclude_file.is_file() else []
    filtered = [
        line
        for line in lines
        if line.split("#", 1)[0].strip().replace("\\", "/").removeprefix("./").casefold() not in remove_fold
    ]
    if exclude:
        filtered.extend(norms)
    atomic_write_text(paths.exclude_file, "\n".join(filtered).rstrip() + "\n")


def load_exclude_set(project_dir: Path) -> set[str]:
    paths = ProjectPaths(project_dir.resolve())
    if not paths.exclude_file.is_file():
        return set()
    entries: set[str] = set()
    for raw_line in paths.exclude_file.read_text(encoding="utf-8").splitlines():
        line = raw_line.split("#", 1)[0].strip().replace("\\", "/")
        line = line.removeprefix("./")
        if line:
            entries.add(line.casefold())
    return entries


def is_excluded(rel_path: str, exclude_set: set[str]) -> bool:
    if not exclude_set:
        return False
    norm = rel_path.replace("\\", "/").casefold()
    return norm in exclude_set or Path(norm).name in exclude_set


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


if sys.platform == "win32":
    import ctypes
    import msvcrt
    from ctypes import wintypes

    class _FileBasicInfo(ctypes.Structure):
        _fields_ = (
            ("creation_time", ctypes.c_int64),
            ("last_access_time", ctypes.c_int64),
            ("last_write_time", ctypes.c_int64),
            ("change_time", ctypes.c_int64),
            ("file_attributes", wintypes.DWORD),
        )
        change_time: int

    _FILE_BASIC_INFO = 0  # FILE_INFO_BY_HANDLE_CLASS.FileBasicInfo
    _kernel32 = ctypes.WinDLL("kernel32")
    _get_file_info = _kernel32.GetFileInformationByHandleEx
    _get_file_info.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.POINTER(_FileBasicInfo), wintypes.DWORD)
    _get_file_info.restype = wintypes.BOOL
    _get_volume_info = _kernel32.GetVolumeInformationByHandleW
    _get_volume_info.argtypes = (
        wintypes.HANDLE,
        wintypes.LPWSTR,
        wintypes.DWORD,
        wintypes.LPDWORD,
        wintypes.LPDWORD,
        wintypes.LPDWORD,
        wintypes.LPWSTR,
        wintypes.DWORD,
    )
    _get_volume_info.restype = wintypes.BOOL

    def _windows_file_change_time(path: Path, st: stat_result, supported_volumes: dict[int, bool]) -> int | None:
        # Windows st_ctime is creation time. NTFS and ReFS expose independent ChangeTime.
        supported = supported_volumes.get(st.st_dev)
        if supported is False:
            return None
        with path.open("rb") as stream:
            handle = msvcrt.get_osfhandle(stream.fileno())
            if supported is None:
                filesystem = ctypes.create_unicode_buffer(32)
                supported = bool(
                    _get_volume_info(handle, None, 0, None, None, None, filesystem, len(filesystem))
                    and filesystem.value.casefold() in {"ntfs", "refs"}
                )
                supported_volumes[st.st_dev] = supported
                if not supported:
                    return None
            info = _FileBasicInfo()
            if (
                _get_file_info(handle, _FILE_BASIC_INFO, ctypes.byref(info), ctypes.sizeof(info))
                and info.change_time > 0
            ):
                return info.change_time
        return None


@lru_cache(maxsize=16384)
def _cached_raw_image_digest(path: Path, _signature: tuple[int, int, int, int, int]) -> str:
    return sha256_file(path)


def discover_raw_images(project_dir: Path) -> list[RawImage]:
    paths = ProjectPaths(project_dir.resolve())
    if not paths.raw_dir.is_dir():
        return []
    found: list[RawImage] = []
    supported_volumes: dict[int, bool] = {}
    for candidate in sorted(paths.raw_dir.rglob("*"), key=lambda p: p.as_posix().casefold()):
        if candidate.suffix.lower() not in IMAGE_SUFFIXES:
            continue
        rel = candidate.relative_to(paths.raw_dir)
        if any(part.startswith(".") for part in rel.parts):
            continue
        try:
            st = candidate.stat()
        except OSError:
            continue
        if not S_ISREG(st.st_mode):
            continue
        try:
            change_time = (
                _windows_file_change_time(candidate, st, supported_volumes)
                if sys.platform == "win32"
                else st.st_ctime_ns
            )
            digest = (
                sha256_file(candidate)
                if change_time is None
                else _cached_raw_image_digest(
                    candidate, (st.st_ino, st.st_dev, st.st_mtime_ns, change_time, st.st_size)
                )
            )
        except FileNotFoundError:
            continue
        rel_posix = rel.as_posix()
        group = rel.parts[0] if len(rel.parts) > 1 else "_root"
        found.append(
            RawImage(
                path=candidate,
                rel_path=rel_posix,
                group_folder=group,
                sha256=digest,
                size_bytes=st.st_size,
            )
        )
    return found


def load_raw_tags_cache(project_dir: Path) -> dict[str, dict[str, object]]:
    paths = ProjectPaths(project_dir.resolve())
    if not paths.raw_tags_file.is_file():
        return {}
    try:
        raw: object = json.loads(paths.raw_tags_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    items = cast(dict[str, object], raw).get("images")
    if not isinstance(items, dict):
        return {}
    return {
        str(k): cast(dict[str, object], v) for k, v in cast(dict[str, object], items).items() if isinstance(v, dict)
    }
