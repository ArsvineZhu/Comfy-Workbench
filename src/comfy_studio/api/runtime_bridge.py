"""ComfyUI discovery, prompt import, and workflow execution."""

from __future__ import annotations

import json
import os
import secrets
import shlex
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import cast

import psutil

from comfy_kit.cloud.colab_runner import ColabCliError, list_sessions
from comfy_kit.manifest import find_repo_root
from comfy_kit.types import as_opt_list, as_opt_table, as_seq


def request_bytes(url: str, payload: dict[str, object] | None = None, *, timeout: float = 10) -> bytes:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return response.read()


def request_json(url: str, payload: dict[str, object] | None = None, *, timeout: float = 10) -> dict[str, object]:
    decoded: object = json.loads(request_bytes(url, payload, timeout=timeout))
    if not isinstance(decoded, dict):
        raise ValueError("Expected a JSON object from ComfyUI")
    return cast(dict[str, object], decoded)


def push_prompt(url: str, positive: str, negative: str, title: str | None) -> dict[str, object]:
    yaml = (
        f"title: {json.dumps(title or 'ComfyStudio', ensure_ascii=False)}\ngroups:\n"
        f"  - name: Prompt\n    positive: {json.dumps(positive, ensure_ascii=False)}\n"
        f"    negative: {json.dumps(negative, ensure_ascii=False)}\n"
    )
    try:
        result = request_json(f"{url.rstrip('/')}/prompt-ide/ax/import-yaml", {"yaml": yaml, "mode": "new"})
        return {"ok": bool(result.get("ok")), "detail": str(result.get("workId", ""))}
    except (OSError, ValueError, urllib.error.URLError) as exc:
        return {"ok": False, "detail": str(exc)}


def _ports() -> list[int]:
    ports = [8188, 8189]
    try:
        path = Path(os.environ.get("COMFY_KIT_LOCAL") or find_repo_root() / "local.toml")
        if path.is_file():
            config = tomllib.loads(path.read_text(encoding="utf-8"))
            port = config.get("local", {}).get("port")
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


def workflow_graph(data: dict[str, object]) -> dict[str, object]:
    checkpoint = str(data["checkpoint"])
    model: list[object] = ["1", 0]
    clip: list[object] = ["1", 1]
    graph: dict[str, object] = {"1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": checkpoint}}}
    if data.get("loraName"):
        strength = float(cast(float, data.get("loraStrength", 1.0)))
        graph["2"] = {
            "class_type": "LoraLoader",
            "inputs": {
                "model": model,
                "clip": clip,
                "lora_name": data["loraName"],
                "strength_model": strength,
                "strength_clip": strength,
            },
        }
        model, clip = ["2", 0], ["2", 1]
    graph.update(
        {
            "3": {"class_type": "CLIPTextEncode", "inputs": {"clip": clip, "text": str(data.get("positive", ""))}},
            "4": {"class_type": "CLIPTextEncode", "inputs": {"clip": clip, "text": str(data.get("negative", ""))}},
            "5": {
                "class_type": "EmptyLatentImage",
                "inputs": {
                    "width": int(cast(int, data.get("width", 1024))),
                    "height": int(cast(int, data.get("height", 1024))),
                    "batch_size": 1,
                },
            },
            "6": {
                "class_type": "KSampler",
                "inputs": {
                    "model": model,
                    "positive": ["3", 0],
                    "negative": ["4", 0],
                    "latent_image": ["5", 0],
                    "seed": int(cast(int, data.get("seed") if data.get("seed") is not None else secrets.randbits(63))),
                    "steps": int(cast(int, data.get("steps", 20))),
                    "cfg": float(cast(float, data.get("cfg", 7))),
                    "sampler_name": "euler",
                    "scheduler": "normal",
                    "denoise": 1.0,
                },
            },
            "7": {"class_type": "VAEDecode", "inputs": {"samples": ["6", 0], "vae": ["1", 2]}},
            "8": {"class_type": "SaveImage", "inputs": {"images": ["7", 0], "filename_prefix": "ComfyStudio"}},
        }
    )
    return graph


def run_workflow(data: dict[str, object], *, timeout: float = 300) -> tuple[str, bytes]:
    base = str(data["instanceUrl"]).rstrip("/")
    response = request_json(f"{base}/prompt", {"prompt": workflow_graph(data)})
    prompt_id = str(response["prompt_id"])
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        history = request_json(f"{base}/history/{urllib.parse.quote(prompt_id, safe='')}")
        entry = history.get(prompt_id)
        if isinstance(entry, dict):
            record = cast(dict[str, object], entry)
            status = record.get("status")
            if isinstance(status, dict) and cast(dict[str, object], status).get("status_str") == "error":
                raise RuntimeError(f"ComfyUI execution failed: {status}")
            outputs = record.get("outputs", {})
            if isinstance(outputs, dict):
                for output in cast(dict[str, object], outputs).values():
                    if isinstance(output, dict):
                        images = cast(dict[str, object], output).get("images")
                        if isinstance(images, list) and images and isinstance(images[0], dict):
                            item = cast(dict[str, object], images[0])
                            params = urllib.parse.urlencode(
                                {key: str(item.get(key, "")) for key in ("filename", "subfolder", "type")}
                            )
                            return prompt_id, request_bytes(f"{base}/view?{params}")
        time.sleep(0.5)
    raise TimeoutError(f"Timed out waiting for ComfyUI prompt {prompt_id}")
