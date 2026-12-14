"""Remote output parsing, ANSI traceback detection, resumable chunked upload, and remote sshd cleanup."""

from __future__ import annotations

import contextlib
import io
import json
import math
import posixpath
import re
import shlex
import subprocess
import tempfile
import threading
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import IO, Protocol, cast

from . import runner
from .runner import SessionInfo
from .sdk_adapter import ColabCliError

_ANSI_ESCAPE_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")
_IPYTHON_TRACEBACK_RE = re.compile(r"Traceback\s*\(most recent call\s+last\)")
_PART_PREFIX_RE = re.compile(r"^[A-Za-z0-9._-]+$")

_CLEAR_REMOTE_SSH_SCRIPT = """import os, signal, subprocess, time
out = subprocess.check_output(["ps", "-eo", "pid=,ppid=,comm=,args="], text=True)
rows = []
listener_pids = set()
for raw in out.splitlines():
    parts = raw.strip().split(None, 3)
    if len(parts) < 4:
        continue
    pid_s, ppid_s, comm, args = parts
    if not (pid_s.isdigit() and ppid_s.isdigit()):
        continue
    pid, ppid = int(pid_s), int(ppid_s)
    argv0 = args.split(None, 1)[0]
    if not (comm == "sshd" or argv0.endswith("/sshd") or args.startswith("sshd:")):
        continue
    is_listener = "[listener]" in args or "-D" in args.split()
    if is_listener:
        listener_pids.add(pid)
    rows.append((pid, ppid, args, is_listener))

workers = [
    pid
    for pid, ppid, args, is_listener in rows
    if not is_listener
    and pid not in listener_pids
    and (ppid in listener_pids or args.startswith("sshd:"))
]
for pid in workers:
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
if workers:
    time.sleep(0.5)
    for pid in workers:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
print(f"CLEARED_SSHD_WORKERS {len(workers)}")
"""


def _validate_part_prefix(raw: str) -> str:
    clean = raw.strip()
    if not clean or clean in {".", ".."} or ".." in clean or _PART_PREFIX_RE.fullmatch(clean) is None:
        raise ValueError(f"Invalid partPrefix '{raw}': must match [A-Za-z0-9._-]+ without '..'")
    return clean


def _validate_remote_tmp_path(raw: str) -> str:
    if not raw or any(ch in raw for ch in ("\x00", "\r", "\n", "\\")):
        raise ValueError(f"Invalid remoteTmpPath '{raw}'.")
    parts = raw.split("/")
    if any(seg == ".." for seg in parts):
        raise ValueError(f"Path traversal forbidden in remoteTmpPath '{raw}'.")
    norm = posixpath.normpath(raw if raw.startswith("/") else f"/{raw}")
    if not norm.startswith("/content/") or norm == "/content":
        raise ValueError(f"remoteTmpPath must reside under /content/: '{raw}'")
    return norm


def strip_ansi(text: str) -> str:
    """Remove ANSI escape sequences and stray ESC bytes from log text."""
    return _ANSI_ESCAPE_RE.sub("", text).replace("\x1b", "")


def has_remote_traceback(output: str) -> bool:
    """Return True when remote Colab output contains an uncaught Python traceback."""
    return bool(_IPYTHON_TRACEBACK_RE.search(strip_ansi(output)))


def parse_marker_json(output: str, begin_marker: str, end_marker: str, *, label: str = "Colab") -> dict[str, object]:
    """Extract and validate a delimited JSON object payload from Colab exec output."""
    start = output.find(begin_marker)
    end = output.find(end_marker)
    if start < 0 or end <= start:
        raise ColabCliError(f"Unexpected {label} payload:\n{output}")
    raw = output[start + len(begin_marker) : end].strip()
    parsed: object = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ColabCliError(f"{label} returned invalid JSON object payload.")
    return {str(k): v for k, v in cast("dict[object, object]", parsed).items()}


def find_session(sessions: Sequence[SessionInfo], selector: str) -> SessionInfo | None:
    tracked = next((s for s in sessions if s.is_tracked and s.name == selector), None)
    return tracked if tracked is not None else next((s for s in sessions if s.endpoint == selector), None)


def pick_session(
    sessions: Sequence[SessionInfo],
    *,
    preferred: str | None = None,
    prefer_gpu: bool = True,
    tracked_only: bool = True,
) -> SessionInfo | None:
    pool = [s for s in sessions if s.is_tracked] if tracked_only else list(sessions)
    if not pool:
        return None
    if preferred and (hit := find_session(pool, preferred)) is not None:
        return hit
    if prefer_gpu:
        gpu_hit = next((s for s in pool if s.variant.upper() == "GPU" or s.hardware.upper() != "CPU"), None)
        if gpu_hit is not None:
            return gpu_hit
    return pool[0]


def clear_remote_ssh_sessions(
    session: str,
    *,
    query_timeout: float,
    cancel_event: threading.Event | None = None,
) -> int:
    """Terminate orphaned remote sshd worker children without stopping the sshd listener daemon."""
    rc, out = runner.exec_script(
        session,
        _CLEAR_REMOTE_SSH_SCRIPT,
        timeout=query_timeout,
        query_timeout=query_timeout,
        max_retries=4,
        stream=False,
        cancel_event=cancel_event,
    )
    if rc != 0 or has_remote_traceback(out):
        raise ColabCliError(f"Failed clearing remote SSH sessions on '{session}' (exit {rc}):\n{out}")
    for line in reversed(out.splitlines()):
        if line.startswith("CLEARED_SSHD_WORKERS "):
            parts = line.split(None, 1)
            if len(parts) == 2 and parts[1].isdigit():
                return int(parts[1])
    return 0


