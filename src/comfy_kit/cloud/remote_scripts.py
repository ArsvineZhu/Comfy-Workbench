"""Remote script templates, typed payloads, and model staging resolution for Colab."""

from __future__ import annotations

import base64
import json
import os
import pathlib
from importlib import resources
from typing import TypedDict

from comfy_kit.model_manager import resolve_model_url
from comfy_kit.types import STAGE_SOURCES, KitConfig

_BASE_DRIVE_SUBDIRS = ("input", "output", "workflows", "local_custom_nodes", "prompt-ide")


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


class StageModelPayload(TypedDict):
    id: str
    rel: str
    url: str
    source: str
    bytes: int
    sha256: str
    tier: int


class SetupPayload(TypedDict):
    drive_root: str
    remote_comfy_root: str
    remote_nvme_models: str
    pin_commits: bool
    stage_profile: str
    stage_source: str
    stage_models: list[StageModelPayload]
    stager_script: str
    comfyui_repo: str
    comfyui_commit: str
    custom_nodes: list[CustomNodePayload]
    node_pip_deps: list[str]
    fineknobs_fallback: str


class LinkStartPayload(TypedDict):
    drive_root: str
    remote_comfy_root: str
    remote_nvme_models: str
    stage_profile: str
    stage_source: str
    stage_models: list[StageModelPayload]
    stager_script: str
    ephemeral_output: bool
    persist_prompt_ide: bool
    remote_port: int
    restart_comfyui: bool


class FetchModelsPayload(TypedDict):
    drive_root: str
    verify_existing_sha256: bool
    hf_models: list[HfModelPayload]
    drive_subdirs: list[str]
    required_check_paths: list[str]


type RemotePayload = SetupPayload | LinkStartPayload | FetchModelsPayload


def read_remote_script(script_name: str) -> str:
    try:
        return resources.files("comfy_kit.cloud.remote").joinpath(script_name).read_text(encoding="utf-8")
    except (FileNotFoundError, ModuleNotFoundError):
        return (pathlib.Path(__file__).resolve().parent / "remote" / script_name).read_text(encoding="utf-8")


def _read_fineknobs_fallback(cfg: KitConfig) -> str:
    source = cfg.repo_root / "custom_nodes/FineKnobs/__init__.py"
    return source.read_text(encoding="utf-8") if source.is_file() else ""


def resolve_hf_env(cfg: KitConfig) -> dict[str, str] | None:
    token = cfg.local.hf_token or os.environ.get("HF_TOKEN", "").strip()
    return {"HF_TOKEN": token} if token else None


def resolve_stage_options(
    cfg: KitConfig,
    profile: str | None = None,
    source: str | None = None,
) -> tuple[str, str]:
    resolved_profile = (cfg.colab.stage_profile if profile is None else profile).strip()
    if resolved_profile not in cfg.profiles:
        avail = ", ".join(sorted(cfg.profiles))
        raise ValueError(f"Unknown stage profile '{resolved_profile}'. Available profiles: {avail}")
    resolved_source = (cfg.colab.stage_source if source is None else source).strip().lower()
    if resolved_source not in STAGE_SOURCES:
        raise ValueError(f"stage_source must be one of {', '.join(STAGE_SOURCES)}.")
    return resolved_profile, resolved_source


def resolve_stage_models(cfg: KitConfig, profile_name: str) -> list[StageModelPayload]:
    if profile_name not in cfg.profiles:
        avail = ", ".join(sorted(cfg.profiles))
        raise ValueError(f"Unknown stage profile '{profile_name}'. Available profiles: {avail}")
    profile = cfg.profiles[profile_name]
    group_set = set(profile.groups)
    include_set = set(profile.include)
    exclude_set = set(profile.exclude)

    selected: list[StageModelPayload] = []
    for m in cfg.models:
        if m.id in exclude_set or (m.group not in group_set and m.id not in include_set):
            continue
        url = resolve_model_url(m, hf_endpoint=cfg.local.hf_endpoint)
        if m.group == "core":
            tier = 0
        elif m.group == "extra_loras" or m.id in include_set:
            tier = 1
        else:
            tier = 2
        selected.append(
            {
                "id": m.id,
                "rel": (m.sub_dest / m.save_as).as_posix(),
                "url": url,
                "source": m.source,
                "bytes": m.bytes,
                "sha256": m.sha256,
                "tier": tier,
            }
        )
    selected.sort(key=lambda item: (item["tier"], -item["bytes"], item["id"]))
    return selected


