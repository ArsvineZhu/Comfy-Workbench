"""Pooled HTTP requests to local and tunneled ComfyUI instances."""

from __future__ import annotations

import json
import threading
from collections.abc import Generator, Iterable, Mapping
from contextlib import contextmanager
from pathlib import Path

import urllib3
from urllib3.exceptions import HTTPError
from urllib3.util import Retry

from comfy_studio.paths import atomic_output

from .types import JsonObject, StudioApiError, format_comfy_http_error, is_json_dict

_READ_RETRY = Retry(total=1, connect=1, read=1, redirect=0, status=0, other=0)
_CHUNK_SIZE = 256 * 1024


class ComfyHttp:
    """Reuse sockets and bound concurrent requests to each ComfyUI origin."""

    def __init__(self) -> None:
        self._pool = urllib3.PoolManager(num_pools=16, maxsize=8, block=True)

    def close(self) -> None:
        self._pool.clear()

    @contextmanager
    def _response(
        self,
        url: str,
        *,
        method: str,
        headers: Mapping[str, str] | None,
        body: bytes | Iterable[bytes] | None,
        timeout: float,
    ) -> Generator[urllib3.BaseHTTPResponse]:
        response: urllib3.BaseHTTPResponse | None = None
        try:
            response = self._pool.request(
                method,
                url,
                headers=headers,
                body=body,
                preload_content=False,
                redirect=False,
                retries=_READ_RETRY if method in {"GET", "HEAD"} else False,
                timeout=timeout,
                pool_timeout=timeout,
            )
            if not 200 <= response.status < 300:
                detail = response.read(65536).decode("utf-8", errors="replace")
                summary, details = format_comfy_http_error(response.status, detail)
                raise StudioApiError(
                    "COMFYUI_HTTP_ERROR",
                    summary,
                    status=502,
                    details=details,
                    retryable=response.status >= 500,
                )
            yield response
        except HTTPError as exc:
            raise StudioApiError(
                "COMFYUI_UNREACHABLE",
                f"无法连接 ComfyUI 实例: {exc}",
                status=503,
                retryable=True,
            ) from exc
        finally:
            if response is not None:
                response.close()
                response.release_conn()

    def bytes(
        self,
        url: str,
        *,
        method: str = "GET",
        headers: Mapping[str, str] | None = None,
        body: bytes | Iterable[bytes] | None = None,
        timeout: float = 12.0,
    ) -> tuple[bytes, str]:
        with self._response(url, method=method, headers=headers, body=body, timeout=timeout) as response:
            return response.read(), response.headers.get("Content-Type", "application/octet-stream")

    def json(
        self,
        url: str,
        payload: object | None = None,
        *,
        method: str | None = None,
        headers: Mapping[str, str] | None = None,
        raw_body: bytes | Iterable[bytes] | None = None,
        timeout: float = 12.0,
    ) -> JsonObject:
        body = raw_body
        req_headers = dict(headers or {})
        if payload is not None:
            body = json.dumps(payload, ensure_ascii=False).encode()
            req_headers.setdefault("Content-Type", "application/json")
        verb = method or ("POST" if body is not None else "GET")
        raw, _ = self.bytes(url, method=verb, headers=req_headers, body=body, timeout=timeout)
        try:
            decoded: object = json.loads(raw.decode("utf-8"))
        except ValueError as exc:
            raise StudioApiError("COMFYUI_INVALID_JSON", "ComfyUI 返回内容不是有效 JSON。", status=502) from exc
        if not is_json_dict(decoded):
            raise StudioApiError("COMFYUI_INVALID_JSON", "ComfyUI 返回结果不是 JSON 对象。", status=502)
        return decoded

    def download(
        self,
        url: str,
        destination: Path,
        *,
        timeout: float,
        stop_event: threading.Event | None,
    ) -> None:
        if stop_event is not None and stop_event.is_set():
            raise InterruptedError("ComfyUI download cancelled")
        with (
            self._response(url, method="GET", headers=None, body=None, timeout=timeout) as response,
            atomic_output(destination) as stream,
        ):
            for part in response.stream(_CHUNK_SIZE):
                if stop_event is not None and stop_event.is_set():
                    raise InterruptedError("ComfyUI download cancelled")
                _ = stream.write(part)
