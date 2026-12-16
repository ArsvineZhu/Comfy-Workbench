from __future__ import annotations

import base64
import io
import json
import pathlib
import posixpath
import tarfile
import threading
import tomllib
from collections.abc import Callable
from pathlib import PurePosixPath
from typing import cast

from . import runner, sdk_adapter
from .remote import compose_remote_script, read_remote_script

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[3]
_DEFAULT_COMFY_REPO = "https://github.com/Comfy-Org/ComfyUI.git"
_DEFAULT_COMFY_COMMIT = "e99239bf30d448c613b640a05e352dfe41d3834f"
_PROMPT_IDE_EXCLUDED_PARTS = frozenset(
    {"__pycache__", "tests", "user", ".git", ".pytest_cache", ".mypy_cache", ".ruff_cache"}
)
_PROMPT_IDE_SUFFIXES = frozenset({".py", ".toml", ".json"})
DEFAULT_STAGER_TUNING: dict[str, object] = {
    "minFreeHeadroomBytes": 8 * 1024 * 1024 * 1024,
    "hfDirectMinBytes": 500 * 1024 * 1024,
    "driveCopyBufBytes": 8 * 1024 * 1024,
    "hfChunkBytes": 32 * 1024 * 1024,
    "hfIoBlockBytes": 1024 * 1024,
    "hfStreamsPerFile": 4,
    "hfFileWorkers": 2,
    "driveFileWorkers": 2,
    "httpTimeoutS": 60.0,
    "minFreeVramMib": 18000,
    "highVramMib": 21000,
    "ultraVramMib": 70000,
    "syncIntervalS": 60.0,
}
_DEFAULT_STAGER_TUNING = DEFAULT_STAGER_TUNING


def normalize_remote_posix_path(raw: str) -> str:
    clean = raw.strip().replace("\\", "/")
    if not clean:
        raise ValueError("Remote Colab path must not be empty.")
    norm = posixpath.normpath(clean)
    return PurePosixPath(norm).as_posix()


def load_manifest_dict(manifest_path: pathlib.Path | None = None) -> dict[str, object]:
    target = manifest_path if manifest_path is not None else (_REPO_ROOT / "manifest.toml")
    if not target.is_file():
        return {}
    loaded = tomllib.loads(target.read_text(encoding="utf-8"))
    return {str(k): v for k, v in loaded.items()}


def parse_last_json_object(output: str) -> dict[str, object] | None:
    for raw_line in reversed(output.splitlines()):
        line = raw_line.strip()
        if not line.startswith("{") or not line.endswith("}"):
            continue
        try:
            decoded: object = json.loads(line)
        except ValueError:
            continue
        if isinstance(decoded, dict):
            return {str(k): v for k, v in cast("dict[object, object]", decoded).items()}
    return None


def build_prompt_ide_tar_gz(prompt_ide_dir: pathlib.Path) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as archive:
        for file_path in sorted(prompt_ide_dir.rglob("*")):
            if not file_path.is_file() or file_path.is_symlink():
                continue
            rel = file_path.relative_to(prompt_ide_dir)
            if any(part in _PROMPT_IDE_EXCLUDED_PARTS or part.startswith(".") for part in rel.parts):
                continue
            if file_path.suffix.lower() not in _PROMPT_IDE_SUFFIXES:
                continue
            archive.add(file_path, arcname=PurePosixPath(*rel.parts).as_posix(), recursive=False)
    return buf.getvalue()


def _normalize_model_rel(dest: str, save_as: str) -> str:
    clean_dest = dest.strip().replace("\\", "/").strip("/")
    if clean_dest == "models":
        clean_dest = ""
    elif clean_dest.startswith("models/"):
        clean_dest = clean_dest.removeprefix("models/").strip("/")
    clean_save = save_as.strip().replace("\\", "/").strip("/")
    if not clean_dest:
        return PurePosixPath(clean_save).as_posix()
    return (PurePosixPath(clean_dest) / clean_save).as_posix()


def _as_str_dict(val: object) -> dict[str, object]:
    return {str(k): v for k, v in cast("dict[object, object]", val).items()} if isinstance(val, dict) else {}


def _to_stager_model_entry(raw: dict[str, object]) -> dict[str, object] | None:
    rel_raw = str(raw.get("rel") or "").strip().replace("\\", "/").strip("/")
    dest_raw = str(raw.get("dest") or "").strip()
    save_as = str(raw.get("saveAs") or raw.get("save_as") or "").strip()
    if not rel_raw:
        if not save_as:
            return None
        rel_raw = _normalize_model_rel(dest_raw, save_as)
    else:
        rel_raw = PurePosixPath(rel_raw).as_posix()
    size_val = raw.get("bytes")
    if not isinstance(size_val, int) or isinstance(size_val, bool):
        alt_size = raw.get("sizeBytes")
        size_val = alt_size if isinstance(alt_size, int) and not isinstance(alt_size, bool) else 0
    return {
        "id": str(raw.get("id") or save_as or rel_raw),
        "rel": rel_raw,
        "url": str(raw.get("url") or ""),
        "sha256": str(raw.get("sha256") or "").lower(),
        "bytes": max(0, size_val),
        "source": str(raw.get("source") or "hf"),
    }


