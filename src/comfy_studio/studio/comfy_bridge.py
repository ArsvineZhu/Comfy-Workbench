"""ComfyUI HTTP proxy and WebSocket-to-SSE event bridge."""

from __future__ import annotations

import base64
import contextlib
import json
import queue
import struct
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping
from datetime import datetime
from typing import Any, cast
from uuid import uuid4

import websocket

from comfy_studio.db import utc_now_iso
from comfy_studio.paths import resolve_local_comfy_root

from .types import JsonObject, StudioApiError, format_comfy_http_error, is_json_dict, is_object_list

__all__ = [
    "ComfyEventBridge",
    "encode_multipart_image",
    "extract_history_outputs",
    "resolve_local_comfy_root",
    "validate_instance_url",
]

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_INSTANCES_TTL_S = 15.0


def validate_instance_url(raw_url: str) -> str:
    cleaned = raw_url.strip().rstrip("/")
    parsed = urllib.parse.urlsplit(cleaned)
    host = (parsed.hostname or "").lower()
    if parsed.scheme.lower() not in {"http", "https"} or host not in _LOOPBACK_HOSTS or parsed.port is None:
        raise StudioApiError("INVALID_INSTANCE", "仅支持本机回环或 SSH 隧道转发的 ComfyUI 地址。")
    return cleaned


def _http_bytes(
    url: str,
    payload: object | None = None,
    *,
    method: str | None = None,
    headers: Mapping[str, str] | None = None,
    raw_body: bytes | None = None,
    timeout: float = 12.0,
) -> tuple[bytes, str]:
    body: bytes | None = raw_body
    req_headers: dict[str, str] = dict(headers or {})
    if payload is not None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req_headers.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=body, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            ctype = str(resp.headers.get("Content-Type") or "application/octet-stream")
            return resp.read(), ctype
    except urllib.error.HTTPError as exc:
        with exc:
            detail = exc.read().decode("utf-8", errors="replace")
        summary, details = format_comfy_http_error(exc.code, detail)
        raise StudioApiError(
            "COMFYUI_HTTP_ERROR",
            summary,
            status=502,
            details=details,
            retryable=exc.code >= 500,
        ) from exc
    except (OSError, ValueError, urllib.error.URLError) as exc:
        raise StudioApiError(
            "COMFYUI_UNREACHABLE",
            f"无法连接 ComfyUI 实例: {exc}",
            status=503,
            retryable=True,
        ) from exc


def _http_json(
    url: str,
    payload: object | None = None,
    *,
    method: str | None = None,
    timeout: float = 12.0,
) -> JsonObject:
    raw, _ = _http_bytes(url, payload, method=method, timeout=timeout)
    try:
        decoded: object = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as exc:
        raise StudioApiError("COMFYUI_INVALID_JSON", "ComfyUI 返回内容不是有效 JSON。", status=502) from exc
    if not is_json_dict(decoded):
        raise StudioApiError("COMFYUI_INVALID_JSON", "ComfyUI 返回结果不是 JSON 对象。", status=502)
    return decoded


def encode_multipart_image(
    field_name: str,
    filename: str,
    data: bytes,
    mime: str,
    fields: Mapping[str, str],
) -> tuple[bytes, str]:
    boundary = f"----ComfyWorkbenchBoundary{uuid4().hex}"
    chunks: list[bytes] = []
    for key, val in fields.items():
        if not val:
            continue
        chunks.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{val}\r\n'.encode())
    safe_name = filename.replace('"', "_")
    chunks.append(
        (
            f'--{boundary}\r\nContent-Disposition: form-data; name="{field_name}"; filename="{safe_name}"\r\n'
            f"Content-Type: {mime}\r\n\r\n"
        ).encode()
    )
    chunks.append(data)
    chunks.append(f"\r\n--{boundary}--\r\n".encode())
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def extract_history_outputs(history_entry: Mapping[str, object]) -> list[JsonObject]:
    raw_outputs = history_entry.get("outputs")
    if not is_json_dict(raw_outputs):
        return []
    found: list[JsonObject] = []
    for node_id, node_out in raw_outputs.items():
        if not is_json_dict(node_out):
            continue
        images = node_out.get("images")
        if not is_object_list(images):
            continue
        for img in images:
            if not is_json_dict(img):
                continue
            fname = img.get("filename")
            if not isinstance(fname, str) or not fname:
                continue
            sub = img.get("subfolder")
            ftype = img.get("type")
            found.append(
                {
                    "filename": fname,
                    "subfolder": str(sub) if isinstance(sub, str) else "",
                    "type": str(ftype) if isinstance(ftype, str) else "output",
                    "nodeExecutionId": node_id,
                    "cached": False,
                }
            )
    return found