def build_setup_payload(
    cfg: KitConfig,
    *,
    include_fineknobs: bool = True,
    include_stager: bool = True,
    pin_commits: bool | None = None,
    stage_profile: str | None = None,
    stage_source: str | None = None,
) -> SetupPayload:
    resolved_profile, resolved_source = resolve_stage_options(cfg, stage_profile, stage_source)
    custom_nodes: list[CustomNodePayload] = [
        {"name": n.name, "repo": n.repo, "commit": n.commit, "recursive": n.recursive} for n in cfg.custom_nodes
    ]
    return {
        "drive_root": cfg.colab.drive_root,
        "remote_comfy_root": cfg.colab.remote_comfy_root,
        "remote_nvme_models": cfg.colab.remote_nvme_models,
        "pin_commits": cfg.colab.pin_commits if pin_commits is None else pin_commits,
        "stage_profile": resolved_profile,
        "stage_source": resolved_source,
        "stage_models": resolve_stage_models(cfg, resolved_profile),
        "stager_script": read_remote_script("nvme_stager.py") if include_stager else "",
        "comfyui_repo": cfg.comfyui_repo,
        "comfyui_commit": cfg.comfyui_commit,
        "custom_nodes": custom_nodes,
        "node_pip_deps": list(cfg.node_pip_deps),
        "fineknobs_fallback": _read_fineknobs_fallback(cfg) if include_fineknobs else "",
    }


def build_link_start_payload(
    cfg: KitConfig,
    *,
    include_stager: bool = True,
    stage_profile: str | None = None,
    stage_source: str | None = None,
    ephemeral_output: bool | None = None,
    persist_prompt_ide: bool | None = None,
    remote_port: int | None = None,
    restart_comfyui: bool = False,
) -> LinkStartPayload:
    resolved_profile, resolved_source = resolve_stage_options(cfg, stage_profile, stage_source)
    return {
        "drive_root": cfg.colab.drive_root,
        "remote_comfy_root": cfg.colab.remote_comfy_root,
        "remote_nvme_models": cfg.colab.remote_nvme_models,
        "stage_profile": resolved_profile,
        "stage_source": resolved_source,
        "stage_models": resolve_stage_models(cfg, resolved_profile),
        "stager_script": read_remote_script("nvme_stager.py") if include_stager else "",
        "ephemeral_output": cfg.colab.ephemeral_output if ephemeral_output is None else ephemeral_output,
        "persist_prompt_ide": cfg.colab.persist_prompt_ide if persist_prompt_ide is None else persist_prompt_ide,
        "remote_port": cfg.colab.remote_port if remote_port is None else remote_port,
        "restart_comfyui": restart_comfyui,
    }


def build_fetch_models_payload(
    cfg: KitConfig,
    *,
    verify_existing_sha256: bool = False,
) -> FetchModelsPayload:
    hf_models: list[HfModelPayload] = [
        {
            "id": m.id,
            "dest": m.dest,
            "save_as": m.save_as,
            "url": resolve_model_url(m, hf_endpoint=cfg.local.hf_endpoint),
            "bytes": m.bytes,
            "sha256": m.sha256,
        }
        for m in cfg.hf_models
    ]
    drive_subdirs = list(dict.fromkeys([*(m.dest for m in cfg.models), *_BASE_DRIVE_SUBDIRS]))
    required_check_paths = [
        *(m.rel_posix for m in cfg.hf_models),
        *(m.rel_posix for m in cfg.release_models if m.group == "core"),
        *(f"workflows/{wf}" for wf in cfg.sync.workflows),
        *(f"local_custom_nodes/{name}/__init__.py" for name in cfg.bundled_nodes),
    ]
    return {
        "drive_root": cfg.colab.drive_root,
        "verify_existing_sha256": verify_existing_sha256,
        "hf_models": hf_models,
        "drive_subdirs": drive_subdirs,
        "required_check_paths": required_check_paths,
    }


def render_remote_script(script_name: str, payload: RemotePayload | dict[str, object]) -> str:
    tmpl = read_remote_script(script_name)

    marker = "# __INJECT_CFG__"
    if marker not in tmpl:
        raise ValueError(f"Remote template {script_name} is missing {marker}")

    encoded = base64.b64encode(json.dumps(payload, ensure_ascii=False).encode("utf-8")).decode("ascii")
    return tmpl.replace(marker, f'_CFG_B64 = "{encoded}"', 1)
