"""Verify ComfyUI API readiness over localhost or forwarded tunnel ports."""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request

from comfy_kit.types import KitConfig, VerifyResult, as_opt_list, as_opt_table, as_seq, as_table, as_table_list


def probe_host(listen: str) -> str:
    addresses = [address.strip() for address in listen.split(",")]
    if not all(addresses):
        raise ValueError("The listen address must contain an IP address or hostname.")
    hosts = {"0.0.0.0": "127.0.0.1", "::": "::1"}  # noqa: S104 - normalize the bind address to a probe address
    return hosts.get(addresses[0], addresses[0])


def endpoint_url(port: int, *, host: str = "127.0.0.1") -> str:
    address = f"[{host}]" if ":" in host else host
    return f"http://{address}:{port}"


def _get_json(url: str, timeout: float = 10.0) -> object:
    with urllib.request.urlopen(url, timeout=timeout) as resp:
        status = int(getattr(resp, "status", 200))
        if status != 200:
            raise RuntimeError(f"HTTP {status} for {url}")
        raw_bytes: object = resp.read()
        if not isinstance(raw_bytes, (bytes, bytearray)):
            raise RuntimeError(f"Expected bytes body for {url}")
        decoded: object = json.loads(bytes(raw_bytes).decode("utf-8"))
        return decoded


def probe_endpoint(
    port: int, timeout: float = 2.5, *, host: str = "127.0.0.1"
) -> tuple[bool, dict[str, object] | None]:
    try:
        raw = _get_json(f"{endpoint_url(port, host=host)}/system_stats", timeout=timeout)
        return (True, as_table(raw, "system_stats"))
    except (OSError, urllib.error.URLError, TimeoutError, ValueError, RuntimeError, json.JSONDecodeError):
        return (False, None)


def _extract_combo_options(object_info: dict[str, object], node_name: str, field_name: str) -> list[str]:
    node_val = as_opt_table(object_info.get(node_name))
    if node_val is None:
        return []
    input_val = as_opt_table(node_val.get("input"))
    if input_val is None:
        return []
    req_val = as_opt_table(input_val.get("required"))
    if req_val is None:
        return []
    spec = as_seq(req_val.get(field_name))
    if not spec:
        return []
    first = as_opt_list(spec[0])
    if first is not None:
        return [str(x) for x in first]
    if len(spec) > 1:
        meta = as_opt_table(spec[1])
        if meta is not None:
            opts = as_opt_list(meta.get("options"))
            if opts is not None:
                return [str(x) for x in opts]
    return []


def check_object_info(
    cfg: KitConfig,
    stats: dict[str, object],
    object_info: dict[str, object],
    workflows: list[str] | None,
) -> VerifyResult:
    sys_info = as_opt_table(stats.get("system")) or {}
    missing_nodes = [n for n in cfg.verify.required_nodes if n not in object_info]

    missing_models: list[str] = []
    for key, expected_items in cfg.verify.required_models.items():
        node_name, field_name = key.split(".", 1)
        options = set(_extract_combo_options(object_info, node_name, field_name))
        for item in expected_items:
            if item not in options:
                missing_models.append(f"{key}:{item}")

    lora_opts = _extract_combo_options(object_info, "LoraLoader", "lora_name")
    wf_list = list(workflows) if workflows is not None else []
    wf_set = set(wf_list)
    missing_workflows = [w for w in cfg.verify.workflows if w not in wf_set]

    devices_raw = as_opt_list(stats.get("devices"))
    devices = as_table_list(devices_raw, "system_stats.devices") if devices_raw is not None else []

    ok = not missing_nodes and not missing_models and not missing_workflows
    return VerifyResult(
        ok=ok,
        comfy_version=str(sys_info.get("comfyui_version", "")),
        python_version=str(sys_info.get("python_version", "")),
        pytorch_version=str(sys_info.get("pytorch_version", "")),
        devices=devices,
        total_nodes=len(object_info),
        missing_nodes=missing_nodes,
        missing_models=missing_models,
        lora_count=len(lora_opts),
        workflows=wf_list,
        missing_workflows=missing_workflows,
    )


def verify_endpoint(
    cfg: KitConfig, port: int, retries: int = 8, delay: float = 1.5, *, host: str = "127.0.0.1"
) -> VerifyResult:
    base = endpoint_url(port, host=host)
    stats: dict[str, object] | None = None
    last_err = ""
    for _ in range(max(1, retries)):
        try:
            stats = as_table(_get_json(f"{base}/system_stats", timeout=10.0), "system_stats")
            break
        except (OSError, urllib.error.URLError, TimeoutError, ValueError, RuntimeError, json.JSONDecodeError) as exc:
            last_err = str(exc)
            time.sleep(delay)

    if stats is None:
        return VerifyResult(ok=False, error=f"Cannot reach {base}/system_stats: {last_err}")

    try:
        object_info = as_table(_get_json(f"{base}/object_info", timeout=15.0), "object_info")
        wf_items = as_opt_list(_get_json(f"{base}/api/userdata?dir=workflows", timeout=10.0))
        workflows = [str(item) for item in wf_items] if wf_items is not None else None
    except (OSError, urllib.error.URLError, TimeoutError, ValueError, RuntimeError, json.JSONDecodeError) as exc:
        return VerifyResult(ok=False, error=f"API query failed on {base}: {exc}")

    result = check_object_info(cfg, stats, object_info, workflows)
    if "PromptIDE" in cfg.verify.required_nodes:
        result.keyword_dictionary = False
        if "PromptIDE" in object_info:
            try:
                integration = as_opt_table(_get_json(f"{base}/api/prompt-ide/integrations/status"))
                payload = (
                    as_opt_table(integration.get("data")) if integration and integration.get("ok") is True else None
                )
                providers = as_opt_list(payload.get("providers")) if payload else None
                result.keyword_dictionary = any(
                    provider.get("id") == "keyword" and provider.get("state") == "ready"
                    for provider in as_table_list(providers or [], "Prompt IDE providers")
                )
            except (OSError, TimeoutError, ValueError, RuntimeError):
                pass
        result.ok = result.ok and result.keyword_dictionary
    return result


def format_verify_summary(res: VerifyResult, port: int, *, host: str = "127.0.0.1") -> str:
    if res.error:
        return f"VERIFY FAILED: {res.error}"
    lines = [f"ComfyUI {res.comfy_version} ready at {endpoint_url(port, host=host)}"]
    for dev in res.devices:
        raw_vram = dev.get("vram_total", 0)
        vram_num = float(raw_vram) if isinstance(raw_vram, (int, float)) else 0.0
        vram_gb = vram_num / (1024**3)
        lines.append(f"  GPU       : {dev.get('name')} ({vram_gb:.2f} GiB VRAM)")
    lines.append(f"  Nodes     : {res.total_nodes} total | missing core: {res.missing_nodes or 'none'}")
    lines.append(f"  Models    : LoRAs={res.lora_count} | missing core: {res.missing_models or 'none'}")
    if res.keyword_dictionary is not None:
        state = "ready" if res.keyword_dictionary else "unavailable; sync the full Prompt IDE runtime to this host"
        lines.append(f"  Prompt IDE keyword dictionary: {state}")
    lines.append(
        f"  Workflows : {len(res.workflows)} visible {res.workflows} | missing: {res.missing_workflows or 'none'}"
    )
    return "\n".join(lines)