def resolve_hf_model_entries(
    requested: list[object],
    manifest_data: dict[str, object],
) -> list[dict[str, object]]:
    manifest_by_key: dict[str, dict[str, object]] = {}
    raw_manifest_models = manifest_data.get("models")
    if isinstance(raw_manifest_models, list):
        for entry in cast("list[object]", raw_manifest_models):
            if isinstance(entry, dict):
                typed = {str(k): v for k, v in cast("dict[object, object]", entry).items()}
                mid = str(typed.get("id") or "").strip()
                save_as = str(typed.get("save_as") or "").strip()
                if mid:
                    manifest_by_key[mid.lower()] = typed
                if save_as:
                    manifest_by_key[save_as.lower()] = typed
    resolved: list[dict[str, object]] = []
    for item in requested:
        if isinstance(item, str):
            key = item.strip().lower()
            matched = manifest_by_key.get(key)
            if matched is None:
                raise sdk_adapter.ColabCliError(
                    f"Model '{item}' is not registered with a verified URL/SHA256 in manifest.toml.",
                    error_code="INVALID_INPUT",
                )
            item_dict = matched
        elif isinstance(item, dict):
            item_dict = {str(k): v for k, v in cast("dict[object, object]", item).items()}
            url_str = str(item_dict.get("url") or "").strip()
            if not url_str:
                lookup_id = str(item_dict.get("id") or "").strip().lower()
                lookup_save = str(item_dict.get("saveAs") or item_dict.get("save_as") or "").strip().lower()
                fallback = manifest_by_key.get(lookup_id) or manifest_by_key.get(lookup_save)
                if fallback is not None:
                    overrides = {k: v for k, v in item_dict.items() if v not in (None, "", 0)}
                    item_dict = {**fallback, **overrides}
        else:
            continue
        mid = str(item_dict.get("id") or item_dict.get("saveAs") or item_dict.get("save_as") or "").strip()
        dest = PurePosixPath(str(item_dict.get("dest") or "models/checkpoints").strip().replace("\\", "/")).as_posix()
        save_as = PurePosixPath(
            str(item_dict.get("saveAs") or item_dict.get("save_as") or "").strip().replace("\\", "/")
        ).as_posix()
        url = str(item_dict.get("url") or "").strip()
        sha256 = str(item_dict.get("sha256") or "").strip().lower()
        raw_bytes = item_dict.get("bytes")
        if not isinstance(raw_bytes, int) or isinstance(raw_bytes, bool):
            alt_b = item_dict.get("sizeBytes")
            raw_bytes = alt_b if isinstance(alt_b, int) and not isinstance(alt_b, bool) else 0
        if not (mid and dest and save_as and url and sha256 and raw_bytes > 0):
            raise sdk_adapter.ColabCliError(
                f"Model '{mid or save_as}' requires id, dest, save_as, url, sha256, and positive byte size.",
                error_code="INVALID_INPUT",
            )
        resolved.append({"id": mid, "dest": dest, "save_as": save_as, "url": url, "bytes": raw_bytes, "sha256": sha256})
    return resolved


