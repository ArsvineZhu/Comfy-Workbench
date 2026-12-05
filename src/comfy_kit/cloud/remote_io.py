"""Shared remote execution output parsing, session selection, Drive checks, and resilient uploads."""

from __future__ import annotations

import json
import re
import subprocess
import tempfile
import threading
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any, Protocol, cast

from comfy_kit.cloud import colab_runner
from comfy_kit.cloud.colab_runner import SessionInfo
from comfy_kit.cloud.colab_sdk_adapter import ColabCliError

_ANSI_ESCAPE_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")
_IPYTHON_TRACEBACK_RE = re.compile(r"Traceback\s*\(most recent call\s+last\)")


def strip_ansi(text: str) -> str:
    """Remove ANSI escape sequences and stray ESC bytes from log text."""
    return _ANSI_ESCAPE_RE.sub("", text).replace("\x1b", "")


def has_remote_traceback(output: str) -> bool:
    """Return True when remote Colab output contains an uncaught Python traceback."""
    return bool(_IPYTHON_TRACEBACK_RE.search(strip_ansi(output)))


def parse_marker_json(output: str, begin_marker: str, end_marker: str, *, label: str = "Colab") -> dict[str, Any]:
    """Extract and validate a delimited JSON object payload from Colab exec output."""
    start = output.find(begin_marker)
    end = output.find(end_marker)
    if start < 0 or end <= start:
        raise ColabCliError(f"Unexpected {label} payload:\n{output}")
    raw = output[start + len(begin_marker) : end].strip()
    parsed: object = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ColabCliError(f"{label} returned invalid JSON object payload.")
    return cast(dict[str, Any], parsed)


def require_drive_mounted(session: str, drive_root: str) -> None:
    """Raise ColabCliError unless Google Drive is mounted on the target Colab session."""
    if not colab_runner.check_drive_mounted(session, drive_root):
        raise ColabCliError(f"Google Drive is not mounted at {drive_root} on session '{session}'.")


class ExecFn(Protocol):
    def __call__(
        self, name: str, script_text: str, /, *, timeout: float = 0, stream: bool = True
    ) -> tuple[int, str]: ...


def exec_checked(
    session: str,
    script: str,
    *,
    timeout: float = 120.0,
    stream: bool = True,
    exec_fn: ExecFn | None = None,
) -> str:
    """Run a script on Colab and raise ColabCliError if exit code is non-zero or Python raised."""
    runner = colab_runner.exec_script if exec_fn is None else exec_fn
    rc, output = runner(session, script, timeout=timeout, stream=stream)
    if rc != 0 or has_remote_traceback(output):
        raise ColabCliError(f"`colab exec -s {session}` failed (exit {rc}):\n{output}")
    return output


def find_session(sessions: Sequence[SessionInfo], selector: str) -> SessionInfo | None:
    """Find a session by tracked name first, then by endpoint id."""
    tracked = next((s for s in sessions if s.is_tracked and s.name == selector), None)
    return tracked if tracked is not None else next((s for s in sessions if s.endpoint == selector), None)


def pick_session(
    sessions: Sequence[SessionInfo],
    *,
    preferred: str | None = None,
    prefer_gpu: bool = True,
    tracked_only: bool = True,
) -> SessionInfo | None:
    """Select an active Colab session matching preferred name or hardware priority."""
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


class UploadFn(Protocol):
    def __call__(self, name: str, local_path: Path, remote_path: str, /) -> None: ...


class SshRunFn(Protocol):
    def __call__(
        self, name: str, identity: Path, remote_cmd: str, /, *, stdin_bytes: bytes | None = None
    ) -> subprocess.CompletedProcess[bytes]: ...


def upload_chunked_or_ssh(
    session: str,
    payload: bytes,
    *,
    part_prefix: str,
    part_bytes: int,
    remote_tmp_path: str,
    existing_parts: dict[str, int] | None = None,
    cancel_event: threading.Event | None = None,
    ssh_key_fn: Callable[[], Path] | None = None,
    upload_fn: UploadFn | None = None,
    ssh_run_fn: SshRunFn | None = None,
    log_prefix: str = "[comfy-cloud]",
    progress_cb: Callable[[int, int, int], None] | None = None,
) -> list[str] | None:
    """Upload binary payload via chunked `colab upload`, falling back to SSH stdin if upload fails.

    Returns remote `/content/<part>` paths on chunked upload, or `None` when written directly to `remote_tmp_path`
    over SSH.
    """
    do_upload = colab_runner.upload_file if upload_fn is None else upload_fn
    do_ssh = colab_runner.ssh_run if ssh_run_fn is None else ssh_run_fn
    slices = [payload[i : i + part_bytes] for i in range(0, len(payload), part_bytes)]
    total_parts = len(slices)
    part_fs_paths: list[str] = []
    known = existing_parts or {}
    try:
        with tempfile.TemporaryDirectory(prefix="colab_parts_") as tmp_dir:
            tmp_root = Path(tmp_dir)
            for idx, chunk in enumerate(slices):
                if cancel_event is not None and cancel_event.is_set():
                    raise ColabCliError("Upload cancelled.")
                part_name = f"{part_prefix}.part{idx:04d}"
                part_fs_paths.append(f"/content/{part_name}")
                if known.get(part_name) == len(chunk):
                    print(f"{log_prefix} Part {idx + 1}/{total_parts} already on Colab, skipping...", flush=True)
                    continue
                local_part = tmp_root / part_name
                local_part.write_bytes(chunk)
                if progress_cb is not None:
                    progress_cb(idx + 1, total_parts, len(chunk))
                else:
                    print(
                        f"{log_prefix} Uploading part {idx + 1}/{total_parts} ({len(chunk) / (1024 * 1024):.2f} MB)...",
                        flush=True,
                    )
                do_upload(session, local_part, f"content/{part_name}")
        return part_fs_paths
    except ColabCliError as upload_exc:
        if cancel_event is not None and cancel_event.is_set():
            raise
        if ssh_key_fn is None:
            raise
        print(f"{log_prefix} Chunked colab upload failed ({upload_exc}); trying SSH stream fallback...", flush=True)
        try:
            ssh_res = do_ssh(session, ssh_key_fn(), f"cat > {remote_tmp_path}", stdin_bytes=payload)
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
        return None
