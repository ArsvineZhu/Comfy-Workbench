"""In-memory WebSocket bridge between ComfyUI and active Prompt IDE browser tabs."""

from __future__ import annotations

import asyncio
from contextlib import suppress
from dataclasses import dataclass
from uuid import uuid4

from aiohttp import web

from .._types import JsonObject
from .policy import AxPolicyStore


class AxRpcError(Exception):
    def __init__(self, code: str, message: str, status: int = 500, details: JsonObject | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.details: JsonObject | None = details


@dataclass
class BrowserSession:
    session_id: str
    ws: web.WebSocketResponse
    last_state: JsonObject | None = None


class AxBridgeHub:
    def __init__(self, policy: AxPolicyStore) -> None:
        self._policy = policy
        self._sessions: dict[str, BrowserSession] = {}
        self._active_id: str | None = None
        self._pending: dict[str, asyncio.Future[JsonObject]] = {}

    def connected_count(self) -> int:
        return sum(1 for entry in self._sessions.values() if not entry.ws.closed)

    def active_session_id(self) -> str | None:
        if self._active_id and self._active_id in self._sessions and not self._sessions[self._active_id].ws.closed:
            return self._active_id
        return None

    def cached_state(self, session_id: str | None = None) -> JsonObject | None:
        target_id = session_id or self.active_session_id()
        if target_id is None:
            return None
        entry = self._sessions.get(target_id)
        return entry.last_state if entry is not None else None

    def register_session(
        self,
        session_id: str,
        ws: web.WebSocketResponse,
        state: JsonObject | None = None,
    ) -> None:
        self._sessions[session_id] = BrowserSession(session_id=session_id, ws=ws, last_state=state)
        self._active_id = session_id

    def update_state(self, session_id: str, state: JsonObject | None) -> None:
        entry = self._sessions.get(session_id)
        if entry is not None:
            entry.last_state = state
            self._active_id = session_id

    def clear_cached_states(self) -> None:
        for entry in self._sessions.values():
            entry.last_state = None

    def unregister_session(self, session_id: str, ws: web.WebSocketResponse) -> None:
        entry = self._sessions.get(session_id)
        if entry is None or entry.ws is not ws:
            return
        del self._sessions[session_id]
        if self._active_id == session_id:
            remaining = next((sid for sid, item in self._sessions.items() if not item.ws.closed), None)
            self._active_id = remaining
        if not self.connected_count() and self._policy.access_mode == "full-access":
            # Full access never survives closing the last connected browser tab.
            _ = self._policy.set_runtime_mode("restricted")
            self.clear_cached_states()

    def resolve_rpc(self, request_id: str, payload: JsonObject) -> None:
        future = self._pending.pop(request_id, None)
        if future is not None and not future.done():
            future.set_result(payload)

    async def rpc(
        self,
        method: str,
        params: JsonObject,
        *,
        session_id: str | None = None,
        timeout: float = 10.0,
    ) -> JsonObject:
        target_id = session_id or self.active_session_id()
        if target_id is None:
            raise AxRpcError("NO_ACTIVE_SESSION", "当前没有已连接的 Prompt IDE 浏览器会话。", 503)
        entry = self._sessions.get(target_id)
        if entry is None or entry.ws.closed:
            raise AxRpcError("NO_ACTIVE_SESSION", "当前 Prompt IDE 浏览器会话已断开。", 503)

        loop = asyncio.get_running_loop()
        request_id = str(uuid4())
        future: asyncio.Future[JsonObject] = loop.create_future()
        self._pending[request_id] = future
        try:
            await entry.ws.send_json({
                "type": "rpc",
                "requestId": request_id,
                "method": method,
                "params": params,
            })
            return await asyncio.wait_for(future, timeout=timeout)
        except TimeoutError as error:
            raise AxRpcError("RPC_TIMEOUT", "等待 Prompt IDE 浏览器响应超时。", 504) from error
        except ConnectionError as error:
            raise AxRpcError("NO_ACTIVE_SESSION", "与 Prompt IDE 浏览器的连接已断开。", 503) from error
        finally:
            _ = self._pending.pop(request_id, None)

    async def close(self, _app: object = None) -> None:
        for request_id, future in list(self._pending.items()):
            _ = self._pending.pop(request_id, None)
            if not future.done():
                future.cancel()
        for entry in list(self._sessions.values()):
            if not entry.ws.closed:
                with suppress(Exception):
                    await entry.ws.close()
        self._sessions.clear()
        self._active_id = None
