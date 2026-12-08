"""ComfyUI HTTP proxy and WebSocket-to-SSE event bridge."""

from __future__ import annotations

import json
import queue
import threading
import time
import urllib.parse
from collections.abc import Callable, Mapping
from concurrent.futures import Future
from dataclasses import dataclass
from pathlib import Path
from typing import cast

import websocket

from .comfy_http import ComfyHttp
from .comfy_protocol import decode_preview, multipart_image
from .types import JsonObject, StudioApiError, is_json_dict, is_object_list

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_INSTANCES_TTL_S = 15.0
_HISTORY_TTL_S = 5.0


def validate_instance_url(raw_url: str) -> str:
    cleaned = raw_url.strip().rstrip("/")
    parsed = urllib.parse.urlsplit(cleaned)
    host = (parsed.hostname or "").lower()
    if parsed.scheme.lower() not in {"http", "https"} or host not in _LOOPBACK_HOSTS or parsed.port is None:
        raise StudioApiError("INVALID_INSTANCE", "仅支持本机回环或 SSH 隧道转发的 ComfyUI 地址。")
    return cleaned


@dataclass(slots=True)
class _PreviewConnection:
    app: websocket.WebSocketApp | None = None
    thread: threading.Thread | None = None


class ComfyEventBridge:
    """Manages active ComfyUI instance selection, API calls, and WebSocket->SSE relay."""

    def __init__(
        self,
        *,
        http: ComfyHttp,
        instance_provider: Callable[[], list[dict[str, object]]],
        get_saved_url: Callable[[], str | None],
        set_saved_url: Callable[[str | None], None],
        client_id: str,
    ) -> None:
        self._http = http
        self._instance_provider = instance_provider
        self._get_saved_url = get_saved_url
        self._set_saved_url = set_saved_url

        self.client_id = client_id
        self._lock = threading.RLock()
        self._instance_probe_lock = threading.RLock()
        self._subscribers: set[queue.Queue[str]] = set()
        self._snapshots: dict[tuple[str, str], tuple[float, JsonObject]] = {}
        self._pending_reads: dict[tuple[str, str], Future[JsonObject]] = {}
        self._instances_cache: tuple[float, JsonObject] | None = None
        self._active_meta: JsonObject = {"url": "", "kind": "local", "name": "", "online": False}
        self._offline_miss_streak = 0
        self._preview_connections: dict[str, _PreviewConnection] = {}
        self._run_urls: dict[str, str] = {}
        self._stop_event = threading.Event()

    def close(self) -> None:
        self._stop_event.set()
        with self._lock:
            connections = list(self._preview_connections.values())
            self._preview_connections.clear()
        for connection in connections:
            if connection.app is not None:
                connection.app.close()
        for connection in connections:
            if connection.thread is not None:
                connection.thread.join(timeout=1.5)

    def subscribe(self) -> queue.Queue[str]:
        q: queue.Queue[str] = queue.Queue(maxsize=256)
        with self._lock:
            self._subscribers.add(q)
        self._ensure_ws_current()
        return q

    def unsubscribe(self, q: queue.Queue[str]) -> None:
        with self._lock:
            self._subscribers.discard(q)
        self._ensure_ws_current()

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
        with self._lock:
            prev = self._active_meta
            same_origin = next(
                (
                    item
                    for item in instances_copy
                    if all(item.get(key) == prev.get(key) for key in ("url", "kind", "name"))
                ),
                None,
            )
            if (
                not force
                and prev.get("online")
                and same_origin is not None
                and not same_origin.get("online")
                and self._offline_miss_streak == 0
                and (not saved or saved == prev.get("url"))
            ):
                self._offline_miss_streak = 1
                same_origin["online"] = True
                active = dict(prev)
            else:
                self._offline_miss_streak = 0
                if saved:
                    chosen = next((item for item in instances_copy if item.get("url") == saved), None)
                    if chosen is None:
                        chosen = {**(prev if prev.get("url") == saved else {}), "url": saved, "online": False}
                else:
                    chosen = next((item for item in online if item.get("kind") == "colab"), None)
                    chosen = chosen or (online[0] if online else {**prev, "online": False})
                url = str(chosen.get("url") or "").rstrip("/")
                active = {
                    "url": url,
                    "kind": str(chosen.get("kind") or "local"),
                    "name": str(chosen.get("name") or url or "离线"),
                    "online": bool(chosen.get("online")),
                    "hardware": chosen.get("hardware", []),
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
        with self._instance_probe_lock:
            with self._lock:
                cached = self._instances_cache
                if not force and cached is not None and (time.monotonic() - cached[0]) < _INSTANCES_TTL_S:
                    return dict(cached[1])
            all_instances = self._instance_provider()
            return self.seed_instances(all_instances, force=force)

    def instance(self, url: str = "", *, refresh: bool = False) -> JsonObject:
        resolved = self.resolve_instances(force=refresh)
        active = cast(JsonObject, resolved["active"])
        if not url or active.get("url") == url:
            return active
        addr = validate_instance_url(url)
        known = cast(list[JsonObject], resolved["instances"])
        for item in known:
            if item.get("url") == addr:
                return item
        raise StudioApiError("INSTANCE_CHANGED", "找不到请求的推理实例。", status=409)

    def try_get_object_info(
        self, *, allow_probe: bool = False, instance_url: str = ""
    ) -> tuple[JsonObject | None, JsonObject]:
        active = self.instance(instance_url, refresh=allow_probe)
        url = str(active.get("url") or "").strip().rstrip("/")
        if not url or not bool(active.get("online")):
            return None, active
        try:
            return self.get_object_info(base_url=url, refresh=allow_probe), active
        except StudioApiError:
            return None, active

    def select_instance(self, raw_url: str | None) -> JsonObject:
        url = validate_instance_url(raw_url) if raw_url and raw_url.strip() else None
        with self._instance_probe_lock:
            self._set_saved_url(url)
            self.invalidate_cache()
            return self.resolve_instances(force=True)

    def active_instance(self) -> JsonObject:
        active = cast(JsonObject, self.resolve_instances()["active"])
        if not active.get("url"):
            raise StudioApiError(
                "COMFYUI_OFFLINE",
                "当前没有在线的 ComfyUI 实例, 请先在 Hub 计算页启动本机或 Colab。",
                status=503,
            )
        return active

    def active_url(self) -> str:
        return str(self.active_instance()["url"])

    def invalidate_cache(self, url: str | None = None, *, clear_debounce: bool = False) -> None:
        with self._lock:
            self._instances_cache = None
            if url is None:
                self._snapshots.clear()
                self._pending_reads.clear()
                self._offline_miss_streak = 0
            else:
                for entries in (self._snapshots, self._pending_reads):
                    for key in tuple(entries):
                        if key[0] == url:
                            del entries[key]
            if clear_debounce:
                self._offline_miss_streak = 0
                self._active_meta = {**self._active_meta, "online": False}

    def _read_snapshot(self, url: str, path: str, *, ttl: float, timeout: float, refresh: bool) -> JsonObject:
        key = (url, path)
        with self._lock:
            cached = self._snapshots.get(key)
            if not refresh and cached is not None and time.monotonic() - cached[0] < ttl:
                return cached[1]
            pending = self._pending_reads.get(key)
            future = pending if pending is not None else Future[JsonObject]()
            if pending is None:
                self._pending_reads[key] = future
        if pending is not None:
            try:
                return pending.result(timeout=timeout)
            except TimeoutError as exc:
                raise StudioApiError(
                    "COMFYUI_UNREACHABLE", "等待 ComfyUI 响应超时。", status=503, retryable=True
                ) from exc
        try:
            info = self._http.json(f"{url}{path}", timeout=timeout)
        except Exception as exc:
            with self._lock:
                if self._pending_reads.get(key) is future:
                    del self._pending_reads[key]
            future.set_exception(exc)
            raise
        with self._lock:
            if self._pending_reads.get(key) is future:
                del self._pending_reads[key]
                self._snapshots.pop(key, None)
                self._snapshots[key] = (time.monotonic(), info)
                if len(self._snapshots) > 32:
                    del self._snapshots[next(iter(self._snapshots))]
        future.set_result(info)
        return info

    def get_object_info(self, *, base_url: str | None = None, refresh: bool = False) -> JsonObject:
        url = validate_instance_url(base_url) if base_url else self.active_url()
        return self._read_snapshot(url, "/object_info", ttl=15.0, timeout=15.0, refresh=refresh)

    def submit_prompt(
        self, instance: JsonObject, prompt_id: str, prompt_graph: Mapping[str, object], extra_data: JsonObject
    ) -> JsonObject:
        url = str(instance["url"])
        devices = instance.get("hardware")
        primary = devices[0] if is_object_list(devices) and devices else None
        preview_method = "latent2rgb" if is_json_dict(primary) and primary.get("type") == "cpu" else "taesd"
        self.watch_run(prompt_id, url)
        body: JsonObject = {
            "prompt": prompt_graph,
            "prompt_id": prompt_id,
            "client_id": self.client_id,
            "extra_data": {**extra_data, "preview_method": preview_method},
        }
        try:
            response = self._http.json(f"{url}/prompt", body, method="POST", timeout=30.0)
            if response.get("prompt_id") == prompt_id:
                return response
        except StudioApiError as exc:
            if not exc.retryable and exc.code != "COMFYUI_INVALID_JSON":
                raise

        # The monitor can find an accepted job after the response or the tunnel was lost.
        return {"prompt_id": prompt_id, "acknowledged": False}

    def job_status(self, url: str, prompt_id: str) -> JsonObject | None:
        try:
            return self._http.json(f"{url}/api/jobs/{urllib.parse.quote(prompt_id, safe='')}", timeout=8.0)
        except StudioApiError as exc:
            if exc.details.get("httpStatus") == 404:
                return None
            raise

    def interrupt(self, url: str, prompt_id: str) -> JsonObject:
        job_id = urllib.parse.quote(prompt_id, safe="")
        return self._http.json(f"{url}/api/jobs/{job_id}/cancel", {}, method="POST", timeout=8.0)

    def fetch_view(
        self,
        filename: str,
        subfolder: str = "",
        image_type: str = "output",
        *,
        base_url: str | None = None,
        preview: bool = False,
        timeout: float = 20.0,
    ) -> tuple[bytes, str]:
        url = self._view_url(filename, subfolder, image_type, base_url=base_url, preview=preview)
        return self._http.bytes(url, timeout=timeout)

    def download_view(
        self,
        filename: str,
        subfolder: str,
        image_type: str,
        destination: Path,
        *,
        base_url: str | None = None,
        timeout: float = 20.0,
        stop_event: threading.Event | None = None,
    ) -> None:
        url = self._view_url(filename, subfolder, image_type, base_url=base_url, preview=False)
        self._http.download(url, destination, timeout=timeout, stop_event=stop_event or self._stop_event)

    def _view_url(self, filename: str, subfolder: str, image_type: str, *, base_url: str | None, preview: bool) -> str:
        url = base_url or self.active_url()
        params = {"filename": filename, "subfolder": subfolder, "type": image_type}
        if preview:
            params["preview"] = "webp;70"
        qs = urllib.parse.urlencode(params)
        return f"{url}/view?{qs}"

    def has_input(self, base_url: str, relative_path: str) -> bool:
        subfolder, _, filename = relative_path.rpartition("/")
        qs = urllib.parse.urlencode({"filename": filename, "subfolder": subfolder, "type": "input"})
        try:
            self._http.bytes(f"{base_url}/view?{qs}", method="HEAD", timeout=8.0)
        except StudioApiError as exc:
            if exc.retryable or exc.details.get("httpStatus") == 404:
                return False
            raise
        return True

    def fetch_history(
        self,
        max_items: int = 60,
        *,
        timeout: float = 10.0,
        base_url: str | None = None,
        refresh: bool = True,
    ) -> JsonObject:
        url = validate_instance_url(base_url) if base_url else self.active_url()
        path = f"/history?max_items={max(1, min(200, max_items))}"
        return self._read_snapshot(url, path, ttl=_HISTORY_TTL_S, timeout=timeout, refresh=refresh)

    def upload_image(
        self,
        filename: str,
        data: bytes | Path,
        mime: str,
        *,
        base_url: str | None = None,
        subfolder: str = "studio",
        image_type: str = "input",
        overwrite: bool = False,
    ) -> JsonObject:
        url = base_url or self.active_url()
        fields = {"subfolder": subfolder, "type": image_type, "overwrite": "true" if overwrite else "false"}
        retries = 2 if overwrite else 0
        while True:
            try:
                with multipart_image("image", filename, data, mime, fields) as (body, headers):
                    return self._http.json(
                        f"{url}/upload/image", method="POST", raw_body=body, headers=headers, timeout=45.0
                    )
            except StudioApiError as exc:
                if not (exc.retryable or exc.code == "COMFYUI_INVALID_JSON") or not retries:
                    raise
                if self._stop_event.wait(1.0 if retries == 2 else 4.0):
                    raise
                retries -= 1

    def watch_run(self, prompt_id: str, url: str) -> None:
        with self._lock:
            if self._run_urls.get(prompt_id) == url:
                return
            self._run_urls[prompt_id] = url
        self._ensure_ws_current()

    def unwatch_run(self, prompt_id: str) -> None:
        with self._lock:
            changed = self._run_urls.pop(prompt_id, None) is not None
        if changed:
            self._ensure_ws_current()

    def _ensure_ws_current(self) -> None:
        if self._stop_event.is_set():
            return
        with self._lock:
            urls = set(self._run_urls.values())
            if active := self._active_meta.get("url"):
                urls.add(str(active))
            if not self._subscribers:
                urls.clear()
            stale = [self._preview_connections.pop(url) for url in self._preview_connections.keys() - urls]
            for url in urls - self._preview_connections.keys():
                connection = _PreviewConnection()
                self._preview_connections[url] = connection
                connection.thread = threading.Thread(
                    target=self._ws_loop, args=(url, connection), daemon=True, name="comfy-ws-bridge"
                )
                connection.thread.start()
        for connection in stale:
            if connection.app is not None:
                connection.app.close()

    def _ws_loop(self, url: str, connection: _PreviewConnection) -> None:
        parsed = urllib.parse.urlsplit(url)
        scheme = "wss" if parsed.scheme == "https" else "ws"
        address = f"{scheme}://{parsed.netloc}/ws?clientId={urllib.parse.quote(self.client_id)}"

        def on_message(_ws: websocket.WebSocketApp, message: object) -> None:
            self.handle_ws_message(message)

        def on_open(ws: websocket.WebSocketApp) -> None:
            with self._lock:
                current = self._preview_connections.get(url) is connection
            if not current:
                ws.close()
                return
            ws.send(json.dumps({"type": "feature_flags", "data": {"supports_preview_metadata": True}}))

        while not self._stop_event.is_set():
            app = websocket.WebSocketApp(address, on_open=on_open, on_message=on_message)
            with self._lock:
                if self._preview_connections.get(url) is not connection:
                    return
                connection.app = app
            run_forever = cast(Callable[..., bool], app.run_forever)
            run_forever(ping_interval=20, ping_timeout=10)
            if self._stop_event.wait(1.5):
                return

    def handle_ws_message(self, message: object) -> None:
        if isinstance(message, bytes):
            preview = decode_preview(message)
            if preview is not None:
                self._broadcast(preview)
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
        if msg_type in ("progress", "executing") and is_json_dict(data):
            self._broadcast({"type": msg_type, "data": data})