def stage_models(
    session: str,
    *,
    profile: str,
    include_drive_loras: bool,
    drive_root: str,
    models: list[dict[str, object]],
    remote_port: int = 8188,
    tuning: dict[str, object] | None = None,
    force_setup: bool = False,
    prompt_ide_dir: pathlib.Path | None = None,
    query_timeout: float,
    stream: bool = True,
    on_output: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> dict[str, object]:
    drive_root_posix = normalize_remote_posix_path(drive_root)
    manifest = load_manifest_dict()
    comfy_tbl = _as_str_dict(manifest.get("comfyui"))
    deps_tbl = _as_str_dict(manifest.get("dependencies"))
    local_cn_tbl = _as_str_dict(manifest.get("local_custom_nodes"))
    colab_tbl = _as_str_dict(manifest.get("colab_defaults"))
    remote_comfy_root = normalize_remote_posix_path(str(colab_tbl.get("remote_comfy_root") or "/content/ComfyUI"))
    remote_nvme_models = normalize_remote_posix_path(str(colab_tbl.get("remote_nvme_models") or "/content/models_nvme"))
    merged_tuning = dict(_DEFAULT_STAGER_TUNING)
    if tuning:
        merged_tuning.update(tuning)
    stage_entries = [e for m in models if (e := _to_stager_model_entry(m)) is not None]
    outputs: list[str] = []
    fallback_pi_dir = _REPO_ROOT / "custom_nodes" / "ComfyUI-Prompt-IDE"
    fallback_pi_b64 = ""
    if prompt_ide_dir is not None and prompt_ide_dir.is_dir():
        tar_bytes = build_prompt_ide_tar_gz(prompt_ide_dir)
        dest_node_posix = (PurePosixPath(drive_root_posix) / "local_custom_nodes" / "ComfyUI-Prompt-IDE").as_posix()
        comfy_node_posix = (PurePosixPath(remote_comfy_root) / "custom_nodes" / "ComfyUI-Prompt-IDE").as_posix()
        pi_script = compose_remote_script(
            "stage_prompt_ide.py",
            {
                "drive_root": drive_root_posix,
                "dest_dir": dest_node_posix,
                "comfy_custom_node_dir": comfy_node_posix,
                "archive_b64": base64.b64encode(tar_bytes).decode("ascii"),
                "allow_local_fallback": not include_drive_loras,
            },
            deps=("runtime_probe.py",),
        )
        pi_rc, pi_out = runner.exec_script(
            session,
            pi_script,
            query_timeout=query_timeout,
            stream=stream,
            on_output=on_output if stream else None,
            cancel_event=cancel_event,
        )
        outputs.append(pi_out)
        if pi_rc != 0:
            return {"exitCode": pi_rc, "output": "\n".join(x for x in outputs if x), "stageProfile": profile}
    elif prompt_ide_dir is None and fallback_pi_dir.is_dir():
        fallback_pi_b64 = base64.b64encode(build_prompt_ide_tar_gz(fallback_pi_dir)).decode("ascii")

    cfg_payload: dict[str, object] = {
        "drive_root": drive_root_posix,
        "remote_comfy_root": remote_comfy_root,
        "remote_nvme_models": remote_nvme_models,
        "remote_port": remote_port,
        "pin_commits": bool(colab_tbl.get("pin_commits", True)),
        "ephemeral_output": bool(colab_tbl.get("ephemeral_output", False)),
        "comfyui_repo": str(comfy_tbl.get("repo") or _DEFAULT_COMFY_REPO),
        "comfyui_commit": str(comfy_tbl.get("commit") or _DEFAULT_COMFY_COMMIT),
        "custom_nodes": manifest.get("custom_nodes") if isinstance(manifest.get("custom_nodes"), list) else [],
        "bundled_nodes": (
            local_cn_tbl.get("bundled") if isinstance(local_cn_tbl.get("bundled"), list) else ["ComfyUI-Prompt-IDE"]
        ),
        "node_pip_deps": deps_tbl.get("node_pip_deps") if isinstance(deps_tbl.get("node_pip_deps"), list) else [],
        "stage_profile": profile,
        "stage_drive_loras": include_drive_loras,
        "allow_local_fallback": not include_drive_loras,
        "stage_source": str(colab_tbl.get("stage_source") or "auto"),
        "stage_models": stage_entries,
        "stager_script": read_remote_script("nvme_stager.py"),
        "tuning": merged_tuning,
        **({"prompt_ide_tar_b64": fallback_pi_b64} if fallback_pi_b64 else {}),
    }
    need_setup = force_setup
    if not need_setup:
        probe_main = (PurePosixPath(remote_comfy_root) / "main.py").as_posix()
        probe_code = compose_remote_script(
            "fs_ops.py",
            {
                "op": "check_paths",
                "paths": [probe_main],
                "ok_marker": "COMFY_PRESENT",
                "missing_marker": "COMFY_MISSING",
            },
        )
        probe_rc, probe_out = runner.exec_script(
            session, probe_code, query_timeout=query_timeout, stream=False, cancel_event=cancel_event
        )
        need_setup = probe_rc != 0 or "COMFY_PRESENT" not in probe_out
    if need_setup:
        setup_script = compose_remote_script("setup.py", cfg_payload, deps=("runtime_probe.py",))
        setup_rc, setup_out = runner.exec_script(
            session,
            setup_script,
            query_timeout=query_timeout,
            stream=stream,
            on_output=on_output if stream else None,
            cancel_event=cancel_event,
        )
        outputs.append(setup_out)
        if setup_rc != 0:
            return {"exitCode": setup_rc, "output": "\n".join(x for x in outputs if x), "stageProfile": profile}
    link_script = compose_remote_script("link_and_start.py", cfg_payload, deps=("runtime_probe.py",))
    link_rc, link_out = runner.exec_script(
        session,
        link_script,
        query_timeout=query_timeout,
        stream=stream,
        on_output=on_output if stream else None,
        cancel_event=cancel_event,
    )
    outputs.append(link_out)
    return {"exitCode": link_rc, "output": "\n".join(x for x in outputs if x), "stageProfile": profile}


def sync_share_url(
    session: str,
    *,
    share_url: str,
    drive_root: str,
    dest_subdir: str = "models/loras",
    query_timeout: float,
    stream: bool = True,
    on_output: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> dict[str, object]:
    clean_dest = PurePosixPath((dest_subdir or "models/loras").strip().replace("\\", "/").strip("/")).as_posix()
    payload: dict[str, object] = {
        "share_url": share_url,
        "drive_root": normalize_remote_posix_path(drive_root),
        "dest_subdir": clean_dest,
        "nvme_models_dir": "/content/models_nvme",
    }
    script = compose_remote_script("sync_share_url.py", payload, deps=("runtime_probe.py",))
    rc, out = runner.exec_script(
        session,
        script,
        query_timeout=query_timeout,
        stream=stream,
        on_output=on_output if stream else None,
        cancel_event=cancel_event,
    )
    return {"exitCode": rc, "output": out}
