"""ComfyUI discovery and PromptIDE HTTP bridge."""

from __future__ import annotations

import json
import os
import shlex
import tomllib
import urllib.error
import urllib.request
from pathlib import Path
from typing import cast

import psutil

from comfy_kit.cloud.colab_runner import ColabCliError, list_sessions
from comfy_kit.manifest import find_repo_root
from comfy_kit.types import as_opt_list, as_opt_table, as_seq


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


def push_prompt(url: str, positive: str, negative: str, title: str | None, *, mode: str = "new") -> dict[str, object]:
    import_mode = "replace" if mode == "replace" else "new"
    yaml = (
        f"title: {json.dumps(title or 'ComfyStudio', ensure_ascii=False)}\ngroups:\n"
        f"  - name: Prompt\n    positive: {json.dumps(positive, ensure_ascii=False)}\n"
        f"    negative: {json.dumps(negative, ensure_ascii=False)}\n"
    )
    try:
        result = request_json(f"{url.rstrip('/')}/prompt-ide/ax/import-yaml", {"yaml": yaml, "mode": import_mode})
        return {"ok": bool(result.get("ok")), "detail": str(result.get("workId", ""))}
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        try:
            err_json = cast(dict[str, object], json.loads(body))
            err = as_opt_table(err_json.get("error"))
            msg = str(err.get("message")) if err and err.get("message") else body
        except (ValueError, TypeError):
            msg = body or str(exc)
        return {"ok": False, "detail": msg}
    except (OSError, ValueError, urllib.error.URLError) as exc:
        return {"ok": False, "detail": str(exc)}


def _ports() -> list[int]:
    ports = [8188, 8189]
    try:
        path = Path(os.environ.get("COMFY_KIT_LOCAL") or find_repo_root() / "local.toml")
        if path.is_file():
            config = tomllib.loads(path.read_text(encoding="utf-8"))
            local_sec = as_opt_table(config.get("local"))
            port = local_sec.get("port") if local_sec else None
            if isinstance(port, int) and 0 < port < 65536 and port not in ports:
                ports.insert(0, port)
    except (OSError, ValueError, TypeError):
        pass
    return ports


def _options(info: dict[str, object], node: str, field: str) -> list[str]:
    obj = as_opt_table(info.get(node)) or {}
    inputs = as_opt_table(obj.get("input")) or {}
    required = as_opt_table(inputs.get("required")) or {}
    spec = as_seq(required.get(field))
    if not spec:
        return []
    values = as_opt_list(spec[0])
    if values is None and len(spec) > 1:
        meta = as_opt_table(spec[1]) or {}
        values = as_opt_list(meta.get("options"))
    return [str(value) for value in values] if values else []


def _inspect(instance: dict[str, object]) -> dict[str, object]:
    url = str(instance["url"])
    if not url:
        return instance
    try:
        stats = request_json(f"{url}/system_stats", timeout=1)
    except (OSError, ValueError, urllib.error.URLError):
        return instance
    instance.update(online=True, hardware=stats.get("devices", instance.get("hardware", [])))
    for node, field, key in (
        ("CheckpointLoaderSimple", "ckpt_name", "checkpoints"),
        ("LoraLoader", "lora_name", "loras"),
    ):
        try:
            info = request_json(f"{url}/object_info/{node}", timeout=2)
            instance[key] = _options(info, node, field)
        except (OSError, ValueError, urllib.error.URLError):
            continue
    return instance


def _tunnels() -> dict[str, int]:
    tunnels: dict[str, int] = {}
    for process in psutil.process_iter():
        try:
            args = process.cmdline()
            if process.name().lower() not in {"ssh", "ssh.exe"} or not args or args[-1] != "root@colab-runtime":
                continue
            if "-L" not in args:
                continue
            forward = args[args.index("-L") + 1].split(":")
            proxy = next((arg.removeprefix("ProxyCommand=") for arg in args if arg.startswith("ProxyCommand=")), "")
            proxy_args = shlex.split(proxy.replace("%%", "%"))
            if len(forward) == 3 and forward[1] == "127.0.0.1" and proxy_args[1:4] == ["ssh", "--proxy-mode", "-s"]:
                tunnels[proxy_args[4]] = int(forward[0])
        except (psutil.NoSuchProcess, psutil.AccessDenied, ValueError, IndexError):
            continue
    return tunnels


def active_tunnels() -> dict[str, int]:
    return _tunnels()


def instances() -> list[dict[str, object]]:
    result: list[dict[str, object]] = []
    tunnels = _tunnels()
    try:
        sessions = list_sessions()
    except (ColabCliError, OSError):
        sessions = []
    used_ports: set[int] = set()
    for session in sessions:
        port = tunnels.get(session.name)
        if port is not None:
            used_ports.add(port)
        url = f"http://127.0.0.1:{port}" if port is not None else ""
        result.append(
            _inspect(
                {
                    "id": session.endpoint,
                    "kind": "colab",
                    "name": session.name,
                    "url": url,
                    "online": False,
                    "checkpoints": [],
                    "loras": [],
                    "hardware": session.hardware,
                }
            )
        )
    for port in _ports():
        if port in used_ports:
            continue
        url = f"http://127.0.0.1:{port}"
        result.append(
            _inspect(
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
        )
    return result
