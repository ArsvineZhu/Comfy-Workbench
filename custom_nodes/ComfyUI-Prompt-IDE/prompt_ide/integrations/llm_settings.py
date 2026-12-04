"""OpenAI-compatible LLM configuration and scene decomposition client."""

from __future__ import annotations

import json
import math
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from aiohttp import ClientError, ClientSession, ClientTimeout

from .._types import JsonObject, is_json_dict, is_object_list
from ..storage import atomic_write_json
from .semantic_manager import IntegrationError

LLM_SLOTS: tuple[str, ...] = (
    "subject",
    "appearance",
    "wardrobe",
    "pose_expression",
    "composition",
    "scene_lighting",
    "negative",
)

type SessionFactory = Callable[[float, bool], ClientSession]


@dataclass(frozen=True, slots=True)
class LlmSettings:
    enabled: bool = False
    base_url: str = ""
    model: str = ""
    api_key: str = ""
    timeout_seconds: float = 30.0


def settings_file(root: Path) -> Path:
    return root / "integrations" / "llm_settings.json"


def _bad(message: str) -> IntegrationError:
    return IntegrationError("INVALID_REQUEST", message, 400, retryable=False)


def _validate_base_url(raw: object) -> str:
    if not isinstance(raw, str):
        raise _bad("接口地址必须是字符串。")
    cleaned = raw.strip().rstrip("/")
    if not cleaned:
        return ""
    parsed = urlsplit(cleaned)
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.netloc:
        raise _bad("接口地址须以 http:// 或 https:// 开头。")
    return cleaned


def _validate_timeout(raw: object) -> float:
    if isinstance(raw, bool) or not isinstance(raw, int | float) or not math.isfinite(float(raw)):
        raise _bad("超时时间必须是有效数字。")
    return max(5.0, min(120.0, float(raw)))


def mask_api_key(api_key: str) -> str:
    if not api_key:
        return ""
    if len(api_key) <= 8:
        return "***"
    return f"{api_key[:3]}...{api_key[-4:]}"


def serialize_llm_settings(cfg: LlmSettings) -> JsonObject:
    return {
        "enabled": cfg.enabled,
        "baseUrl": cfg.base_url,
        "model": cfg.model,
        "timeoutSeconds": cfg.timeout_seconds,
        "hasApiKey": bool(cfg.api_key),
        "apiKeyPreview": mask_api_key(cfg.api_key),
    }


def load_llm_settings(root: Path) -> LlmSettings:
    path = settings_file(root)
    if not path.is_file():
        return LlmSettings()
    try:
        raw: object = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return LlmSettings()
    if not is_json_dict(raw):
        return LlmSettings()
    raw_enabled = raw.get("enabled")
    enabled = raw_enabled if type(raw_enabled) is bool else False
    raw_model = raw.get("model")
    model = raw_model.strip() if isinstance(raw_model, str) else ""
    raw_key = raw.get("apiKey")
    api_key = raw_key.strip() if isinstance(raw_key, str) else ""
    try:
        base_url = _validate_base_url(raw.get("baseUrl", ""))
    except IntegrationError:
        base_url = ""
    raw_timeout = raw.get("timeoutSeconds", 30.0)
    timeout = 30.0
    if not isinstance(raw_timeout, bool) and isinstance(raw_timeout, int | float) and math.isfinite(float(raw_timeout)):
        timeout = max(5.0, min(120.0, float(raw_timeout)))
    return LlmSettings(
        enabled=bool(enabled),
        base_url=base_url,
        model=model,
        api_key=api_key,
        timeout_seconds=timeout,
    )


