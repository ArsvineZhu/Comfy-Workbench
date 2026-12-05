"""Google OAuth2 flow and fresh-environment preflight helpers for Colab compute."""

from __future__ import annotations

import contextlib
import os
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from comfy_kit.cloud import colab_runner, colab_sdk_adapter
from comfy_kit.cloud.colab_sdk_adapter import ColabCliError
from comfy_kit.cloud.ssh_tunnel import check_ssh_key_unencrypted
from comfy_kit.host_tools import find_tool
from comfy_kit.manifest import load_kit_config

_FLOW_LOCK = threading.Lock()
_PENDING_FLOWS: dict[str, tuple[Any, float]] = {}


def check_google_auth_status() -> dict[str, Any]:
    return colab_sdk_adapter.get_oauth_status()


def start_google_oauth() -> dict[str, str]:
    flow, auth_url = colab_sdk_adapter.start_oauth_flow()
    flow_id = uuid.uuid4().hex[:16]
    now_mono = time.monotonic()
    with _FLOW_LOCK:
        expired = [k for k, (_, deadline) in _PENDING_FLOWS.items() if deadline <= now_mono]
        for k in expired:
            _PENDING_FLOWS.pop(k, None)
        _PENDING_FLOWS[flow_id] = (flow, now_mono + 600.0)
    return {"flowId": flow_id, "authUrl": auth_url}


def complete_google_oauth(flow_id: str, code: str) -> dict[str, bool]:
    trimmed_code = code.strip()
    if not trimmed_code:
        raise ValueError("Authorization code cannot be empty.")
    with _FLOW_LOCK:
        entry = _PENDING_FLOWS.pop(flow_id.strip(), None)
    if entry is None:
        raise ValueError("Authorization session not found or expired; start login again.")
    flow, deadline = entry
    if time.monotonic() > deadline:
        raise ValueError("Authorization session expired; start login again.")

    colab_sdk_adapter.complete_oauth_flow(flow, trimmed_code)
    return {"ok": True}


def logout_google_oauth() -> dict[str, bool]:
    colab_sdk_adapter.clear_oauth_state()
    with _FLOW_LOCK:
        _PENDING_FLOWS.clear()
    return {"ok": True}


def build_compute_preflight() -> dict[str, Any]:
    colab_exe = ""
    colab_err = ""
    try:
        colab_exe = colab_runner.find_colab_exe()
    except ColabCliError as exc:
        colab_err = str(exc)

    ssh_exe = find_tool("ssh") or ""
    cfg = None
    with contextlib.suppress(FileNotFoundError, OSError, ValueError):
        cfg = load_kit_config()

    ssh_key_path = str(cfg.colab.ssh_key_path) if cfg else str((Path.home() / ".ssh" / "colab_ed25519").resolve())
    ssh_key_ready = check_ssh_key_unencrypted(Path(ssh_key_path))
    auth_status = check_google_auth_status()
    hf_token_set = bool((cfg.local.hf_token if cfg else "") or os.environ.get("HF_TOKEN", "").strip())

    return {
        "colabCli": {"ready": bool(colab_exe), "path": colab_exe, "error": colab_err},
        "sshClient": {"ready": bool(ssh_exe), "path": ssh_exe},
        "sshKey": {"ready": ssh_key_ready, "path": ssh_key_path},
        "googleAuth": auth_status,
        "hfTokenConfigured": hf_token_set,
        "manifestReady": cfg is not None,
    }