class ComfyEventBridge:
    """Manages active ComfyUI instance selection, API calls, and WebSocket->SSE relay."""

    def __init__(
        self,
        *,
        instance_provider: Callable[[], list[dict[str, object]]],
        get_saved_url: Callable[[], str | None],
        set_saved_url: Callable[[str | None], None],
        import_bytes: Callable[[bytes], dict[str, Any]],
        record_run: Callable[[dict[str, Any]], None],
    ) -> None:
        self._instance_provider = instance_provider
        self._get_saved_url = get_saved_url
        self._set_saved_url = set_saved_url
        self._import_bytes = import_bytes
        self._record_run = record_run

        self.client_id = str(uuid4())
        self._lock = threading.RLock()
        self._subscribers: set[queue.Queue[str]] = set()
        self._object_info_cache: dict[str, tuple[float, JsonObject]] = {}
        self._instances_cache: tuple[float, JsonObject] | None = None
        self._pending_runs: dict[str, JsonObject] = {}
        self._ws_url: str | None = None
        self._active_meta: JsonObject = {"url": "", "kind": "local", "name": "", "online": False}
        self._offline_miss_streak = 0
        self._ws_app: websocket.WebSocketApp | None = None
        self._ws_thread: threading.Thread | None = None
        self._stop_event = threading.Event()

    def close(self) -> None:
        self._stop_event.set()
        with self._lock:
            app = self._ws_app
            self._ws_app = None
            thread = self._ws_thread
            self._ws_thread = None
        if app is not None:
            app.close()
        if thread is not None and thread.is_alive():
            thread.join(timeout=1.5)

    def subscribe(self) -> queue.Queue[str]:
        q: queue.Queue[str] = queue.Queue(maxsize=256)
        with self._lock:
            self._subscribers.add(q)
        self._ensure_ws_current()
        return q

    def unsubscribe(self, q: queue.Queue[str]) -> None:
        with self._lock:
            self._subscribers.discard(q)

    def _broadcast(self, event_payload: Mapping[str, object]) -> None:
        encoded = json.dumps(event_payload, ensure_ascii=False)
        with self._lock:
            subs = list(self._subscribers)
        for q in subs:
            try:
                q.put_nowait(encoded)
            except queue.Full:
                try:
                    _ = q.get_nowait()
                    q.put_nowait(encoded)
                except (queue.Empty, queue.Full):
                    pass

    def publish_event(self, event: str, data: Mapping[str, object]) -> None:
        """Broadcast a named Studio SSE event to all active subscribers."""
        self._broadcast({"type": event, "event": event, "data": dict(data)})

    def seed_instances(self, all_instances: list[dict[str, object]], *, force: bool = False) -> JsonObject:
        instances_copy: list[dict[str, object]] = [dict(item) for item in all_instances]
        online = [item for item in instances_copy if bool(item.get("online")) and str(item.get("url") or "").strip()]
        saved = self._get_saved_url()
        chosen: dict[str, object] | None = None
        if saved:
            chosen = next((item for item in online if str(item.get("url", "")).rstrip("/") == saved), None)
        if chosen is None:
            chosen = next((item for item in online if item.get("kind") == "colab"), None) or (
                online[0] if online else None
            )
        with self._lock:
            prev = self._active_meta
            if chosen is not None:
                self._offline_miss_streak = 0
                active: JsonObject = {
                    "url": str(chosen["url"]).rstrip("/"),
                    "kind": str(chosen.get("kind") or "local"),
                    "name": str(chosen.get("name") or chosen["url"]),
                    "online": True,
                    "hardware": chosen.get("hardware", []),
                }
            else:
                prev_url = str(prev.get("url") or "").rstrip("/")
                same_origin = (
                    next(
                        (
                            item
                            for item in instances_copy
                            if str(item.get("url") or "").rstrip("/") == prev_url
                            and item.get("kind") == prev.get("kind")
                            and item.get("name") == prev.get("name")
                        ),
                        None,
                    )
                    if (not force and bool(prev.get("online")) and prev_url)
                    else None
                )
                if same_origin is not None and self._offline_miss_streak + 1 < 2:
                    self._offline_miss_streak += 1
                    same_origin["online"] = True
                    active = dict(prev)
                else:
                    self._offline_miss_streak = 0
                    active = {
                        "url": saved or "",
                        "kind": "local",
                        "name": saved or "离线",
                        "online": False,
                        "hardware": [],
                    }
            payload: JsonObject = {"active": active, "instances": instances_copy}
            changed = (
                bool(prev.get("online")) != bool(active.get("online"))
                or str(prev.get("url") or "") != str(active.get("url") or "")
                or str(prev.get("name") or "") != str(active.get("name") or "")
            )
            self._active_meta = dict(active)
            self._instances_cache = (time.monotonic(), dict(payload))
        self._ensure_ws_current()
        if changed:
            self.publish_event("instance_status", payload)
        return payload

    def resolve_instances(self, *, force: bool = False) -> JsonObject:
        now_t = time.monotonic()
        with self._lock:
            cached = self._instances_cache
            if not force and cached is not None and (now_t - cached[0]) < _INSTANCES_TTL_S:
                return dict(cached[1])
        all_instances = self._instance_provider()
        return self.seed_instances(all_instances, force=force)

    def try_get_object_info(self, *, allow_probe: bool = False) -> tuple[JsonObject | None, JsonObject]:
        resolved = self.resolve_instances(force=allow_probe)
        active = cast(JsonObject, resolved["active"])
        url = str(active.get("url") or "").strip().rstrip("/")
        if not url or not bool(active.get("online")):
            return None, active
        try:
            return self.get_object_info(base_url=url), active
        except StudioApiError:
            return None, active

    def select_instance(self, raw_url: str | None) -> JsonObject:
        if raw_url is None or not raw_url.strip():
            self._set_saved_url(None)
        else:
            self._set_saved_url(validate_instance_url(raw_url))
        self.invalidate_cache()
        return self.resolve_instances(force=True)

    def active_url(self) -> str:
        resolved = self.resolve_instances()
        active = cast(JsonObject, resolved["active"])
        url = str(active.get("url") or "").strip().rstrip("/")
        if not url or not bool(active.get("online")):
            raise StudioApiError(
                "COMFYUI_OFFLINE",
                "当前没有在线的 ComfyUI 实例, 请先在 Hub 计算页启动本机或 Colab。",
                status=503,
            )
        return url

    def invalidate_cache(self, url: str | None = None, *, clear_debounce: bool = False) -> None:
        with self._lock:
            self._instances_cache = None
            if url is None:
                self._object_info_cache.clear()
                self._offline_miss_streak = 0
            else:
                self._object_info_cache.pop(url, None)
            if clear_debounce:
                self._offline_miss_streak = 0
                self._active_meta = {**self._active_meta, "online": False}

    def get_object_info(self, *, base_url: str | None = None, refresh: bool = False) -> JsonObject:
        url = validate_instance_url(base_url) if base_url else self.active_url()
        now_t = time.monotonic()
        with self._lock:
            cached = self._object_info_cache.get(url)
            if not refresh and cached is not None and (now_t - cached[0]) < 15.0:
                return cached[1]
        info = _http_json(f"{url}/object_info", timeout=15.0)
        with self._lock:
            self._object_info_cache[url] = (time.monotonic(), info)
        return info

    def submit_prompt(self, prompt_graph: Mapping[str, object], extra_data: JsonObject | None = None) -> JsonObject:
        url = self.active_url()
        self._ensure_ws_current()
        body: dict[str, object] = {"prompt": prompt_graph, "client_id": self.client_id}
        if extra_data:
            body["extra_data"] = extra_data
        return _http_json(f"{url}/prompt", body, method="POST", timeout=15.0)

    def register_run(self, prompt_id: str, meta: JsonObject) -> None:
        url = str(self._active_meta.get("url") or "")
        record: JsonObject = {
            **meta,
            "promptId": prompt_id,
            "instanceUrl": url,
            "instanceKind": str(self._active_meta.get("kind") or "local"),
            "instanceName": str(self._active_meta.get("name") or url),
        }
        with self._lock:
            self._pending_runs[prompt_id] = record

    def interrupt(self) -> JsonObject:
        url = self.active_url()
        return _http_json(f"{url}/interrupt", {}, method="POST", timeout=8.0)

    def fetch_view(
        self,
        filename: str,
        subfolder: str = "",
        image_type: str = "output",
        *,
        timeout: float = 20.0,
    ) -> tuple[bytes, str]:
        url = self.active_url()
        qs = urllib.parse.urlencode({"filename": filename, "subfolder": subfolder, "type": image_type})
        return _http_bytes(f"{url}/view?{qs}", timeout=timeout)

    def fetch_history(self, max_items: int = 60) -> JsonObject:
        url = self.active_url()
        return _http_json(f"{url}/history?max_items={max(1, min(200, max_items))}", timeout=10.0)

    def upload_image(
        self,
        filename: str,
        data: bytes,
        mime: str,
        *,
        subfolder: str = "studio",
        image_type: str = "input",
        overwrite: bool = False,
    ) -> JsonObject:
        url = self.active_url()
        body, content_type = encode_multipart_image(
            "image",
            filename,
            data,
            mime,
            {"subfolder": subfolder, "type": image_type, "overwrite": "true" if overwrite else "false"},
        )
        raw, _ = _http_bytes(
            f"{url}/upload/image",
            method="POST",
            raw_body=body,
            headers={"Content-Type": content_type},
            timeout=20.0,
        )
        decoded: object = json.loads(raw.decode("utf-8"))
        if not is_json_dict(decoded):
            raise StudioApiError("COMFYUI_INVALID_JSON", "ComfyUI /upload/image 返回无效响应。", status=502)
        return decoded

    def _ensure_ws_current(self) -> None:
        with self._lock:
            online = bool(self._active_meta.get("online"))
            http_url = str(self._active_meta.get("url") or "")
            has_need = bool(self._subscribers or self._pending_runs)
            if not online or not http_url or not has_need or self._stop_event.is_set():
                return
            parsed = urllib.parse.urlsplit(http_url)
            ws_scheme = "wss" if parsed.scheme == "https" else "ws"
            target_ws = f"{ws_scheme}://{parsed.netloc}/ws?clientId={urllib.parse.quote(self.client_id)}"
            if self._ws_url == target_ws and self._ws_thread is not None and self._ws_thread.is_alive():
                return
            old_app = self._ws_app
            self._ws_url = target_ws
            self._ws_app = None
        if old_app is not None:
            old_app.close()
        thread = threading.Thread(target=self._ws_loop, args=(target_ws,), daemon=True, name="comfy-ws-bridge")
        with self._lock:
            self._ws_thread = thread
        thread.start()

    def _ws_loop(self, target_ws: str) -> None:
        while not self._stop_event.is_set():
            with self._lock:
                if self._ws_url != target_ws:
                    return
                if not self._subscribers and not self._pending_runs:
                    self._ws_url = None
                    return

            def on_message(_ws: websocket.WebSocketApp, message: object) -> None:
                self.handle_ws_message(message)

            app = websocket.WebSocketApp(target_ws, on_message=on_message)
            with self._lock:
                if self._ws_url != target_ws or self._stop_event.is_set():
                    return
                self._ws_app = app
            run_forever = cast(Callable[..., bool], app.run_forever)
            run_forever(ping_interval=20, ping_timeout=10)
            if self._stop_event.wait(1.5):
                return

    def handle_ws_message(self, message: object) -> None:
        if isinstance(message, bytes):
            if len(message) <= 8:
                return
            event_type, image_type = struct.unpack(">II", message[:8])
            if event_type == 1:
                mime = "image/png" if image_type == 2 else "image/jpeg"
                b64 = base64.b64encode(message[8:]).decode("ascii")
                self._broadcast({"type": "preview", "dataUrl": f"data:{mime};base64,{b64}"})
            return
        if not isinstance(message, str):
            return
        try:
            parsed: object = json.loads(message)
        except ValueError:
            return
        if not is_json_dict(parsed):
            return
        msg_type = parsed.get("type")
        data = parsed.get("data")
        if not isinstance(msg_type, str) or not is_json_dict(data):
            return
        self._broadcast({"type": msg_type, "data": data})
        prompt_id = data.get("prompt_id")
        if not isinstance(prompt_id, str):
            return
        if msg_type == "executing" and data.get("node") is None:
            self._spawn_finalize(prompt_id, "succeeded")
        elif msg_type in {"execution_error", "execution_interrupted"}:
            state = "interrupted" if msg_type == "execution_interrupted" else "failed"
            err_msg = str(data.get("exception_message") or "") if msg_type == "execution_error" else ""
            self._spawn_finalize(prompt_id, state, error_message=err_msg)

    def _spawn_finalize(self, prompt_id: str, state: str, *, error_message: str = "") -> None:
        with self._lock:
            meta = self._pending_runs.pop(prompt_id, None)
        if meta is None:
            return
        threading.Thread(
            target=self._finalize_run,
            args=(prompt_id, state, meta, error_message),
            daemon=True,
            name="comfy-run-finalize",
        ).start()

    def _finalize_run(self, prompt_id: str, state: str, meta: JsonObject, error_message: str = "") -> None:
        base_url = str(meta.get("instanceUrl") or "")
        saved_outputs: list[JsonObject] = []
        if base_url and state == "succeeded":
            try:
                hist = _http_json(f"{base_url}/history/{urllib.parse.quote(prompt_id, safe='')}", timeout=10.0)
                entry = hist.get(prompt_id)
                if is_json_dict(entry):
                    for out in extract_history_outputs(entry):
                        fname = str(out["filename"])
                        sub = str(out["subfolder"])
                        ftype = str(out["type"])
                        local_sha: str | None = None
                        try:
                            qs = urllib.parse.urlencode({"filename": fname, "subfolder": sub, "type": ftype})
                            img_bytes, _ = _http_bytes(f"{base_url}/view?{qs}", timeout=20.0)
                            imported = self._import_bytes(img_bytes)
                            local_sha = str(imported["sha256"])
                        except (StudioApiError, KeyError, ValueError):
                            local_sha = None
                        saved_outputs.append({**out, "localSha256": local_sha})
            except StudioApiError:
                pass

        created_at = str(meta.get("createdAt") or utc_now_iso())
        updated_at = utc_now_iso()
        duration_ms: int | None = None
        try:
            delta_s = (datetime.fromisoformat(updated_at) - datetime.fromisoformat(created_at)).total_seconds()
            duration_ms = max(0, round(delta_s * 1000))
        except ValueError:
            duration_ms = None

        raw_params = meta.get("params")
        params: JsonObject = dict(raw_params) if is_json_dict(raw_params) else {}
        if params:
            params["durationMs"] = duration_ms
            if error_message:
                params["errorMessage"] = error_message

        record: dict[str, Any] = {
            "submissionId": str(meta.get("submissionId") or prompt_id),
            "instanceKind": str(meta.get("instanceKind") or "local"),
            "instanceName": str(meta.get("instanceName") or base_url),
            "workflowId": str(meta.get("workflowId") or ""),
            "state": state,
            "createdAt": created_at,
            "updatedAt": updated_at,
            "title": str(meta.get("title") or meta.get("workflowId") or "Studio Run"),
            "positive": str(meta.get("positive") or ""),
            "negative": str(meta.get("negative") or ""),
            "outputs": saved_outputs,
            "params": params,
            "raw": {"promptId": prompt_id, "actualPrompt": meta.get("actualPrompt", {})},
        }
        with contextlib.suppress(OSError, RuntimeError):
            self._record_run(record)
        event_data: JsonObject = {
            "promptId": prompt_id,
            "submissionId": record["submissionId"],
            "state": state,
            "outputs": saved_outputs,
            "createdAt": created_at,
            "updatedAt": updated_at,
        }
        if params:
            event_data["params"] = params
        self._broadcast({"type": "run_finished", "data": event_data})