def merge_llm_settings(current: LlmSettings, patch: Mapping[str, object]) -> LlmSettings:
    enabled = current.enabled
    if "enabled" in patch:
        raw_enabled = patch["enabled"]
        if type(raw_enabled) is not bool:
            raise _bad("启用开关必须是布尔值。")
        enabled = raw_enabled

    base_url = _validate_base_url(patch["baseUrl"]) if "baseUrl" in patch else current.base_url

    model = current.model
    if "model" in patch:
        raw_model = patch["model"]
        if not isinstance(raw_model, str):
            raise _bad("模型名称必须是字符串。")
        model = raw_model.strip()
        if len(model) > 200:
            raise _bad("模型名称长度不能超过 200 字符。")

    timeout = _validate_timeout(patch["timeoutSeconds"]) if "timeoutSeconds" in patch else current.timeout_seconds

    api_key = current.api_key
    if "clearApiKey" in patch:
        raw_clear = patch["clearApiKey"]
        if type(raw_clear) is not bool:
            raise _bad("清除密钥标记必须是布尔值。")
        if raw_clear:
            api_key = ""
    if "apiKey" in patch:
        raw_key = patch["apiKey"]
        if not isinstance(raw_key, str):
            raise _bad("API Key 必须是字符串。")
        if raw_key.strip():
            api_key = raw_key.strip()

    return LlmSettings(
        enabled=enabled,
        base_url=base_url,
        model=model,
        api_key=api_key,
        timeout_seconds=timeout,
    )


def save_llm_settings(root: Path, patch: Mapping[str, object]) -> LlmSettings:
    updated = merge_llm_settings(load_llm_settings(root), patch)
    payload: JsonObject = {
        "enabled": updated.enabled,
        "baseUrl": updated.base_url,
        "model": updated.model,
        "apiKey": updated.api_key,
        "timeoutSeconds": updated.timeout_seconds,
    }
    atomic_write_json(settings_file(root), payload)
    return updated


def _default_session(timeout_seconds: float, trust_env: bool) -> ClientSession:
    return ClientSession(timeout=ClientTimeout(total=timeout_seconds), trust_env=trust_env)


def _use_env_proxy(base_url: str) -> bool:
    host = (urlsplit(base_url).hostname or "").lower()
    return host not in {"127.0.0.1", "localhost", "::1"}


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
    start = text.find("{")
    end = text.rfind("}")
    if start >= 0 and end > start:
        return text[start : end + 1]
    return text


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
            if not phrase or len(phrase) > 120:
                continue
            folded = phrase.casefold()
            if folded in seen:
                continue
            seen.add(folded)
            output[slot].append(phrase)
            if len(output[slot]) >= 24:
                break
    if not any(output.values()):
        raise IntegrationError("UPSTREAM_INVALID_RESPONSE", "LLM 返回的 JSON 中没有可用概念词。", 502)
    return output


async def test_llm_connection(
    cfg: LlmSettings,
    *,
    session_factory: SessionFactory | None = None,
) -> JsonObject:
    if not cfg.base_url or not cfg.model:
        raise _bad("请先填写接口地址与模型名称。")
    make_session = session_factory or _default_session
    headers = _auth_headers(cfg.api_key)
    started = time.perf_counter()
    try:
        async with make_session(cfg.timeout_seconds, _use_env_proxy(cfg.base_url)) as session:
            body: JsonObject = {
                "model": cfg.model,
                "messages": [{"role": "user", "content": "Reply OK"}],
                "max_tokens": 8,
                "temperature": 0,
            }
            async with session.post(f"{cfg.base_url}/chat/completions", json=body, headers=headers) as resp:
                if 200 <= resp.status < 300:
                    data: object = await resp.json()
                    if not is_json_dict(data):
                        raise IntegrationError("UPSTREAM_INVALID_RESPONSE", "LLM 接口返回格式无效。", 502)
                    latency = int((time.perf_counter() - started) * 1000)
                    return {"ok": True, "latencyMs": latency, "model": cfg.model, "message": "连接成功，对话接口可用。"}
                if resp.status not in {404, 405}:
                    raise IntegrationError("PROVIDER_UNAVAILABLE", f"LLM 服务返回状态 {resp.status}。", 502)
            async with session.get(f"{cfg.base_url}/models", headers=headers) as models_resp:
                if 200 <= models_resp.status < 300:
                    latency = int((time.perf_counter() - started) * 1000)
                    return {"ok": True, "latencyMs": latency, "model": cfg.model, "message": "连接成功，模型列表可达。"}
                raise IntegrationError("PROVIDER_UNAVAILABLE", f"LLM 服务返回状态 {models_resp.status}。", 502)
    except IntegrationError:
        raise
    except (TimeoutError, ClientError, ValueError) as error:
        raise IntegrationError("PROVIDER_UNAVAILABLE", f"LLM 连接失败：{error}", 502) from error


