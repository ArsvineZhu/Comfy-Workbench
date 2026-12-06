"""ComfyUI instance discovery across active Colab SSH tunnels and local ports."""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor

from comfy_kit.cloud.colab_runner import list_sessions
from comfy_kit.cloud.colab_sdk_adapter import ColabCliError
from comfy_kit.cloud.ssh_tunnel import discover_active_tunnels
from comfy_kit.verifier import extract_combo_options
from comfy_studio.paths import resolve_studio_runtime
from comfy_studio.studio.comfy_http import ComfyHttp

_MODEL_CACHE_TTL_S = 45.0
_model_cache_lock = threading.Lock()
_model_cache: dict[str, tuple[float, list[str], list[str]]] = {}


def request_json(url: str, *, timeout: float, http: ComfyHttp) -> dict[str, object]:
    return dict(http.json(url, timeout=timeout))


def _inspect(instance: dict[str, object], *, include_models: bool, http: ComfyHttp) -> dict[str, object]:
    url = str(instance["url"])
    if not url:
        return instance
    stats_timeout = 5.0 if instance.get("kind") == "colab" else 1.5
    try:
        stats = request_json(f"{url}/system_stats", timeout=stats_timeout, http=http)
    except (OSError, ValueError):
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
            info = request_json(f"{url}/object_info/{node}", timeout=2.5, http=http)
            options = extract_combo_options(info, node, field)
            instance[key] = options
            if key == "checkpoints":
                ckpts = options
            else:
                loras = options
        except (OSError, ValueError):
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


def instances(
    *,
    http: ComfyHttp,
    include_models: bool = True,
    include_catalog: bool = True,
    local_ports: tuple[int, ...] | None = None,
) -> list[dict[str, object]]:
    """Probe local endpoints and established forwards. Compute can also request the cloud catalog."""
    with ThreadPoolExecutor(max_workers=4) as pool:
        tunnels_fut = pool.submit(discover_active_tunnels)
        sessions_fut = pool.submit(_safe_sessions) if include_catalog else None
        tunnels = tunnels_fut.result()
        sessions = sessions_fut.result() if sessions_fut is not None else []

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
        for port in local_ports if local_ports is not None else resolve_studio_runtime().ports:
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
            return _inspect(inst, include_models=include_models, http=http)

        return list(pool.map(_probe, candidates))
