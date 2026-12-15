from __future__ import annotations

import base64
import json
import pathlib
import threading
import tomllib
from collections.abc import Callable
from typing import cast

from . import runner, sdk_adapter

_REMOTE_DIR = pathlib.Path(__file__).resolve().parent / "remote"
_REPO_ROOT = pathlib.Path(__file__).resolve().parents[3]
_DEFAULT_COMFY_REPO = "https://github.com/Comfy-Org/ComfyUI.git"
_DEFAULT_COMFY_COMMIT = "e99239bf30d448c613b640a05e352dfe41d3834f"
_DEFAULT_STAGER_TUNING: dict[str, object] = {
    "minFreeHeadroomBytes": 8 * 1024 * 1024 * 1024,
    "hfDirectMinBytes": 64 * 1024 * 1024,
    "driveCopyBufBytes": 8 * 1024 * 1024,
    "hfChunkBytes": 32 * 1024 * 1024,
    "hfIoBlockBytes": 1024 * 1024,
    "hfStreamsPerFile": 4,
    "hfFileWorkers": 2,
    "driveFileWorkers": 2,
    "httpTimeoutS": 60.0,
    "minFreeVramMib": 14000,
    "highVramMib": 21000,
    "ultraVramMib": 70000,
    "syncIntervalS": 60.0,
}


def read_remote_script(filename: str) -> str:
    return (_REMOTE_DIR / filename).read_text(encoding="utf-8")


def inject_cfg_b64(script_source: str, payload: dict[str, object]) -> str:
    encoded = base64.b64encode(json.dumps(payload, ensure_ascii=False).encode("utf-8")).decode("ascii")
    needle = '_CFG_B64 = ""'
    if needle not in script_source:
        raise RuntimeError("Remote script template is missing _CFG_B64 placeholder.")
    return script_source.replace(needle, f'_CFG_B64 = "{encoded}"', 1)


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


def _normalize_model_rel(dest: str, save_as: str) -> str:
    clean_dest = dest.strip().replace("\\", "/").strip("/")
    if clean_dest == "models":
        clean_dest = ""
    elif clean_dest.startswith("models/"):
        clean_dest = clean_dest.removeprefix("models/").strip("/")
    clean_save = save_as.strip().replace("\\", "/").strip("/")
    if not clean_dest:
        return clean_save
    return f"{clean_dest}/{clean_save}"


def _to_stager_model_entry(raw: dict[str, object]) -> dict[str, object] | None:
    rel_raw = str(raw.get("rel") or "").strip()
    dest_raw = str(raw.get("dest") or "").strip()
    save_as = str(raw.get("saveAs") or raw.get("save_as") or "").strip()
    if not rel_raw:
        if not save_as:
            return None
        rel_raw = _normalize_model_rel(dest_raw, save_as)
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
        dest = str(item_dict.get("dest") or "models/checkpoints").strip()
        save_as = str(item_dict.get("saveAs") or item_dict.get("save_as") or "").strip()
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
        resolved.append(
            {
                "id": mid,
                "dest": dest,
                "save_as": save_as,
                "url": url,
                "bytes": raw_bytes,
                "sha256": sha256,
            }
        )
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
    query_timeout: float,
    stream: bool = True,
    on_output: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> dict[str, object]:
    manifest = load_manifest_dict()
    comfy_sec = manifest.get("comfyui")
    comfy_tbl = (
        {str(k): v for k, v in cast("dict[object, object]", comfy_sec).items()} if isinstance(comfy_sec, dict) else {}
    )
    deps_sec = manifest.get("dependencies")
    deps_tbl = (
        {str(k): v for k, v in cast("dict[object, object]", deps_sec).items()} if isinstance(deps_sec, dict) else {}
    )
    local_cn_sec = manifest.get("local_custom_nodes")
    local_cn_tbl = (
        {str(k): v for k, v in cast("dict[object, object]", local_cn_sec).items()}
        if isinstance(local_cn_sec, dict)
        else {}
    )
    colab_sec = manifest.get("colab_defaults")
    colab_tbl = (
        {str(k): v for k, v in cast("dict[object, object]", colab_sec).items()} if isinstance(colab_sec, dict) else {}
    )
    remote_comfy_root = str(colab_tbl.get("remote_comfy_root") or "/content/ComfyUI")
    remote_nvme_models = str(colab_tbl.get("remote_nvme_models") or "/content/models_nvme")
    merged_tuning = dict(_DEFAULT_STAGER_TUNING)
    if tuning:
        merged_tuning.update(tuning)
    stage_entries = [e for m in models if (e := _to_stager_model_entry(m)) is not None]
    cfg_payload: dict[str, object] = {
        "drive_root": drive_root,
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
        "stage_source": str(colab_tbl.get("stage_source") or "auto"),
        "stage_models": stage_entries,
        "stager_script": read_remote_script("nvme_stager.py"),
        "tuning": merged_tuning,
    }
    need_setup = force_setup
    if not need_setup:
        probe_code = (
            "import pathlib; "
            f"print('COMFY_PRESENT' if pathlib.Path({remote_comfy_root!r}, 'main.py').is_file() else 'COMFY_MISSING')"
        )
        probe_rc, probe_out = runner.exec_script(
            session,
            probe_code,
            query_timeout=query_timeout,
            stream=False,
            cancel_event=cancel_event,
        )
        need_setup = probe_rc != 0 or "COMFY_PRESENT" not in probe_out
    outputs: list[str] = []
    if need_setup:
        setup_script = inject_cfg_b64(read_remote_script("setup.py"), cfg_payload)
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
            return {"exitCode": setup_rc, "output": "\n".join(outputs), "stageProfile": profile}
    link_script = inject_cfg_b64(read_remote_script("link_and_start.py"), cfg_payload)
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