def _build_system_prompt(include_sensitive: bool) -> str:
    safety = "" if include_sensitive else " Keep all phrases strictly safe-for-work and avoid explicit terms."
    return (
        "You convert natural-language anime/illustration scene descriptions into atomic Danbooru-style English concept phrases. "
        "Output ONLY one JSON object with exact keys: "
        '"subject", "appearance", "wardrobe", "pose_expression", "composition", "scene_lighting", "negative". '
        "Each value must be an array of short atomic English Danbooru tags or concept phrases. "
        "Split compound clauses into atomic phrases. Rewrite semantic negations into positive tags "
        "(e.g. 'no shoes / barefoot' -> 'barefoot' in wardrobe, 'not looking at camera' -> 'looking away' in pose_expression, "
        "'plain white background' -> 'white background', 'simple background' in scene_lighting). "
        "Put explicit exclusions (e.g. avoid blur, no extra people) in negative."
        f"{safety}"
    )


def _extract_choice_content(payload: object) -> str:
    if not is_json_dict(payload):
        raise IntegrationError("UPSTREAM_INVALID_RESPONSE", "LLM 返回结果不是 JSON 对象。", 502)
    choices = payload.get("choices")
    if not is_object_list(choices) or not choices or not is_json_dict(choices[0]):
        raise IntegrationError("UPSTREAM_INVALID_RESPONSE", "LLM 响应缺少 choices 内容。", 502)
    message = choices[0].get("message")
    if not is_json_dict(message):
        raise IntegrationError("UPSTREAM_INVALID_RESPONSE", "LLM 响应缺少 message 内容。", 502)
    content = message.get("content")
    if not isinstance(content, str):
        raise IntegrationError("UPSTREAM_INVALID_RESPONSE", "LLM 响应缺少 message.content。", 502)
    return content


async def decompose_scene_with_llm(
    cfg: LlmSettings,
    description: str,
    *,
    include_sensitive: bool,
    session_factory: SessionFactory | None = None,
) -> dict[str, list[str]]:
    if not cfg.base_url or not cfg.model:
        raise _bad("尚未配置 LLM 接口地址或模型名称。")
    make_session = session_factory or _default_session
    headers = _auth_headers(cfg.api_key)
    messages: list[JsonObject] = [
        {"role": "system", "content": _build_system_prompt(include_sensitive)},
        {"role": "user", "content": description},
    ]
    try:
        async with make_session(cfg.timeout_seconds, _use_env_proxy(cfg.base_url)) as session:
            payload: JsonObject = {
                "model": cfg.model,
                "messages": messages,
                "temperature": 0.1,
                "response_format": {"type": "json_object"},
            }
            async with session.post(f"{cfg.base_url}/chat/completions", json=payload, headers=headers) as resp:
                if resp.status == 400:
                    payload_plain: JsonObject = {"model": cfg.model, "messages": messages, "temperature": 0.1}
                    async with session.post(
                        f"{cfg.base_url}/chat/completions", json=payload_plain, headers=headers
                    ) as retry_resp:
                        if not retry_resp.ok:
                            raise IntegrationError("PROVIDER_UNAVAILABLE", f"LLM 请求失败 ({retry_resp.status})。", 502)
                        raw_data: object = await retry_resp.json()
                elif not resp.ok:
                    raise IntegrationError("PROVIDER_UNAVAILABLE", f"LLM 请求失败 ({resp.status})。", 502)
                else:
                    raw_data = await resp.json()
    except IntegrationError:
        raise
    except (TimeoutError, ClientError, ValueError) as error:
        raise IntegrationError("PROVIDER_UNAVAILABLE", f"LLM 请求失败：{error}", 502) from error

    content = _extract_choice_content(raw_data)
    try:
        parsed: object = json.loads(_strip_json_fences(content))
    except ValueError as error:
        raise IntegrationError("UPSTREAM_INVALID_RESPONSE", "LLM 返回内容不是有效的 JSON。", 502) from error
    if not is_json_dict(parsed):
        raise IntegrationError("UPSTREAM_INVALID_RESPONSE", "LLM 返回 JSON 结构无效。", 502)
    return _normalize_slots(parsed)