class UploadFn(Protocol):
    def __call__(self, name: str, local_path: Path, remote_path: str, /) -> None: ...


class SshRunFn(Protocol):
    def __call__(
        self, name: str, identity: Path, remote_cmd: str, /, *, stdin_bytes: bytes | None = None
    ) -> subprocess.CompletedProcess[bytes]: ...


def _open_payload(payload: bytes | Path) -> tuple[contextlib.AbstractContextManager[IO[bytes]], int]:
    if isinstance(payload, Path):
        return payload.open("rb"), payload.stat().st_size
    return contextlib.nullcontext(io.BytesIO(payload)), len(payload)


def upload_chunked_or_ssh(
    session: str,
    payload: bytes | Path,
    *,
    part_prefix: str,
    upload_part_bytes: int,
    remote_tmp_path: str,
    upload_timeout: float | None = None,
    existing_parts: dict[str, int] | set[str] | None = None,
    cancel_event: threading.Event | None = None,
    ssh_key_path: Path | None = None,
    upload_fn: UploadFn | None = None,
    ssh_run_fn: SshRunFn | None = None,
    progress_cb: Callable[[int, int, int], None] | None = None,
    log_cb: Callable[[str], None] | None = None,
) -> tuple[list[str], bool]:
    """Stream binary payload in resumable `.partNNNN` chunks, falling back to SSH stdin."""
    if upload_part_bytes <= 0:
        raise ValueError("uploadPartBytes must be positive.")
    clean_prefix = _validate_part_prefix(part_prefix)
    clean_remote_tmp = _validate_remote_tmp_path(remote_tmp_path)
    remote_cat_cmd = f"cat > {shlex.quote(clean_remote_tmp)}"
    do_upload: UploadFn = (
        (lambda s, lp, rp: runner.upload_file(s, lp, rp, timeout=upload_timeout, cancel_event=cancel_event))
        if upload_fn is None
        else upload_fn
    )
    stream_ctx, total_size = _open_payload(payload)
    total_parts = max(1, math.ceil(total_size / upload_part_bytes))
    part_fs_paths: list[str] = []
    try:
        with tempfile.TemporaryDirectory(prefix="colab_parts_") as tmp_dir, stream_ctx as stream:
            tmp_root = Path(tmp_dir)
            for idx in range(total_parts):
                if cancel_event is not None and cancel_event.is_set():
                    err = ColabCliError("Upload cancelled.")
                    err.error_code = "CANCELLED"
                    raise err
                chunk = stream.read(upload_part_bytes) if total_size > 0 else b""
                part_name = f"{clean_prefix}.part{idx:04d}"
                part_fs_paths.append(f"/content/{part_name}")
                already_present = (
                    (part_name in existing_parts or f"/content/{part_name}" in existing_parts)
                    if isinstance(existing_parts, set)
                    else (existing_parts is not None and existing_parts.get(part_name) == len(chunk))
                )
                if already_present:
                    if progress_cb is not None:
                        progress_cb(idx + 1, total_parts, len(chunk))
                    if log_cb is not None:
                        log_cb(f"Part {idx + 1}/{total_parts} already on Colab, skipping.")
                    continue
                local_part = tmp_root / part_name
                local_part.write_bytes(chunk)
                if progress_cb is not None:
                    progress_cb(idx + 1, total_parts, len(chunk))
                do_upload(session, local_part, f"content/{part_name}")
                local_part.unlink(missing_ok=True)
        return part_fs_paths, False
    except ColabCliError as upload_exc:
        if cancel_event is not None and cancel_event.is_set():
            raise
        if ssh_key_path is None:
            raise
        if log_cb is not None:
            log_cb(f"Chunked colab upload failed ({upload_exc}); trying SSH stream fallback...")
        try:
            if ssh_run_fn is not None:
                raw_bytes = payload.read_bytes() if isinstance(payload, Path) else payload
                ssh_res = ssh_run_fn(session, ssh_key_path, remote_cat_cmd, stdin_bytes=raw_bytes)
            elif isinstance(payload, Path):
                ssh_res = runner.ssh_run(session, ssh_key_path, remote_cat_cmd, stdin_path=payload)
            else:
                ssh_res = runner.ssh_run(session, ssh_key_path, remote_cat_cmd, stdin_bytes=payload)
        except (OSError, subprocess.SubprocessError) as ssh_exc:
            raise ColabCliError(
                f"Upload failed via colab upload ({upload_exc}) and SSH fallback ({ssh_exc})."
            ) from upload_exc
        if ssh_res.returncode != 0:
            ssh_err = (ssh_res.stderr or b"").decode("utf-8", errors="replace").strip()
            raise ColabCliError(
                f"Upload failed via colab upload ({upload_exc}) and "
                f"SSH fallback (exit {ssh_res.returncode}: {ssh_err})."
            ) from upload_exc
        return [], True