_SYNC_SHARE_TEMPLATE = """from __future__ import annotations

import base64
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import urllib.parse
import urllib.request

_CFG_B64 = ""
_GOOGLE_AGENT_UA = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"


def _safe_rel(raw: str) -> str:
    clean = raw.strip().replace("\\\\", "/").strip("/")
    if not clean or any(p in {"", ".", ".."} for p in clean.split("/")):
        raise ValueError(f"Invalid destination subdirectory: {raw!r}")
    return clean


def _refresh_nvme_links(drive_models: pathlib.Path, nvme_models: pathlib.Path) -> int:
    if not drive_models.is_dir() or not nvme_models.is_dir():
        return 0
    linked = 0
    for cur, _dirs, files in os.walk(drive_models):
        cur_p = pathlib.Path(cur)
        rel_dir = cur_p.relative_to(drive_models)
        for fn in files:
            if fn.startswith("put_") or fn.endswith(".part"):
                continue
            src = cur_p / fn
            dst = nvme_models / rel_dir / fn
            dst.parent.mkdir(parents=True, exist_ok=True)
            if not dst.is_symlink() and dst.is_file():
                continue
            if not dst.is_symlink() or os.readlink(dst) != str(src):
                dst.unlink(missing_ok=True)
                dst.symlink_to(src)
                linked += 1
    return linked


def main() -> int:
    cfg = json.loads(base64.b64decode(_CFG_B64).decode("utf-8"))
    share_url = str(cfg["share_url"]).strip()
    drive_root = pathlib.Path(str(cfg["drive_root"]))
    dest_rel = _safe_rel(str(cfg.get("dest_subdir") or "models/loras"))
    nvme_models = pathlib.Path(str(cfg.get("nvme_models_dir") or "/content/models_nvme"))
    parsed = urllib.parse.urlsplit(share_url)
    if parsed.scheme != "https" or not parsed.netloc:
        print(f"Unsupported shareUrl (HTTPS required): {share_url}", file=sys.stderr)
        return 2
    if not drive_root.exists():
        print(f"Google Drive not mounted at {drive_root}", file=sys.stderr)
        return 1
    dest_dir = drive_root / dest_rel
    dest_dir.mkdir(parents=True, exist_ok=True)
    host = parsed.hostname or ""
    if host.endswith("drive.google.com") or host.endswith("docs.google.com"):
        gdown_bin = shutil.which("gdown")
        cmd = [gdown_bin, "--fuzzy", share_url] if gdown_bin else [sys.executable, "-m", "gdown", "--fuzzy", share_url]
        if "/folders/" in parsed.path:
            cmd.insert(-1, "--folder")
        proc = subprocess.run(cmd, cwd=str(dest_dir), check=False)
        if proc.returncode != 0:
            return proc.returncode
    else:
        raw_name = pathlib.PurePosixPath(urllib.parse.unquote(parsed.path)).name
        clean_name = re.sub(r"[^A-Za-z0-9._+-]", "_", raw_name) or "shared_asset.safetensors"
        target = dest_dir / clean_name
        part = dest_dir / f".{clean_name}.part"
        headers = {"User-Agent": _GOOGLE_AGENT_UA}
        tok = os.environ.get("HF_TOKEN", "").strip()
        if tok and host in {"huggingface.co", "hf-mirror.com"}:
            headers["Authorization"] = f"Bearer {tok}"
        req = urllib.request.Request(share_url, headers=headers)
        with urllib.request.urlopen(req, timeout=120.0) as resp, open(part, "wb") as fh:
            while chunk := resp.read(1024 * 1024):
                fh.write(chunk)
        os.replace(part, target)
        print(f"[SYNCED] {target}", flush=True)
    linked = _refresh_nvme_links(drive_root / "models", nvme_models)
    print(f"SHARE_SYNC_OK dest={dest_dir} nvme_linked={linked}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
"""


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
    payload: dict[str, object] = {
        "share_url": share_url,
        "drive_root": drive_root,
        "dest_subdir": dest_subdir or "models/loras",
        "nvme_models_dir": "/content/models_nvme",
    }
    script = inject_cfg_b64(_SYNC_SHARE_TEMPLATE, payload)
    rc, out = runner.exec_script(
        session,
        script,
        query_timeout=query_timeout,
        stream=stream,
        on_output=on_output if stream else None,
        cancel_event=cancel_event,
    )
    return {"exitCode": rc, "output": out}
