"""Strict data models, JSON/TOML narrowing helpers, and TypedDict contracts for comfy-kit."""

from __future__ import annotations

import pathlib
from dataclasses import dataclass, field
from typing import TypedDict, cast


def as_table(value: object, ctx: str = "value") -> dict[str, object]:
    if not isinstance(value, dict):
        raise ValueError(f"Expected mapping for {ctx}, got {type(value).__name__}")
    raw = cast(dict[object, object], value)
    out: dict[str, object] = {}
    for k, v in raw.items():
        if not isinstance(k, str):
            raise ValueError(f"Expected string key in {ctx}, got {type(k).__name__}")
        out[k] = v
    return out


def as_opt_table(value: object, ctx: str = "value") -> dict[str, object] | None:
    if isinstance(value, dict):
        return as_table(cast(object, value), ctx)
    return None


def as_list(value: object, ctx: str = "value") -> list[object]:
    if not isinstance(value, list):
        raise ValueError(f"Expected list for {ctx}, got {type(value).__name__}")
    return list(cast(list[object], value))


def as_opt_list(value: object) -> list[object] | None:
    if isinstance(value, list):
        return list(cast(list[object], value))
    return None


def as_seq(value: object) -> list[object] | None:
    if isinstance(value, (list, tuple)):
        return list(cast(list[object] | tuple[object, ...], value))
    return None


def as_table_list(value: object, ctx: str = "value") -> list[dict[str, object]]:
    return [as_table(item, f"{ctx}[{idx}]") for idx, item in enumerate(as_list(value, ctx))]


def as_str(value: object, ctx: str = "value") -> str:
    if not isinstance(value, str):
        raise ValueError(f"Expected string for {ctx}, got {type(value).__name__}")
    return value


def as_int(value: object, ctx: str = "value") -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"Expected integer for {ctx}, got {type(value).__name__}")
    return value


def as_float(value: object, ctx: str = "value") -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"Expected number for {ctx}, got {type(value).__name__}")
    return float(value)


def as_bool(value: object, ctx: str = "value") -> bool:
    if not isinstance(value, bool):
        raise ValueError(f"Expected boolean for {ctx}, got {type(value).__name__}")
    return value


def as_str_list(value: object, ctx: str = "value") -> list[str]:
    return [as_str(item, f"{ctx}[{idx}]") for idx, item in enumerate(as_list(value, ctx))]


@dataclass(frozen=True)
class RepoConfig:
    github: str
    release_tag: str


@dataclass(frozen=True)
class RuntimeConfig:
    python_version: str
    cuda_default: str
    cuda_fallback: str
    pytorch_index_cu130: str
    pytorch_index_cu128: str
    min_nvidia_driver_cu130: str
    torch_packages: list[str]

    def index_url_for(self, cuda: str) -> str:
        c = cuda.lower().strip()
        if c == "cu130":
            return self.pytorch_index_cu130
        if c == "cu128":
            return self.pytorch_index_cu128
        raise ValueError(f"Unsupported CUDA target '{cuda}'; choose 'cu130' or 'cu128'.")


@dataclass(frozen=True)
class CustomNodeSpec:
    name: str
    repo: str
    commit: str
    recursive: bool = False


@dataclass(frozen=True)
class ModelSpec:
    id: str
    dest: str
    save_as: str
    source: str
    group: str
    bytes: int
    sha256: str
    url: str = ""
    release_asset: str = ""

    @property
    def rel_path(self) -> pathlib.Path:
        return pathlib.Path(self.dest) / self.save_as

    @property
    def sub_dest(self) -> pathlib.Path:
        return pathlib.Path(self.dest.removeprefix("models/"))

    @property
    def rel_posix(self) -> str:
        return f"{self.dest}/{self.save_as}".replace("\\", "/")


@dataclass(frozen=True)
class SyncConfig:
    prompt_ide_files: list[str]
    prompt_ide_dirs: list[str]
    workflows: list[str]


@dataclass(frozen=True)
class VerifyConfig:
    required_nodes: list[str]
    workflows: list[str]
    required_models: dict[str, list[str]]


