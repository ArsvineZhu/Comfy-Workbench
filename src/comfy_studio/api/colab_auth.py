"""Google OAuth2 flow and fresh-environment preflight helpers for Colab compute."""

from __future__ import annotations

import contextlib
import json
import os
import threading
import time
import uuid
from importlib import import_module, resources
from pathlib import Path
from typing import Any, cast

from comfy_kit.cloud import colab_runner
from comfy_kit.cloud.ssh_tunnel import check_ssh_key_unencrypted
from comfy_kit.host_tools import find_tool
from comfy_kit.manifest import load_kit_config

_FLOW_LOCK = threading.Lock()
_PENDING_FLOWS: dict[str, tuple[Any, float]] = {}


def _load_oauth_client_config() -> dict[str, Any]:
    explicit = Path.home() / ".colab-cli-oauth-config.json"
    if explicit.is_file():
        loaded: object = json.loads(explicit.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            return cast(dict[str, Any], loaded)
    config_res = resources.files("colab_cli").joinpath("oauth_config.json")
    if config_res.is_file():
        loaded_res: object = json.loads(config_res.read_text(encoding="utf-8"))
        if isinstance(loaded_res, dict):
            return cast(dict[str, Any], loaded_res)
    raise FileNotFoundError("Google Colab OAuth client config not found.")


def _auth_module() -> Any:
    return import_module("colab_cli.auth")


def check_google_auth_status() -> dict[str, Any]:
    try:
        auth = _auth_module()
    except ImportError:
        return {"authenticated": False, "source": "unavailable", "detail": "google-colab-cli is not installed."}

    token_raw: str | None = None
    try:
        token_raw = cast(str | None, auth._get_token_from_keyring())
    except Exception as exc:  # noqa: BLE001 - OS keyring backend raises backend-specific errors
        return {"authenticated": False, "source": "keyring_error", "detail": str(exc)}

    if token_raw:
        try:
            data: object = json.loads(token_raw)
            if isinstance(data, dict):
                mapping = cast(dict[str, Any], data)
                if mapping.get("refresh_token") or mapping.get("token"):
                    return {"authenticated": True, "source": "keyring", "detail": ""}
        except ValueError:
            pass

    legacy = Path(str(auth.LEGACY_TOKEN_PATH))
    if legacy.is_file():
        return {"authenticated": True, "source": "legacy_file", "detail": ""}
    return {"authenticated": False, "source": "none", "detail": ""}


def start_google_oauth() -> dict[str, str]:
    auth = _auth_module()
    oauthlib_flow = import_module("google_auth_oauthlib.flow")
    client_config = _load_oauth_client_config()
    flow = oauthlib_flow.InstalledAppFlow.from_client_config(client_config, auth.PUBLIC_SCOPES)
    flow.redirect_uri = auth.REMOTE_REDIRECT_URI
    auth_url, _ = flow.authorization_url(prompt="consent", token_usage="remote")  # noqa: S106 - OAuth remote mode parameter name

    flow_id = uuid.uuid4().hex[:16]
    now_mono = time.monotonic()
    with _FLOW_LOCK:
        expired = [k for k, (_, deadline) in _PENDING_FLOWS.items() if deadline <= now_mono]
        for k in expired:
            _PENDING_FLOWS.pop(k, None)
        _PENDING_FLOWS[flow_id] = (flow, now_mono + 600.0)
    return {"flowId": flow_id, "authUrl": str(auth_url)}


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

    auth = _auth_module()
    flow.fetch_token(code=trimmed_code)
    token_json = str(flow.credentials.to_json())
    auth._save_token_to_keyring(token_json)
    auth._remove_legacy_token()
    return {"ok": True}


def logout_google_oauth() -> dict[str, bool]:
    auth = _auth_module()
    keyring_mod = import_module("keyring")
    with contextlib.suppress(Exception):
        keyring_mod.delete_password(auth.KEYRING_SERVICE_NAME, auth.KEYRING_USERNAME)
    auth._remove_legacy_token()
    cfg_sessions = Path.home() / ".config" / "colab-cli" / "sessions.json"
    if cfg_sessions.is_file():
        cfg_sessions.unlink(missing_ok=True)
    with _FLOW_LOCK:
        _PENDING_FLOWS.clear()
    return {"ok": True}


def build_compute_preflight() -> dict[str, Any]:
    colab_exe = ""
    colab_err = ""
    try:
        colab_exe = colab_runner.find_colab_exe()
    except colab_runner.ColabCliError as exc:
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
