from __future__ import annotations

import contextlib
import inspect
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
from pathlib import Path, PurePosixPath
from typing import IO, Protocol, cast

from . import runner
from .runner import SessionInfo
from .sdk_adapter import ColabCliError

_ANSI_ESCAPE_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")
_IPYTHON_TRACEBACK_RE = re.compile(r"Traceback\s*\(most recent call\s+last\)")
_PART_PREFIX_RE = re.compile(r"^[A-Za-z0-9._-]+$")

_CLEAR_REMOTE_SSH_SCRIPT = """import contextlib, os, signal, subprocess, time
rows, listeners = [], set()
for raw in subprocess.check_output(["ps", "-eo", "pid=,ppid=,comm=,args="], text=True).splitlines():
    p = raw.strip().split(None, 3)
    if len(p) == 4 and p[0].isdigit() and p[1].isdigit():
        pid, ppid, comm, args = int(p[0]), int(p[1]), p[2], p[3]
        if comm == "sshd" or args.split(None, 1)[0].endswith("/sshd") or args.startswith("sshd:"):
            is_l = "[listener]" in args or "-D" in args.split()
            if is_l: listeners.add(pid)
            rows.append((pid, ppid, args, is_l))
workers = [
    pid for pid, ppid, a, is_l in rows
    if not is_l and pid not in listeners and (ppid in listeners or a.startswith("sshd:"))
]
for sig, wait in ((signal.SIGTERM, 0.5), (signal.SIGKILL, 0.0)):
    for pid in workers:
        with contextlib.suppress(OSError): os.kill(pid, sig)
    if workers and wait: time.sleep(wait)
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
    if ".." in raw.split("/"):
        raise ValueError(f"Path traversal forbidden in remoteTmpPath '{raw}'.")
    norm = posixpath.normpath(raw if raw.startswith("/") else f"/{raw}")
    if not norm.startswith("/content/") or norm == "/content":
        raise ValueError(f"remoteTmpPath must reside under /content/: '{raw}'")
    return PurePosixPath(norm).as_posix()


def strip_ansi(text: str) -> str:
    return _ANSI_ESCAPE_RE.sub("", text).replace("\x1b", "")


def has_remote_traceback(output: str) -> bool:
    return bool(_IPYTHON_TRACEBACK_RE.search(strip_ansi(output)))


def parse_marker_json(output: str, begin_marker: str, end_marker: str, *, label: str = "Colab") -> dict[str, object]:
    start = output.find(begin_marker)
    end = output.find(end_marker)
    if start < 0 or end <= start:
        raise ColabCliError(f"Unexpected {label} payload:\n{output}")
    if not isinstance(parsed := json.loads(output[start + len(begin_marker) : end].strip()), dict):
        raise ColabCliError(f"{label} returned invalid JSON object payload.")
    return {str(k): v for k, v in cast("dict[object, object]", parsed).items()}


def find_session(sessions: Sequence[SessionInfo], selector: str) -> SessionInfo | None:
    hit = next((s for s in sessions if s.is_tracked and s.name == selector), None)
    return hit if hit is not None else next((s for s in sessions if s.endpoint == selector), None)


def pick_session(
    sessions: Sequence[SessionInfo], *, preferred: str | None = None, prefer_gpu: bool = True, tracked_only: bool = True
) -> SessionInfo | None:
    if not (pool := [s for s in sessions if s.is_tracked] if tracked_only else list(sessions)):
        return None
    if preferred and (hit := find_session(pool, preferred)) is not None:
        return hit
    gpu = next((s for s in pool if s.variant.upper() == "GPU" or s.hardware.upper() != "CPU"), None)
    return gpu if (prefer_gpu and gpu is not None) else pool[0]


def clear_remote_ssh_sessions(
    session: str, *, query_timeout: float, cancel_event: threading.Event | None = None
) -> int:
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
        if line.startswith("CLEARED_SSHD_WORKERS ") and len(parts := line.split(None, 1)) == 2 and parts[1].isdigit():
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


def _build_ssh_fallback_cmd(clean_prefix: str, remote_tmp_path: str) -> str:
    quoted_tmp = shlex.quote(_validate_remote_tmp_path(remote_tmp_path))
    part_glob = (PurePosixPath("/content") / f"{clean_prefix}.part*").as_posix()
    return f'rm -f {part_glob} && mkdir -p "$(dirname {quoted_tmp})" && cat > {quoted_tmp}'


def _invoke_custom_ssh(
    ssh_run_fn: SshRunFn, session: str, ssh_key_path: Path, remote_cmd: str, payload: bytes | Path
) -> subprocess.CompletedProcess[bytes]:
    if isinstance(payload, Path):
        params = inspect.signature(ssh_run_fn).parameters
        if "stdin_path" in params or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
            fn_any = cast("Callable[..., subprocess.CompletedProcess[bytes]]", ssh_run_fn)
            return fn_any(session, ssh_key_path, remote_cmd, stdin_path=payload)
        return ssh_run_fn(session, ssh_key_path, remote_cmd, stdin_bytes=payload.read_bytes())
    return ssh_run_fn(session, ssh_key_path, remote_cmd, stdin_bytes=payload)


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
    if upload_part_bytes <= 0:
        raise ValueError("uploadPartBytes must be positive.")
    clean_prefix = _validate_part_prefix(part_prefix)
    remote_cat_cmd = _build_ssh_fallback_cmd(clean_prefix, remote_tmp_path)
    do_upload: UploadFn = (
        (lambda s, lp, rp: runner.upload_file(s, lp, rp, timeout=upload_timeout, cancel_event=cancel_event))
        if upload_fn is None
        else upload_fn
    )
    stream_ctx, total_size = _open_payload(payload)
    total_parts = max(1, math.ceil(total_size / upload_part_bytes))
    part_fs_paths = list[str]()
    try:
        with tempfile.TemporaryDirectory(prefix="colab_parts_") as tmp_dir, stream_ctx as stream:
            tmp_root = Path(tmp_dir)
            for idx in range(total_parts):
                if cancel_event is not None and cancel_event.is_set():
                    raise ColabCliError("Upload cancelled.", error_code="CANCELLED")
                chunk = stream.read(upload_part_bytes) if total_size > 0 else b""
                part_name = f"{clean_prefix}.part{idx:04d}"
                remote_abs = (PurePosixPath("/content") / part_name).as_posix()
                remote_rel = (PurePosixPath("content") / part_name).as_posix()
                part_fs_paths.append(remote_abs)
                if isinstance(existing_parts, set):
                    present = part_name in existing_parts or remote_abs in existing_parts
                else:
                    present = existing_parts is not None and existing_parts.get(part_name) == len(chunk)
                if progress_cb is not None:
                    progress_cb(idx + 1, total_parts, len(chunk))
                if present:
                    if log_cb is not None:
                        log_cb(f"Part {idx + 1}/{total_parts} already on Colab, skipping.")
                    continue
                (local_part := tmp_root / part_name).write_bytes(chunk)
                do_upload(session, local_part, remote_rel)
                local_part.unlink(missing_ok=True)
        return part_fs_paths, False
    except ColabCliError as upload_exc:
        if (cancel_event is not None and cancel_event.is_set()) or ssh_key_path is None:
            raise
        if log_cb is not None:
            log_cb(f"Chunked colab upload failed ({upload_exc}); trying SSH stream fallback...")
        try:
            if ssh_run_fn is not None:
                ssh_res = _invoke_custom_ssh(ssh_run_fn, session, ssh_key_path, remote_cat_cmd, payload)
            elif isinstance(payload, Path):
                ssh_res = runner.ssh_run(
                    session,
                    ssh_key_path,
                    remote_cat_cmd,
                    stdin_path=payload,
                    timeout=upload_timeout,
                    cancel_event=cancel_event,
                )
            else:
                ssh_res = runner.ssh_run(
                    session,
                    ssh_key_path,
                    remote_cat_cmd,
                    stdin_bytes=payload,
                    timeout=upload_timeout,
                    cancel_event=cancel_event,
                )
        except (OSError, subprocess.SubprocessError) as ssh_exc:
            msg = f"Upload failed via colab upload ({upload_exc}) and SSH fallback ({ssh_exc})."
            raise ColabCliError(msg) from upload_exc
        if ssh_res.returncode != 0:
            ssh_err = (ssh_res.stderr or b"").decode("utf-8", errors="replace").strip()
            rc_s = f"{ssh_res.returncode}: {ssh_err}"
            raise ColabCliError(
                f"Upload failed via colab upload ({upload_exc}) and SSH fallback (exit {rc_s})."
            ) from upload_exc
        return [], True
