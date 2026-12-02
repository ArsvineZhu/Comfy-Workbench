"""Thread-safe background job runner with per-thread stdout/stderr capture."""

from __future__ import annotations

import sys
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, TextIO, cast


class _ThreadLogRouter:
    def __init__(self, wrapped: TextIO) -> None:
        self._wrapped = wrapped
        self._local = threading.local()

    def set_sink(self, sink: Callable[[str], None] | None) -> Callable[[str], None] | None:
        prev: Callable[[str], None] | None = getattr(self._local, "sink", None)
        self._local.sink = sink
        return prev

    def write(self, s: str) -> int:
        sink: Callable[[str], None] | None = getattr(self._local, "sink", None)
        if sink is not None:
            sink(s)
            return len(s)
        return self._wrapped.write(s)

    def writelines(self, lines: Any) -> None:
        for line in lines:
            self.write(str(line))

    def flush(self) -> None:
        if getattr(self._local, "sink", None) is None:
            self._wrapped.flush()

    @property
    def encoding(self) -> str:
        return getattr(self._wrapped, "encoding", "utf-8")

    def isatty(self) -> bool:
        return False


_INSTALL_LOCK = threading.Lock()
_ROUTERS: dict[str, _ThreadLogRouter] = {}


def _ensure_routers() -> tuple[_ThreadLogRouter, _ThreadLogRouter]:
    with _INSTALL_LOCK:
        if "stdout" not in _ROUTERS:
            router = _ThreadLogRouter(sys.stdout)
            _ROUTERS["stdout"] = router
            sys.stdout = cast(TextIO, router)
        if "stderr" not in _ROUTERS:
            router = _ThreadLogRouter(sys.stderr)
            _ROUTERS["stderr"] = router
            sys.stderr = cast(TextIO, router)
        return _ROUTERS["stdout"], _ROUTERS["stderr"]


@dataclass
class JobState:
    id: str
    kind: str
    label: str
    status: str = "running"
    started_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())
    finished_at: str | None = None
    logs: list[str] = field(default_factory=list)
    result: dict[str, Any] | None = None
    error: str | None = None
    cancel_event: threading.Event = field(default_factory=threading.Event)
    _partial: str = ""

    def append_chunk(self, chunk: str) -> None:
        if not chunk:
            return
        text = self._partial + chunk.replace("\r\n", "\n").replace("\r", "\n")
        parts = text.split("\n")
        self._partial = parts.pop()
        for line in parts:
            if line:
                self.logs.append(line)
        if len(self.logs) > 2000:
            del self.logs[: len(self.logs) - 2000]

    def flush_partial(self) -> None:
        if self._partial:
            self.logs.append(self._partial)
            self._partial = ""


class JobManager:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._jobs: dict[str, JobState] = {}

    def start(
        self,
        kind: str,
        label: str,
        fn: Callable[[Callable[[str], None], threading.Event], dict[str, Any] | None],
    ) -> dict[str, Any]:
        job = JobState(id=uuid.uuid4().hex[:12], kind=kind, label=label)
        with self._lock:
            self._jobs[job.id] = job
            if len(self._jobs) > 40:
                completed = [jid for jid, item in self._jobs.items() if item.status != "running"]
                for old_id in completed[:-20]:
                    del self._jobs[old_id]

        def log_line(line: str) -> None:
            with self._lock:
                job.append_chunk(line if line.endswith("\n") else line + "\n")

        def append(text: str) -> None:
            with self._lock:
                job.append_chunk(text)

        def worker() -> None:
            out_router, err_router = _ensure_routers()
            prev_out = out_router.set_sink(append)
            prev_err = err_router.set_sink(append)
            try:
                res = fn(log_line, job.cancel_event)
                with self._lock:
                    job.flush_partial()
                    job.result = res
                    job.status = "cancelled" if job.cancel_event.is_set() else "succeeded"
                    job.finished_at = datetime.now(UTC).isoformat()
            except Exception as exc:  # noqa: BLE001 - worker boundary surfaces all task errors to job state
                with self._lock:
                    job.flush_partial()
                    job.error = str(exc) or exc.__class__.__name__
                    job.append_chunk(f"[ERROR] {job.error}\n")
                    job.status = "cancelled" if job.cancel_event.is_set() else "failed"
                    job.finished_at = datetime.now(UTC).isoformat()
            finally:
                out_router.set_sink(prev_out)
                err_router.set_sink(prev_err)

        thread = threading.Thread(target=worker, daemon=True, name=f"studio-job-{job.id}")
        thread.start()
        return self.snapshot(job.id)

    def snapshot(self, job_id: str, *, offset: int = 0) -> dict[str, Any]:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                raise FileNotFoundError(f"Job not found: {job_id}")
            start = max(0, min(offset, len(job.logs)))
            return {
                "id": job.id,
                "kind": job.kind,
                "label": job.label,
                "status": job.status,
                "startedAt": job.started_at,
                "finishedAt": job.finished_at,
                "lines": list(job.logs[start:]),
                "nextOffset": len(job.logs),
                "result": job.result,
                "error": job.error,
            }

    def list(self) -> list[dict[str, Any]]:
        with self._lock:
            ordered = sorted(self._jobs.values(), key=lambda j: j.started_at, reverse=True)
            return [
                {
                    "id": j.id,
                    "kind": j.kind,
                    "label": j.label,
                    "status": j.status,
                    "startedAt": j.started_at,
                    "finishedAt": j.finished_at,
                    "lineCount": len(j.logs),
                    "error": j.error,
                }
                for j in ordered
            ]

    def cancel(self, job_id: str) -> dict[str, Any]:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                raise FileNotFoundError(f"Job not found: {job_id}")
            job.cancel_event.set()
            job.append_chunk(f"[{time.strftime('%H:%M:%S')}] Cancellation requested.\n")
        return self.snapshot(job_id)
