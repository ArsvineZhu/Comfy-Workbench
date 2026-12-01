"""WebSocket session endpoint for the AX browser relay."""

from __future__ import annotations

import json
import logging
from collections.abc import Awaitable, Callable
from uuid import uuid4

from aiohttp import WSMsgType, web

from .._types import is_json_dict, is_object_list
from .hub import AxBridgeHub
from .policy import AxPolicyStore, parse_access_mode

LOGGER = logging.getLogger(__name__)


def make_ax_ws_handler(
    hub: AxBridgeHub,
    policy: AxPolicyStore,
) -> Callable[[web.Request], Awaitable[web.WebSocketResponse]]:
    async def ax_ws(request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(heartbeat=30.0)
        _ = await ws.prepare(request)
        session_id = str(uuid4())
        await ws.send_json(policy.browser_welcome())

        try:
            async for message in ws:
                if message.type == WSMsgType.TEXT:
                    try:
                        parsed: object = json.loads(message.data)
                    except ValueError:
                        continue
                    if not is_json_dict(parsed):
                        continue
                    msg_type = parsed.get("type")
                    raw_sid = parsed.get("sessionId")
                    if isinstance(raw_sid, str) and raw_sid.strip():
                        session_id = raw_sid.strip()

                    if msg_type == "hello":
                        state_obj = parsed.get("state")
                        state = state_obj if is_json_dict(state_obj) else None
                        mode = parse_access_mode(parsed.get("accessMode"))
                        if mode is not None:
                            _ = policy.set_runtime_mode(mode)
                        hub.register_session(session_id, ws, state)
                    elif msg_type == "state-update":
                        state_obj = parsed.get("state")
                        hub.update_state(session_id, state_obj if is_json_dict(state_obj) else None)
                    elif msg_type == "set-policy":
                        policy_changed = False
                        raw_patterns = parsed.get("patterns")
                        if is_object_list(raw_patterns) or "redactModelTriggers" in parsed:
                            patterns = (
                                [p for p in raw_patterns if isinstance(p, str)]
                                if is_object_list(raw_patterns)
                                else policy.patterns()
                            )
                            triggers = bool(parsed.get("redactModelTriggers", policy.redact_model_triggers()))
                            policy.update_rules(patterns, triggers)
                            policy_changed = True
                        mode = parse_access_mode(parsed.get("accessMode"))
                        if mode is not None:
                            _ = policy.set_runtime_mode(mode)
                            policy_changed = True
                        if policy_changed:
                            hub.clear_cached_states()
                    elif msg_type == "rpc-result":
                        req_id = parsed.get("requestId")
                        if isinstance(req_id, str) and req_id:
                            hub.resolve_rpc(req_id, parsed)
                elif message.type == WSMsgType.ERROR:
                    LOGGER.debug("AX websocket error: %s", ws.exception())
                    break
        finally:
            hub.unregister_session(session_id, ws)

        return ws

    return ax_ws
