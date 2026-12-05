"""OpenAI-compatible LLM configuration and synchronous scene decomposition client."""

from __future__ import annotations

import json
import math
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from urllib.parse import urlsplit

from comfy_studio.studio.store import StudioStore
from comfy_studio.studio.types import JsonObject, StudioApiError, is_json_dict, is_object_list

_KV_KEY = "llm_settings"

LLM_SLOTS: tuple[str, ...] = (
    "subject",
    "appearance",
    "wardrobe",
    "pose_expression",
    "composition",
    "scene_lighting",
    "negative",
)

type HttpJsonFn = Callable[[str, JsonObject | None, dict[str, str], float, bool], tuple[int, object]]


@dataclass(frozen=True, slots=True)
class LlmSettings:
    enabled: bool = False
    base_url: str = ""
    model: str = ""
    api_key: str = ""
    timeout_seconds: float = 30.0


def _validate_base_url(raw: object) -> str:
    if not isinstance(raw, str):
        raise StudioApiError("INVALID_REQUEST", "接口地址必须是字符串。")
    cleaned = raw.strip().rstrip("/")
    if not cleaned:
        return ""
    parsed = urlsplit(cleaned)
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.netloc:
        raise StudioApiError("INVALID_REQUEST", "接口地址须以 http:// 或 https:// 开头。")
    return cleaned


def _validate_timeout(raw: object) -> float:
    if isinstance(raw, bool) or not isinstance(raw, int | float) or not math.isfinite(float(raw)):
        raise StudioApiError("INVALID_REQUEST", "超时时间必须是有效数字。")
    return max(5.0, min(120.0, float(raw)))


def mask_api_key(api_key: str) -> str:
    if not api_key:
        return ""
    return "***" if len(api_key) <= 8 else f"{api_key[:3]}...{api_key[-4:]}"


def serialize_llm_settings(cfg: LlmSettings) -> JsonObject:
    return {
        "enabled": cfg.enabled,
        "baseUrl": cfg.base_url,
        "model": cfg.model,
        "timeoutSeconds": cfg.timeout_seconds,
        "hasApiKey": bool(cfg.api_key),
        "apiKeyPreview": mask_api_key(cfg.api_key),
    }


def load_llm_settings(store: StudioStore) -> LlmSettings:
    raw = store.get_kv(_KV_KEY)
    if not is_json_dict(raw):
        return LlmSettings()
    enabled = raw.get("enabled") if type(raw.get("enabled")) is bool else False
    model = str(raw["model"]).strip() if isinstance(raw.get("model"), str) else ""
    api_key = str(raw["apiKey"]).strip() if isinstance(raw.get("apiKey"), str) else ""
    try:
        base_url = _validate_base_url(raw.get("baseUrl", ""))
    except StudioApiError:
        base_url = ""
    raw_timeout = raw.get("timeoutSeconds", 30.0)
    timeout = 30.0
    if not isinstance(raw_timeout, bool) and isinstance(raw_timeout, int | float) and math.isfinite(float(raw_timeout)):
        timeout = max(5.0, min(120.0, float(raw_timeout)))
    return LlmSettings(enabled=bool(enabled), base_url=base_url, model=model, api_key=api_key, timeout_seconds=timeout)


def merge_llm_settings(current: LlmSettings, patch: Mapping[str, object]) -> LlmSettings:
    enabled = current.enabled
    if "enabled" in patch:
        if type(patch["enabled"]) is not bool:
            raise StudioApiError("INVALID_REQUEST", "启用开关必须是布尔值。")
        enabled = bool(patch["enabled"])
    base_url = _validate_base_url(patch["baseUrl"]) if "baseUrl" in patch else current.base_url
    model = current.model
    if "model" in patch:
        if not isinstance(patch["model"], str):
            raise StudioApiError("INVALID_REQUEST", "模型名称必须是字符串。")
        model = patch["model"].strip()
        if len(model) > 200:
            raise StudioApiError("INVALID_REQUEST", "模型名称长度不能超过 200 字符。")
    timeout = _validate_timeout(patch["timeoutSeconds"]) if "timeoutSeconds" in patch else current.timeout_seconds
    api_key = current.api_key
    if "clearApiKey" in patch:
        if type(patch["clearApiKey"]) is not bool:
            raise StudioApiError("INVALID_REQUEST", "清除密钥标记必须是布尔值。")
        if patch["clearApiKey"]:
            api_key = ""
    if "apiKey" in patch:
        if not isinstance(patch["apiKey"], str):
            raise StudioApiError("INVALID_REQUEST", "API Key 必须是字符串。")
        if patch["apiKey"].strip():
            api_key = patch["apiKey"].strip()
    return LlmSettings(enabled=enabled, base_url=base_url, model=model, api_key=api_key, timeout_seconds=timeout)


