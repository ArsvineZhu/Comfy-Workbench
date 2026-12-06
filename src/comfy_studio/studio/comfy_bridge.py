"""ComfyUI HTTP proxy and WebSocket-to-SSE event bridge."""

from __future__ import annotations

import json
import queue
import threading
import time
import urllib.parse
from collections.abc import Callable, Mapping
from concurrent.futures import Future, ThreadPoolExecutor
from datetime import datetime
from functools import partial
from pathlib import Path
from typing import Any, cast
from uuid import uuid4

import websocket

from comfy_studio.db import utc_now_iso

from .comfy_http import ComfyHttp
from .comfy_protocol import decode_preview, extract_image_outputs, multipart_image
from .types import JsonObject, StudioApiError, is_json_dict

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


class ComfyEventBridge:
    """Manages active ComfyUI instance selection, API calls, and WebSocket->SSE relay."""

    def __init__(
        self,
        *,
        http: ComfyHttp,
        instance_provider: Callable[[], list[dict[str, object]]],
        get_saved_url: Callable[[], str | None],
        set_saved_url: Callable[[str | None], None],
        download_output: Callable[[str, JsonObject, threading.Event], str],
        record_run: Callable[[dict[str, Any]], None],
    ) -> None:
        self._http = http
        self._instance_provider = instance_provider
        self._get_saved_url = get_saved_url
        self._set_saved_url = set_saved_url
        self._download_output = download_output
        self._record_run = record_run

        self.client_id = str(uuid4())
        self._lock = threading.RLock()
        self._instance_probe_lock = threading.RLock()
        self._subscribers: set[queue.Queue[str]] = set()
        self._snapshots: dict[tuple[str, str], tuple[float, JsonObject]] = {}
        self._pending_reads: dict[tuple[str, str], Future[JsonObject]] = {}
        self._instances_cache: tuple[float, JsonObject] | None = None
        self._run_interrupts: dict[str, threading.Event] = {}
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

    def try_get_object_info(self, *, allow_probe: bool = False) -> tuple[JsonObject | None, JsonObject]:
        resolved = self.resolve_instances(force=allow_probe)
        active = cast(JsonObject, resolved["active"])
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
        self, url: str, prompt_id: str, prompt_graph: Mapping[str, object], extra_data: JsonObject
    ) -> JsonObject:
        self._ensure_ws_current()
        body: JsonObject = {
            "prompt": prompt_graph,
            "prompt_id": prompt_id,
            "client_id": self.client_id,
            "extra_data": {**extra_data, "preview_method": "latent2rgb"},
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

    def track_run(self, url: str, prompt_id: str, record: dict[str, Any]) -> None:
        interrupted = threading.Event()
        with self._lock:
            self._run_interrupts[prompt_id] = interrupted
        threading.Thread(
            target=self._monitor_run, args=(url, prompt_id, record, interrupted), daemon=True, name="comfy-run-monitor"
        ).start()

    def interrupt(self, url: str, prompt_id: str) -> JsonObject:
        job_id = urllib.parse.quote(prompt_id, safe="")
        result = self._http.json(f"{url}/api/jobs/{job_id}/cancel", {}, method="POST", timeout=8.0)
        if result.get("cancelled"):
            with self._lock:
                interrupted = self._run_interrupts.get(prompt_id)
            if interrupted is not None:
                interrupted.set()
        return result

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

    def _ensure_ws_current(self) -> None:
        with self._lock:
            http_url = str(self._active_meta.get("url") or "")
            has_need = bool(self._subscribers)
            if not http_url or not has_need or self._stop_event.is_set():
                return
            parsed = urllib.parse.urlsplit(http_url)
            ws_scheme = "wss" if parsed.scheme == "https" else "ws"
            target_ws = f"{ws_scheme}://{parsed.netloc}/ws?clientId={urllib.parse.quote(self.client_id)}"
            if self._ws_url == target_ws and self._ws_thread is not None and self._ws_thread.is_alive():
                return
            old_app = self._ws_app
            self._ws_url = target_ws
            self._ws_app = None
            self._ws_thread = threading.Thread(
                target=self._ws_loop, args=(target_ws,), daemon=True, name="comfy-ws-bridge"
            )
            self._ws_thread.start()
        if old_app is not None:
            old_app.close()

    def _ws_loop(self, target_ws: str) -> None:
        while not self._stop_event.is_set():
            with self._lock:
                if self._ws_url != target_ws:
                    return
                if not self._subscribers:
                    self._ws_url = None
                    return

            def on_message(_ws: websocket.WebSocketApp, message: object) -> None:
                self.handle_ws_message(message)

            def on_open(ws: websocket.WebSocketApp) -> None:
                ws.send(json.dumps({"type": "feature_flags", "data": {"supports_preview_metadata": True}}))

            app = websocket.WebSocketApp(target_ws, on_open=on_open, on_message=on_message)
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

    def _monitor_run(self, url: str, prompt_id: str, record: dict[str, Any], interrupted: threading.Event) -> None:
        state = "failed"
        error = ""
        outputs: list[JsonObject] = []
        last_seen = time.monotonic()
        while not self._stop_event.is_set():
            try:
                job = self.job_status(url, prompt_id)
            except StudioApiError:
                if time.monotonic() - last_seen >= 120:
                    error = "与 ComfyUI 的连接中断。无法确认任务状态。"
                    break
            else:
                if job is None:
                    if interrupted.is_set():
                        state = "interrupted"
                        break
                    if time.monotonic() - last_seen >= 20:
                        error = "ComfyUI 的任务队列和历史中已找不到这次生成。"
                        break
                else:
                    last_seen = time.monotonic()
                    status = job.get("status")
                    if status == "completed":
                        expected = extract_image_outputs(job)
                        if expected:
                            with ThreadPoolExecutor(max_workers=min(len(expected), 4)) as downloads:
                                shas = downloads.map(partial(self._archive_output, url), expected)
                                outputs = [
                                    {**output, "localSha256": sha}
                                    for output, sha in zip(expected, shas, strict=True)
                                    if sha is not None
                                ]
                        state = "succeeded" if len(expected) == len(outputs) else "failed"
                        if state == "failed":
                            error = f"ComfyUI 已完成生成。成功回传 {len(outputs)}/{len(expected)} 张图。"
                        break
                    if status == "cancelled":
                        state = "interrupted"
                        break
                    if status == "failed":
                        failure = job.get("execution_error")
                        message = failure.get("exception_message") if is_json_dict(failure) else None
                        error = str(message or "工作流执行出错。")
                        break
            self._stop_event.wait(2.0)

        with self._lock:
            self._run_interrupts.pop(prompt_id, None)
        if self._stop_event.is_set():
            return
        updated_at = utc_now_iso()
        elapsed = datetime.fromisoformat(updated_at) - datetime.fromisoformat(record["createdAt"])
        params = {**record["params"], "durationMs": max(0, round(elapsed.total_seconds() * 1000))}
        if error:
            params["errorMessage"] = error
        self._record_run({**record, "state": state, "updatedAt": updated_at, "outputs": outputs, "params": params})

    def _archive_output(self, url: str, output: JsonObject) -> str | None:
        for attempt in range(3):
            if self._stop_event.is_set():
                break
            try:
                return self._download_output(url, output, self._stop_event)
            except (StudioApiError, OSError, ValueError):
                if attempt < 2:
                    self._stop_event.wait(2.0 * (attempt + 1))
        return None