@dataclass(frozen=True)
class LocalConfig:
    mode: str
    runtime_dir: pathlib.Path
    comfy_root: pathlib.Path
    models_root: pathlib.Path
    venv_dir: pathlib.Path
    python_exe: pathlib.Path
    cuda: str
    sync_ide_from_local: bool
    hf_endpoint: str
    github_token: str


@dataclass(frozen=True)
class ColabConfig:
    gpu: str
    session: str
    local_port: int
    remote_port: int
    drive_root: str
    remote_comfy_root: str
    remote_nvme_models: str
    ssh_key_path: pathlib.Path
    staging_root: pathlib.Path
    stage_models_to_nvme: bool
    ephemeral_output: bool
    persist_prompt_ide: bool
    pin_commits: bool


@dataclass(frozen=True)
class KitConfig:
    repo_root: pathlib.Path
    manifest_path: pathlib.Path
    local_config_path: pathlib.Path | None
    repo: RepoConfig
    runtime: RuntimeConfig
    comfyui_repo: str
    comfyui_commit: str
    comfyui_version: str
    custom_nodes: list[CustomNodeSpec]
    bundled_nodes: list[str]
    node_pip_deps: list[str]
    sync: SyncConfig
    verify: VerifyConfig
    models: list[ModelSpec]
    local: LocalConfig
    colab: ColabConfig

    @property
    def hf_models(self) -> list[ModelSpec]:
        return [m for m in self.models if m.source == "hf"]

    @property
    def release_models(self) -> list[ModelSpec]:
        return [m for m in self.models if m.source == "github_release"]


class CustomNodePayload(TypedDict):
    name: str
    repo: str
    commit: str
    recursive: bool


class HfModelPayload(TypedDict):
    id: str
    dest: str
    save_as: str
    url: str
    bytes: int
    sha256: str


class RemotePayload(TypedDict):
    drive_root: str
    remote_comfy_root: str
    remote_nvme_models: str
    pin_commits: bool
    stage_models_to_nvme: bool
    ephemeral_output: bool
    persist_prompt_ide: bool
    remote_port: int
    verify_existing_sha256: bool
    restart_comfyui: bool
    comfyui_repo: str
    comfyui_commit: str
    custom_nodes: list[CustomNodePayload]
    node_pip_deps: list[str]
    fineknobs_fallback: str
    hf_models: list[HfModelPayload]


class SetupResult(TypedDict, total=False):
    mode: str
    cuda: str
    comfy_root: str
    linked_nodes: list[str]
    copied_workflows: list[str]
    kept_workflows: list[str]


class SyncLocalResult(TypedDict):
    workflows: list[str]
    prompt_ide_files: int
    prompt_ide_skipped: str
    fineknobs: bool


class ModelSyncResult(TypedDict):
    models_root: str
    skipped: list[str]
    downloaded: list[str]
    missing: list[str]


class ModelImportResult(TypedDict):
    imported: list[str]
    already_ok: list[str]
    unmatched_same_size: list[str]


class ReleaseAssetItem(TypedDict):
    id: str
    asset_name: str
    save_as: str
    expected_bytes: int
    remote_bytes: int | None
    ok: bool


class PublishReleaseResult(TypedDict):
    repo: str
    release_tag: str
    release_exists: bool
    uploaded: list[str]
    skipped: list[str]
    total_assets: int


class ReleaseStatusResult(TypedDict):
    repo: str
    release_tag: str
    release_exists: bool
    assets: list[ReleaseAssetItem]
    missing: list[str]


class StagingSyncResult(TypedDict):
    staging_root: str
    workflows: list[str]
    prompt_ide_files: int
    prompt_ide_mb: float
    fineknobs: bool


class LiveSyncResult(TypedDict):
    archive_mb: float
    workflows: list[str]
    prompt_ide_files: int
    fineknobs: bool
    transport: str
    restarted: bool


@dataclass
class VerifyResult:
    ok: bool
    comfy_version: str = ""
    python_version: str = ""
    pytorch_version: str = ""
    devices: list[dict[str, object]] = field(default_factory=list)
    total_nodes: int = 0
    missing_nodes: list[str] = field(default_factory=list)
    missing_models: list[str] = field(default_factory=list)
    lora_count: int = 0
    workflows: list[str] = field(default_factory=list)
    missing_workflows: list[str] = field(default_factory=list)
    keyword_dictionary: bool | None = None
    error: str = ""
