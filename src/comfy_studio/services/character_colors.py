"""Run character-color extraction in a reusable, isolated process."""

import contextlib
import json
import os
import queue
import subprocess
import sys
import threading
from pathlib import Path
from typing import cast

from comfy_kit.host_tools import child_session, stop_child
from comfy_studio.studio.types import StudioApiError, is_object_list

_TIMEOUT_SECONDS = 12.0


def _worker_command() -> list[str]:
    return [sys.executable, "-m", "comfy_studio.vision.character_colors"]


class _ColorProcess:
    def __init__(self) -> None:
        flags = child_session()
        if sys.platform == "win32":
            flags["creationflags"] = flags.get("creationflags", 0) | subprocess.CREATE_NO_WINDOW
        self.process = subprocess.Popen(
            _worker_command(),
            env={**os.environ, "OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1", "PYTHONUTF8": "1"},
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            **flags,
        )
        stdin, stdout = self.process.stdin, self.process.stdout
        if stdin is None or stdout is None:
            stop_child(self.process)
            raise RuntimeError("Could not open the character color worker's input and output.")
        self.stdin = stdin
        self.replies: queue.Queue[str | None] = queue.Queue()

        def read_replies() -> None:
            try:
                with stdout:
                    for line in stdout:
                        self.replies.put(line)
            finally:
                self.replies.put(None)

        threading.Thread(target=read_replies, name="character-colors-output", daemon=True).start()

    def request(self, image: Path) -> dict[str, object]:
        try:
            self.stdin.write(json.dumps(str(image)) + "\n")
            self.stdin.flush()
            reply = self.replies.get(timeout=_TIMEOUT_SECONDS)
            if reply is not None:
                payload: object = json.loads(reply)
                if isinstance(payload, dict):
                    return cast(dict[str, object], payload)
        except (OSError, ValueError) as error:
            raise RuntimeError("The character color worker stopped before returning a result.") from error
        raise RuntimeError("The character color worker stopped before returning a result.")

    def close(self) -> None:
        stop_child(self.process)
        with contextlib.suppress(OSError):
            self.stdin.close()


class CharacterColorWorker:
    def __init__(self) -> None:
        self._slot = threading.Lock()
        self._lifecycle = threading.Lock()
        self._worker: _ColorProcess | None = None
        self._closed = False

    def close(self) -> None:
        with self._lifecycle:
            self._closed = True
            worker, self._worker = self._worker, None
        if worker is not None:
            worker.close()

    def _get_worker(self) -> _ColorProcess:
        with self._lifecycle:
            if self._closed:
                raise RuntimeError("The character color service has stopped.")
            if self._worker is None:
                self._worker = _ColorProcess()
            return self._worker

    def _discard(self, worker: _ColorProcess) -> None:
        with self._lifecycle:
            if self._worker is not worker:
                return
            self._worker = None
        worker.close()

    def extract(self, image: Path) -> list[str]:
        if not self._slot.acquire(blocking=False):
            raise StudioApiError(
                "CHARACTER_COLORS_BUSY",
                "Another image is being analyzed for character colors.",
                status=409,
                retryable=True,
            )
        try:
            worker = self._get_worker()
            try:
                reply = worker.request(image)
            except queue.Empty as error:
                self._discard(worker)
                raise StudioApiError(
                    "CHARACTER_COLORS_TIMEOUT",
                    "Character color extraction timed out. Try again or select another image.",
                    status=504,
                    retryable=True,
                ) from error
            except RuntimeError:
                self._discard(worker)
                raise
            if isinstance(message := reply.get("error"), str):
                raise ValueError(message)
            colors = reply.get("colors")
            if not is_object_list(colors) or not colors or not all(isinstance(color, str) for color in colors):
                self._discard(worker)
                raise RuntimeError("The character color worker returned an invalid result.")
            return cast(list[str], colors)
        finally:
            self._slot.release()
