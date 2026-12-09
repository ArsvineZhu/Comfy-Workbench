"""Shared cross-process control state for E2E Python simulators."""

from __future__ import annotations

import contextlib
import json
import os
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import cast

DEFAULT_STATE: dict[str, object] = {
    "authenticated": True,
    "account": "e2e-user@example.com",
    "sessions": [],
    "driveMounted": False,
    "createFail503Count": 0,
    "createBlockSeconds": 0.0,
    "mountPromptOnce": False,
    "mountPromptReplies": [],
    "fail429Once": False,
    "clearedSshCount": 0,
    "trainPollStep": 0,
    "trainStopped": False,
    "trainRunning": False,
    "trainResumed": False,
    "trainFailExitCode": None,
    "baseModelReady": True,
    "remoteCheckpoints": {},
    "deployedLoras": [],
    "crashVisionOnce": False,
    "crashVisionAlways": False,
    "crashVisionStderr": "simulated onnxruntime fatal crash",
    "injectCrashMethod": None,
    "visionForceNsfw": False,
    "visionWatermarkMode": "default",
    "cvStrictColors": False,
    "uploadCount": 0,
    "uploadSshFallback": False,
    "invalidOauthCode": None,
    "usageError": None,
    "visionBatchPartialFail": [],
    "tunnelInvocations": [],
    "tunnelDropAfterSeconds": 0.0,
    "execScripts": [],
}


def _control_file() -> Path | None:
    raw = os.environ.get("E2E_SIM_CONTROL_FILE", "").strip()
    return Path(raw) if raw else None


def _default_copy() -> dict[str, object]:
    return json.loads(json.dumps(DEFAULT_STATE))


@contextlib.contextmanager
def _state_lock(path: Path):
    lock_path = Path(f"{path}.lock")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + 5.0
    fd: int | None = None
    while time.monotonic() < deadline:
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            break
        except FileExistsError:
            try:
                if time.time() - lock_path.stat().st_mtime > 5.0:
                    lock_path.unlink(missing_ok=True)
                    continue
            except OSError:
                pass
            time.sleep(0.01)
    try:
        yield
    finally:
        if fd is not None:
            os.close(fd)
            with contextlib.suppress(OSError):
                lock_path.unlink(missing_ok=True)


def _read_unlocked(path: Path | None) -> dict[str, object]:
    if path is None or not path.is_file():
        return _default_copy()
    try:
        raw: object = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return _default_copy()
    if not isinstance(raw, dict):
        return _default_copy()
    merged = _default_copy()
    for k, v in cast(dict[object, object], raw).items():
        merged[str(k)] = v
    return merged


def _write_unlocked(path: Path, state: dict[str, object]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    payload = json.dumps(state, ensure_ascii=True, indent=2)
    tmp.write_text(payload, encoding="utf-8")
    for attempt in range(8):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if attempt == 7:
                break
            time.sleep(0.01 * (attempt + 1))
    path.write_text(payload, encoding="utf-8")
    with contextlib.suppress(OSError):
        tmp.unlink(missing_ok=True)


def load_state() -> dict[str, object]:
    path = _control_file()
    if path is None:
        return _default_copy()
    with _state_lock(path):
        return _read_unlocked(path)


def mutate_state(fn: Callable[[dict[str, object]], None]) -> dict[str, object]:
    path = _control_file()
    if path is None:
        state = _default_copy()
        fn(state)
        return state
    with _state_lock(path):
        state = _read_unlocked(path)
        fn(state)
        _write_unlocked(path, state)
        return state


def append_list_item(key: str, item: object, *, max_items: int = 200) -> None:
    def _update(state: dict[str, object]) -> None:
        cur = state.get(key)
        items = list(cast(list[object], cur)) if isinstance(cur, list) else []
        items.append(item)
        if len(items) > max_items:
            items = items[-max_items:]
        state[key] = items

    mutate_state(_update)


def consume_int_decrement(key: str) -> int:
    previous = 0

    def _update(state: dict[str, object]) -> None:
        nonlocal previous
        val = state.get(key)
        count = val if isinstance(val, int) and not isinstance(val, bool) else 0
        previous = count
        if count > 0:
            state[key] = count - 1

    mutate_state(_update)
    return previous


def consume_bool_flag(key: str) -> bool:
    previous = False

    def _update(state: dict[str, object]) -> None:
        nonlocal previous
        previous = bool(state.get(key, False))
        if previous:
            state[key] = False

    mutate_state(_update)
    return previous


def as_int(val: object, default: int = 0) -> int:
    if isinstance(val, int) and not isinstance(val, bool):
        return val
    return default


def as_float(val: object, default: float = 0.0) -> float:
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return float(val)
    return default


def as_str(val: object, default: str = "") -> str:
    return val if isinstance(val, str) else default