def save_llm_settings(store: StudioStore, patch: Mapping[str, object]) -> LlmSettings:
    updated = merge_llm_settings(load_llm_settings(store), patch)
    store.put_kv(
        _KV_KEY,
        {
            "enabled": updated.enabled,
            "baseUrl": updated.base_url,
            "model": updated.model,
            "apiKey": updated.api_key,
            "timeoutSeconds": updated.timeout_seconds,
        },
    )
    return updated


def _use_env_proxy(base_url: str) -> bool:
    host = (urlsplit(base_url).hostname or "").lower()
    return host not in {"127.0.0.1", "localhost", "::1"}


def _default_http_json(
    url: str,
    body: JsonObject | None,
    headers: dict[str, str],
    timeout_seconds: float,
    use_proxy: bool,
) -> tuple[int, object]:
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method="POST" if body is not None else "GET")
    opener = (
        urllib.request.build_opener() if use_proxy else urllib.request.build_opener(urllib.request.ProxyHandler({}))
    )
    try:
        with opener.open(req, timeout=timeout_seconds) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return int(resp.status), json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as exc:
        raw_err = exc.read().decode("utf-8", errors="replace")
        try:
            parsed: object = json.loads(raw_err)
        except ValueError:
            parsed = {"raw": raw_err}
        return int(exc.code), parsed
    except (OSError, ValueError, urllib.error.URLError) as exc:
        raise StudioApiError("PROVIDER_UNAVAILABLE", f"LLM 连接失败: {exc}", status=502, retryable=True) from exc


def _auth_headers(api_key: str) -> dict[str, str]:
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    return headers


def _strip_json_fences(content: str) -> str:
    text = content.strip()
    if text.startswith("```"):
        lines = text.splitlines()
        if lines and lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        text = "\n".join(lines).strip()
    start, end = text.find("{"), text.rfind("}")
    return text[start : end + 1] if start >= 0 and end > start else text


def _normalize_slots(parsed: JsonObject) -> dict[str, list[str]]:
    output: dict[str, list[str]] = {slot: [] for slot in LLM_SLOTS}
    for slot in LLM_SLOTS:
        raw_items = parsed.get(slot)
        if not is_object_list(raw_items):
            continue
        seen: set[str] = set()
        for entry in raw_items:
            if not isinstance(entry, str):
                continue
            phrase = " ".join(entry.strip().split())
            if not phrase or len(phrase) > 120 or phrase.casefold() in seen:
                continue
            seen.add(phrase.casefold())
            output[slot].append(phrase)
            if len(output[slot]) >= 24:
                break
    if not any(output.values()):
        raise StudioApiError("UPSTREAM_INVALID_RESPONSE", "LLM 返回的 JSON 中没有可用概念词。", status=502)
    return output


