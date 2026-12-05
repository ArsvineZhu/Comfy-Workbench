"""ComfyUI instance discovery across active Colab SSH tunnels and local ports."""

from __future__ import annotations

import json
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import cast

from comfy_kit.cloud.colab_runner import list_sessions
from comfy_kit.cloud.colab_sdk_adapter import ColabCliError
from comfy_kit.cloud.ssh_tunnel import discover_active_tunnels
from comfy_kit.verifier import extract_combo_options
from comfy_studio.paths import resolve_local_ports

_MODEL_CACHE_TTL_S = 45.0
_model_cache_lock = threading.Lock()
_model_cache: dict[str, tuple[float, list[str], list[str]]] = {}


def request_bytes(
    url: str,
    payload: dict[str, object] | None = None,
    *,
    method: str | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 10,
) -> bytes:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req_headers = {"Content-Type": "application/json", **(headers or {})}
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return response.read()


def request_json(
    url: str,
    payload: dict[str, object] | None = None,
    *,
    method: str | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 10,
) -> dict[str, object]:
    decoded: object = json.loads(request_bytes(url, payload, method=method, headers=headers, timeout=timeout))
    if not isinstance(decoded, dict):
        raise ValueError("Expected a JSON object from ComfyUI")
    return cast(dict[str, object], decoded)


def _inspect(instance: dict[str, object], *, include_models: bool = True) -> dict[str, object]:
    url = str(instance["url"])
    if not url:
        return instance
    stats_timeout = 5.0 if instance.get("kind") == "colab" else 1.5
    try:
        stats = request_json(f"{url}/system_stats", timeout=stats_timeout)
    except (OSError, ValueError, urllib.error.URLError):
        return instance
    instance.update(online=True, hardware=stats.get("devices", instance.get("hardware", [])))
    if not include_models:
        return instance
    now_t = time.monotonic()
    with _model_cache_lock:
        cached = _model_cache.get(url)
    if cached is not None and (now_t - cached[0]) < _MODEL_CACHE_TTL_S:
        instance["checkpoints"] = list(cached[1])
        instance["loras"] = list(cached[2])
        return instance
    ckpts: list[str] = []
    loras: list[str] = []
    for node, field, key in (
        ("CheckpointLoaderSimple", "ckpt_name", "checkpoints"),
        ("LoraLoader", "lora_name", "loras"),
    ):
        try:
            info = request_json(f"{url}/object_info/{node}", timeout=2.5)
            options = extract_combo_options(info, node, field)
            instance[key] = options
            if key == "checkpoints":
                ckpts = options
            else:
                loras = options
        except (OSError, ValueError, urllib.error.URLError):
            continue
    if ckpts or loras:
        with _model_cache_lock:
            _model_cache[url] = (time.monotonic(), list(ckpts), list(loras))
    return instance


def _safe_sessions() -> list[object]:
    try:
        return list(list_sessions())
    except (ColabCliError, OSError):
        return []


def instances(*, include_models: bool = True) -> list[dict[str, object]]:
    with ThreadPoolExecutor(max_workers=4) as pool:
        tunnels_fut = pool.submit(discover_active_tunnels)
        sessions_fut = pool.submit(_safe_sessions)
        tunnels = tunnels_fut.result()
        sessions = sessions_fut.result()

        candidates: list[dict[str, object]] = []
        used_ports: set[int] = set()
        for session in sessions:
            sess_name = str(getattr(session, "name", ""))
            sess_endpoint = str(getattr(session, "endpoint", ""))
            sess_hw = getattr(session, "hardware", [])
            port = tunnels.get(sess_name)
            if port is not None:
                used_ports.add(port)
            url = f"http://127.0.0.1:{port}" if port is not None else ""
            candidates.append(
                {
                    "id": sess_endpoint,
                    "kind": "colab",
                    "name": sess_name,
                    "url": url,
                    "online": False,
                    "checkpoints": [],
                    "loras": [],
                    "hardware": sess_hw,
                }
            )
        for sess_name, port in tunnels.items():
            if port in used_ports:
                continue
            used_ports.add(port)
            candidates.append(
                {
                    "id": sess_name,
                    "kind": "colab",
                    "name": sess_name,
                    "url": f"http://127.0.0.1:{port}",
                    "online": False,
                    "checkpoints": [],
                    "loras": [],
                    "hardware": [],
                }
            )
        for port in resolve_local_ports():
            if port in used_ports:
                continue
            url = f"http://127.0.0.1:{port}"
            candidates.append(
                {
                    "id": url,
                    "kind": "local",
                    "name": f"Local {port}",
                    "url": url,
                    "online": False,
                    "checkpoints": [],
                    "loras": [],
                    "hardware": [],
                }
            )

        def _probe(inst: dict[str, object]) -> dict[str, object]:
            return _inspect(inst, include_models=include_models)

        return list(pool.map(_probe, candidates))