def test_llm_connection(cfg: LlmSettings, *, http_fn: HttpJsonFn | None = None) -> JsonObject:
    if not cfg.base_url or not cfg.model:
        raise StudioApiError("INVALID_REQUEST", "请先填写接口地址与模型名称。")
    call = http_fn or _default_http_json
    headers = _auth_headers(cfg.api_key)
    use_proxy = _use_env_proxy(cfg.base_url)
    started = time.perf_counter()
    body: JsonObject = {
        "model": cfg.model,
        "messages": [{"role": "user", "content": "Reply OK"}],
        "max_tokens": 8,
        "temperature": 0,
    }
    status, data = call(f"{cfg.base_url}/chat/completions", body, headers, cfg.timeout_seconds, use_proxy)
    if 200 <= status < 300:
        if not is_json_dict(data):
            raise StudioApiError("UPSTREAM_INVALID_RESPONSE", "LLM 接口返回格式无效。", status=502)
        return {
            "ok": True,
            "latencyMs": int((time.perf_counter() - started) * 1000),
            "model": cfg.model,
            "message": "连接成功, 对话接口可用。",
        }
    if status not in {404, 405}:
        raise StudioApiError("PROVIDER_UNAVAILABLE", f"LLM 服务返回状态 {status}。", status=502)
    m_status, _ = call(f"{cfg.base_url}/models", None, headers, cfg.timeout_seconds, use_proxy)
    if 200 <= m_status < 300:
        return {
            "ok": True,
            "latencyMs": int((time.perf_counter() - started) * 1000),
            "model": cfg.model,
            "message": "连接成功, 模型列表可达。",
        }
    raise StudioApiError("PROVIDER_UNAVAILABLE", f"LLM 服务返回状态 {m_status}。", status=502)


def _build_system_prompt(include_sensitive: bool) -> str:
    safety = "" if include_sensitive else " Keep all phrases strictly safe-for-work and avoid explicit terms."
    return (
        "You convert natural-language anime/illustration scene descriptions into atomic "
        "Danbooru-style English concept phrases. Output ONLY one JSON object with exact keys: "
        '"subject", "appearance", "wardrobe", "pose_expression", "composition", "scene_lighting", "negative". '
        "Each value must be an array of short atomic English Danbooru tags or concept phrases. Split compound clauses "
        "into atomic phrases. Rewrite semantic negations into positive tags. Put explicit exclusions in negative."
        f"{safety}"
    )


def decompose_scene_with_llm(
    cfg: LlmSettings,
    description: str,
    *,
    include_sensitive: bool,
    http_fn: HttpJsonFn | None = None,
) -> dict[str, list[str]]:
    if not cfg.base_url or not cfg.model:
        raise StudioApiError("INVALID_REQUEST", "尚未配置 LLM 接口地址或模型名称。")
    call = http_fn or _default_http_json
    headers = _auth_headers(cfg.api_key)
    use_proxy = _use_env_proxy(cfg.base_url)
    messages: list[JsonObject] = [
        {"role": "system", "content": _build_system_prompt(include_sensitive)},
        {"role": "user", "content": description},
    ]
    payload: JsonObject = {
        "model": cfg.model,
        "messages": messages,
        "temperature": 0.1,
        "response_format": {"type": "json_object"},
    }
    status, raw_data = call(f"{cfg.base_url}/chat/completions", payload, headers, cfg.timeout_seconds, use_proxy)
    if status == 400:
        fallback_payload: JsonObject = {"model": cfg.model, "messages": messages, "temperature": 0.1}
        status, raw_data = call(
            f"{cfg.base_url}/chat/completions", fallback_payload, headers, cfg.timeout_seconds, use_proxy
        )
    if not (200 <= status < 300):
        raise StudioApiError("PROVIDER_UNAVAILABLE", f"LLM 请求失败 ({status})。", status=502)
    if not is_json_dict(raw_data):
        raise StudioApiError("UPSTREAM_INVALID_RESPONSE", "LLM 返回结果不是 JSON 对象。", status=502)
    choices = raw_data.get("choices")
    if not is_object_list(choices) or not choices or not is_json_dict(choices[0]):
        raise StudioApiError("UPSTREAM_INVALID_RESPONSE", "LLM 响应缺少 choices 内容。", status=502)
    message = choices[0].get("message")
    content = message.get("content") if is_json_dict(message) else None
    if not isinstance(content, str):
        raise StudioApiError("UPSTREAM_INVALID_RESPONSE", "LLM 响应缺少 message.content。", status=502)
    try:
        parsed: object = json.loads(_strip_json_fences(content))
    except ValueError as exc:
        raise StudioApiError("UPSTREAM_INVALID_RESPONSE", "LLM 返回内容不是有效的 JSON。", status=502) from exc
    if not is_json_dict(parsed):
        raise StudioApiError("UPSTREAM_INVALID_RESPONSE", "LLM 返回 JSON 结构无效。", status=502)
    return _normalize_slots(parsed)
