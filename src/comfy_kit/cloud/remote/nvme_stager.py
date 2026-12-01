# repo-kit: allow length reason="Standalone remote Colab script embedded as a single file"
"""Remote script: instant per-file symlink skeleton + dual-pipe HF/Drive NVMe promotion."""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import pathlib
import shutil
import sys
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor, as_completed
from http.client import HTTPMessage
from typing import IO, cast
from urllib.parse import urlparse

if sys.platform != "win32":
    import fcntl as _fcntl
else:
    _fcntl = None

MIN_FREE_HEADROOM_BYTES = 8 * (1024**3)
HF_DIRECT_MIN_BYTES = 500 * (1024**2)
DRIVE_COPY_BUF_BYTES = 8 * (1024**2)
HF_CHUNK_BYTES = 64 * (1024**2)
HF_IO_BLOCK_BYTES = 1024 * 1024
HF_STREAMS_PER_FILE = 4
HF_FILE_WORKERS = 2
DRIVE_FILE_WORKERS = 4
STAGING_DIR_NAME = ".models_nvme_staging"
LOCK_FILENAME = ".nvme_stager.lock"
STATUS_FILENAME = ".nvme_stage_status.json"

_PWRITE = cast(Callable[[int, bytes | memoryview, int], int] | None, getattr(os, "pwrite", None))


def _as_str(val: object, ctx: str = "value") -> str:
    if not isinstance(val, str):
        raise TypeError(f"Expected string for {ctx}")
    return val


def _as_int(val: object, default: int = 0) -> int:
    if isinstance(val, bool) or not isinstance(val, int):
        return default
    return val


def _as_stage_models(val: object) -> list[dict[str, object]]:
    if not isinstance(val, list):
        return []
    out: list[dict[str, object]] = []
    for item in cast(list[object], val):
        if isinstance(item, dict):
            raw = cast(dict[object, object], item)
            out.append({str(k): v for k, v in raw.items()})
    return out


class _NoAuthCrossHostRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Strip Authorization when redirected across hosts (e.g. HF Hub -> signed CDN)."""

    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: IO[bytes],
        code: int,
        msg: str,
        headers: HTTPMessage,
        newurl: str,
    ) -> urllib.request.Request | None:
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        if urlparse(req.full_url).netloc.lower() != urlparse(newurl).netloc.lower():
            for hdr_dict in (new_req.headers, new_req.unredirected_hdrs):
                for key in list(hdr_dict.keys()):
                    if key.lower() == "authorization":
                        hdr_dict.pop(key, None)
        return new_req


def _build_opener() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(_NoAuthCrossHostRedirectHandler())


def _headers_for_url(
    target_url: str, *, origin_host: str, hf_token: str, byte_range: str | None = None
) -> dict[str, str]:
    headers: dict[str, str] = {"User-Agent": "comfy-cloud"}
    if hf_token and urlparse(target_url).netloc.lower() == origin_host:
        headers["Authorization"] = f"Bearer {hf_token}"
    if byte_range:
        headers["Range"] = byte_range
    return headers


def is_real_nvme_file(dst: pathlib.Path, expected_bytes: int = 0) -> bool:
    """Return True only when `dst` is a non-symlink file matching `expected_bytes`."""
    if dst.is_symlink() or not dst.is_file():
        return False
    return expected_bytes <= 0 or dst.stat().st_size == expected_bytes


def _iter_drive_models(drive_models: pathlib.Path) -> Iterator[tuple[pathlib.Path, pathlib.Path, str]]:
    if not drive_models.is_dir():
        return
    for cur, _dirs, files in os.walk(drive_models):
        cur_p = pathlib.Path(cur)
        rel_dir = cur_p.relative_to(drive_models)
        for fn in files:
            if fn.startswith("put_") or fn.endswith(".part"):
                continue
            yield cur_p / fn, rel_dir, fn


def ensure_symlink_skeleton(drive_models: pathlib.Path, nvme_models: pathlib.Path) -> tuple[int, int]:
    """Create fast per-file symlinks in `nvme_models` without overwriting promoted NVMe files."""
    if nvme_models.is_symlink():
        nvme_models.unlink()
    nvme_models.mkdir(parents=True, exist_ok=True)

    real_count = 0
    link_count = 0
    for src, rel_dir, fn in _iter_drive_models(drive_models):
        dst = nvme_models / rel_dir / fn
        dst.parent.mkdir(parents=True, exist_ok=True)
        if dst.is_symlink():
            try:
                same_target = os.readlink(dst) == str(src)
            except OSError:
                same_target = False
            if not same_target:
                dst.unlink()
                dst.symlink_to(src)
            link_count += 1
            continue
        if dst.is_file():
            if dst.stat().st_size == src.stat().st_size:
                real_count += 1
                continue
            dst.unlink()
        dst.symlink_to(src)
        link_count += 1

    for cur, _dirs, files in os.walk(nvme_models):
        cur_p = pathlib.Path(cur)
        for fn in files:
            p = cur_p / fn
            if p.is_symlink() and not p.exists():
                p.unlink()

    return real_count, link_count


def _pwrite_all(fd: int, data: bytes, offset: int, lock: threading.Lock) -> None:
    view = memoryview(data)
    written = 0
    if _PWRITE is not None:
        while written < len(view):
            n = _PWRITE(fd, view[written:], offset + written)
            if n <= 0:
                raise OSError("Short pwrite while staging model")
            written += n
        return
    with lock:
        os.lseek(fd, offset, os.SEEK_SET)
        while written < len(view):
            n = os.write(fd, view[written:])
            if n <= 0:
                raise OSError("Short write while staging model")
            written += n


def _verify_staged_file(part_path: pathlib.Path, expected_bytes: int, expected_sha256: str) -> int:
    actual_bytes = part_path.stat().st_size
    if expected_bytes > 0 and actual_bytes != expected_bytes:
        raise RuntimeError(f"Size mismatch for {part_path.name}: {actual_bytes} != {expected_bytes}")
    if expected_sha256:
        with open(part_path, "rb") as fh:
            actual_sha = hashlib.file_digest(fh, "sha256").hexdigest().lower()
        if actual_sha != expected_sha256.lower():
            raise RuntimeError(f"SHA256 mismatch for {part_path.name}: {actual_sha} != {expected_sha256.lower()}")
    return actual_bytes


def download_hf_multistream(
    url: str,
    part_path: pathlib.Path,
    expected_bytes: int,
    expected_sha256: str,
    *,
    hf_token: str = "",
    streams: int = HF_STREAMS_PER_FILE,
    chunk_bytes: int = HF_CHUNK_BYTES,
    timeout: float = 30.0,
) -> int:
    """Download an HF/HTTP model into `part_path` using multi-stream Range pwrite + SHA256."""
    opener = _build_opener()
    origin_host = urlparse(url).netloc.lower()
    part_path.parent.mkdir(parents=True, exist_ok=True)
    if part_path.exists():
        part_path.unlink()

    try:
        probe_req = urllib.request.Request(
            url,
            headers=_headers_for_url(url, origin_host=origin_host, hf_token=hf_token, byte_range="bytes=0-0"),
        )
        with opener.open(probe_req, timeout=timeout) as probe_resp:
            status = int(getattr(probe_resp, "status", 200))
            cdn_url = str(probe_resp.geturl())
            if status != 206 or expected_bytes <= 0 or streams <= 1 or expected_bytes <= chunk_bytes:
                if status == 206:
                    # Single-stream full GET directly from resolved URL when file is tiny.
                    _ = probe_resp.read(1)
                else:
                    with open(part_path, "wb") as out_fh:
                        while blk := cast(bytes, probe_resp.read(HF_IO_BLOCK_BYTES)):
                            out_fh.write(blk)
                    return _verify_staged_file(part_path, expected_bytes, expected_sha256)

        if streams <= 1 or expected_bytes <= chunk_bytes:
            full_req = urllib.request.Request(
                cdn_url,
                headers=_headers_for_url(cdn_url, origin_host=origin_host, hf_token=hf_token),
            )
            with opener.open(full_req, timeout=timeout) as resp, open(part_path, "wb") as out_fh:
                while blk := cast(bytes, resp.read(HF_IO_BLOCK_BYTES)):
                    out_fh.write(blk)
            return _verify_staged_file(part_path, expected_bytes, expected_sha256)

        flags = os.O_CREAT | os.O_RDWR | os.O_TRUNC | getattr(os, "O_BINARY", 0)
        fd = os.open(part_path, flags, 0o644)
        url_lock = threading.Lock()
        write_lock = threading.Lock()
        cdn_state = {"url": cdn_url}
        ranges = [(s, min(s + chunk_bytes - 1, expected_bytes - 1)) for s in range(0, expected_bytes, chunk_bytes)]

        def _refresh_cdn() -> str:
            req = urllib.request.Request(
                url,
                headers=_headers_for_url(url, origin_host=origin_host, hf_token=hf_token, byte_range="bytes=0-0"),
            )
            with opener.open(req, timeout=timeout) as resp:
                if int(getattr(resp, "status", 200)) != 206:
                    raise RuntimeError("Refreshed URL does not support HTTP Range 206")
                _ = resp.read(1)
                refreshed = str(resp.geturl())
            cdn_state["url"] = refreshed
            return refreshed

        def _fetch_segment(start: int, end: int) -> None:
            seg_len = end - start + 1
            for attempt in range(2):
                with url_lock:
                    cur_url = cdn_state["url"]
                req = urllib.request.Request(
                    cur_url,
                    headers=_headers_for_url(
                        cur_url,
                        origin_host=origin_host,
                        hf_token=hf_token,
                        byte_range=f"bytes={start}-{end}",
                    ),
                )
                try:
                    with opener.open(req, timeout=timeout) as resp:
                        if int(getattr(resp, "status", 0)) != 206:
                            raise RuntimeError(f"Expected HTTP 206 for Range {start}-{end}")
                        offset = start
                        copied = 0
                        while blk := cast(bytes, resp.read(HF_IO_BLOCK_BYTES)):
                            _pwrite_all(fd, blk, offset, write_lock)
                            offset += len(blk)
                            copied += len(blk)
                        if copied != seg_len:
                            raise RuntimeError(f"Truncated range {start}-{end}: {copied} != {seg_len}")
                        return
                except urllib.error.HTTPError as exc:
                    with contextlib.suppress(OSError):
                        exc.close()
                    if exc.code in (401, 429) or attempt == 1:
                        raise
                    if exc.code in (403, 410):
                        with url_lock:
                            if cdn_state["url"] == cur_url:
                                _refresh_cdn()
                except (OSError, RuntimeError):
                    if attempt == 1:
                        raise
                    time.sleep(0.5)

        try:
            os.ftruncate(fd, expected_bytes)
            with ThreadPoolExecutor(max_workers=min(streams, len(ranges))) as pool:
                futures = [pool.submit(_fetch_segment, s, e) for s, e in ranges]
                for fut in as_completed(futures):
                    fut.result()
        finally:
            os.close(fd)

        return _verify_staged_file(part_path, expected_bytes, expected_sha256)
    except urllib.error.HTTPError as exc:
        with contextlib.suppress(OSError):
            exc.close()
        with contextlib.suppress(OSError):
            part_path.unlink(missing_ok=True)
        raise
    except BaseException:
        with contextlib.suppress(OSError):
            part_path.unlink(missing_ok=True)
        raise


def copy_from_drive(src: pathlib.Path, part_path: pathlib.Path, expected_bytes: int = 0) -> int:
    """Copy a file from Drive FUSE into `part_path` using large sequential blocks."""
    target_bytes = expected_bytes if expected_bytes > 0 else src.stat().st_size
    part_path.parent.mkdir(parents=True, exist_ok=True)
    if part_path.exists():
        part_path.unlink()
    written = 0
    try:
        with open(src, "rb") as src_fh, open(part_path, "wb") as dst_fh:
            while chunk := src_fh.read(DRIVE_COPY_BUF_BYTES):
                dst_fh.write(chunk)
                written += len(chunk)
        if written != target_bytes:
            raise RuntimeError(f"Drive copy size mismatch for {src.name}: {written} != {target_bytes}")
        return written
    except BaseException:
        with contextlib.suppress(OSError):
            part_path.unlink(missing_ok=True)
        raise


def acquire_lock(lock_path: pathlib.Path) -> int | None:
    """Acquire non-blocking exclusive advisory lock; return fd or None if already held."""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o644)
    if _fcntl is not None:
        try:
            _fcntl.flock(fd, _fcntl.LOCK_EX | _fcntl.LOCK_NB)
        except BlockingIOError:
            os.close(fd)
            return None
        except OSError:
            os.close(fd)
            raise
    return fd


def write_status(status_path: pathlib.Path, data: dict[str, object]) -> None:
    tmp_path = status_path.with_name(f".{status_path.name}.tmp.{os.getpid()}")
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp_path, status_path)


def _expand_all_drive_models(
    drive_models: pathlib.Path,
    planned: list[dict[str, object]],
) -> list[dict[str, object]]:
    out = list(planned)
    seen = {_as_str(item["rel"], "rel") for item in planned}
    extras: list[dict[str, object]] = []
    for src, rel_dir, fn in _iter_drive_models(drive_models):
        rel_posix = (rel_dir / fn).as_posix()
        if rel_posix in seen:
            continue
        extras.append(
            {
                "id": rel_posix,
                "rel": rel_posix,
                "url": "",
                "source": "drive",
                "bytes": src.stat().st_size,
                "sha256": "",
                "tier": 2,
            }
        )
    extras.sort(key=lambda item: (-_as_int(item["bytes"]), _as_str(item["rel"])))
    out.extend(extras)
    return out


class _StagerCoordinator:
    def __init__(
        self,
        *,
        drive_models: pathlib.Path,
        nvme_models: pathlib.Path,
        staging_dir: pathlib.Path,
        status_path: pathlib.Path,
        profile: str,
        stage_source: str,
        hf_token: str,
        counters: dict[str, int],
    ) -> None:
        self.drive_models = drive_models
        self.nvme_models = nvme_models
        self.staging_dir = staging_dir
        self.status_path = status_path
        self.profile = profile
        self.stage_source = stage_source
        self.hf_token = hf_token
        self.counters = counters
        self.lock = threading.Lock()
        self.reserved_bytes = 0

    def flush_status(self, state_name: str, *, elapsed_s: float | None = None) -> None:
        payload: dict[str, object] = {
            "state": state_name,
            "profile": self.profile,
            "source": self.stage_source,
            **self.counters,
        }
        if elapsed_s is not None:
            payload["elapsed_s"] = round(elapsed_s, 1)
        write_status(self.status_path, payload)

    def try_reserve_space(self, needed_bytes: int) -> bool:
        with self.lock:
            free_bytes = shutil.disk_usage(self.staging_dir).free
            if free_bytes - self.reserved_bytes < needed_bytes + MIN_FREE_HEADROOM_BYTES:
                self.counters["skipped_low_disk"] += 1
                self.flush_status("running")
                return False
            self.reserved_bytes += needed_bytes
            return True

    def release_space(self, needed_bytes: int) -> None:
        with self.lock:
            self.reserved_bytes = max(0, self.reserved_bytes - needed_bytes)

    def promote_one(self, item: dict[str, object], channel: str) -> None:
        rel = _as_str(item["rel"], "rel")
        expected_bytes = _as_int(item.get("bytes"), 0)
        expected_sha = str(item.get("sha256", ""))
        url = str(item.get("url", ""))
        src = self.drive_models / rel
        dst = self.nvme_models / rel
        if is_real_nvme_file(dst, expected_bytes):
            return

        needed = expected_bytes if expected_bytes > 0 else (src.stat().st_size if src.is_file() else 0)
        if not self.try_reserve_space(needed):
            print(f"  [SKIP-DISK] {rel} left on Drive symlink (< 8 GiB headroom)", flush=True)
            return

        part_name = f"{hashlib.sha256(rel.encode('utf-8')).hexdigest()[:12]}_{pathlib.Path(rel).name}.part"
        part_path = self.staging_dir / part_name
        used_channel = channel
        try:
            if channel == "hf":
                try:
                    written = download_hf_multistream(
                        url, part_path, expected_bytes, expected_sha, hf_token=self.hf_token
                    )
                except (OSError, RuntimeError) as exc:
                    if not src.is_file():
                        raise
                    print(f"  [FALLBACK] {rel}: HF failed ({exc}); copying from Drive...", flush=True)
                    with self.lock:
                        self.counters["fallback_files"] += 1
                    written = copy_from_drive(src, part_path, expected_bytes)
                    used_channel = "drive"
            else:
                if not src.is_file():
                    raise FileNotFoundError(f"Missing Drive model: {src}")
                written = copy_from_drive(src, part_path, expected_bytes)

            dst.parent.mkdir(parents=True, exist_ok=True)
            os.replace(part_path, dst)
            with self.lock:
                self.counters["promoted_hf" if used_channel == "hf" else "promoted_drive"] += 1
                self.counters["bytes_ready"] += written
                self.flush_status("running")
            print(f"  [{used_channel.upper()}] {rel} ({written / (1024**2):.1f} MB)", flush=True)
        except (OSError, RuntimeError) as exc:
            with contextlib.suppress(OSError):
                part_path.unlink(missing_ok=True)
            with self.lock:
                self.counters["failed_files"] += 1
                self.flush_status("running")
            print(f"  [WARN] Failed staging {rel}: {exc} (kept Drive symlink)", file=sys.stderr, flush=True)
        finally:
            self.release_space(needed)


def stage_models(cfg: dict[str, object], *, skeleton_only: bool = False) -> int:
    drive_models = pathlib.Path(_as_str(cfg["drive_models"], "drive_models"))
    nvme_models = pathlib.Path(_as_str(cfg["nvme_models"], "nvme_models"))
    profile = str(cfg.get("stage_profile", "cunnylite"))
    stage_source = str(cfg.get("stage_source", "auto")).lower()
    raw_items = _as_stage_models(cfg.get("stage_models"))
    hf_token = os.environ.get("HF_TOKEN", "").strip()

    real_initial, link_initial = ensure_symlink_skeleton(drive_models, nvme_models)
    print(
        f"[stager] Symlink skeleton ready: {link_initial} symlink(s), {real_initial} cached NVMe file(s).",
        flush=True,
    )
    if skeleton_only or profile == "none":
        return 0

    lock_path = nvme_models.parent / LOCK_FILENAME
    lock_fd = acquire_lock(lock_path)
    if lock_fd is None:
        print("[stager] Another nvme_stager instance is already active; skipping.", flush=True)
        return 0

    try:
        t0 = time.monotonic()
        plan = _expand_all_drive_models(drive_models, raw_items) if profile == "all" else list(raw_items)
        staging_dir = nvme_models.parent / STAGING_DIR_NAME
        if staging_dir.exists():
            for leftover in staging_dir.glob("*.part"):
                with contextlib.suppress(OSError):
                    leftover.unlink()
        staging_dir.mkdir(parents=True, exist_ok=True)
        status_path = nvme_models.parent / STATUS_FILENAME

        pending: list[dict[str, object]] = []
        cached_count = 0
        cached_bytes = 0
        total_target_bytes = 0
        for item in plan:
            rel = _as_str(item["rel"], "rel")
            expected_bytes = _as_int(item.get("bytes"), 0)
            total_target_bytes += expected_bytes
            dst = nvme_models / rel
            if is_real_nvme_file(dst, expected_bytes):
                cached_count += 1
                cached_bytes += dst.stat().st_size
            else:
                pending.append(item)

        hf_queue: list[dict[str, object]] = []
        drive_queue: list[dict[str, object]] = []
        for item in pending:
            url = str(item.get("url", ""))
            expected_bytes = _as_int(item.get("bytes"), 0)
            use_hf = bool(url) and (
                stage_source == "hf" or (stage_source == "auto" and expected_bytes >= HF_DIRECT_MIN_BYTES)
            )
            if use_hf:
                hf_queue.append(item)
            else:
                drive_queue.append(item)

        counters: dict[str, int] = {
            "total_files": len(plan),
            "cached_files": cached_count,
            "promoted_hf": 0,
            "promoted_drive": 0,
            "fallback_files": 0,
            "skipped_low_disk": 0,
            "failed_files": 0,
            "bytes_ready": cached_bytes,
            "bytes_total": total_target_bytes,
        }
        coord = _StagerCoordinator(
            drive_models=drive_models,
            nvme_models=nvme_models,
            staging_dir=staging_dir,
            status_path=status_path,
            profile=profile,
            stage_source=stage_source,
            hf_token=hf_token,
            counters=counters,
        )

        with coord.lock:
            coord.flush_status("running" if pending else "done", elapsed_s=0.0 if not pending else None)

        if not pending:
            print(f"[stager] Profile '{profile}' already cached on NVMe ({cached_count} files).", flush=True)
            return 0

        def _drain_queue(items: list[dict[str, object]], channel: str, workers: int) -> None:
            if not items:
                return
            with ThreadPoolExecutor(max_workers=min(workers, len(items))) as pool:
                futures = [pool.submit(coord.promote_one, item, channel) for item in items]
                for fut in as_completed(futures):
                    fut.result()

        with ThreadPoolExecutor(max_workers=2) as pool:
            futs = [
                pool.submit(_drain_queue, hf_queue, "hf", HF_FILE_WORKERS),
                pool.submit(_drain_queue, drive_queue, "drive", DRIVE_FILE_WORKERS),
            ]
            for fut in as_completed(futs):
                fut.result()

        elapsed = time.monotonic() - t0
        with coord.lock:
            coord.flush_status("done", elapsed_s=elapsed)
        print(
            f"[stager] Done profile='{profile}': hf={counters['promoted_hf']}, drive={counters['promoted_drive']}, "
            f"cached={counters['cached_files']}, fallback={counters['fallback_files']}, "
            f"low_disk={counters['skipped_low_disk']}, failed={counters['failed_files']}, elapsed={elapsed:.1f}s",
            flush=True,
        )
        return 0
    finally:
        if _fcntl is not None:
            with contextlib.suppress(OSError):
                _fcntl.flock(lock_fd, _fcntl.LOCK_UN)
        with contextlib.suppress(OSError):
            os.close(lock_fd)


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    skeleton_only = False
    if "--skeleton-only" in args:
        skeleton_only = True
        args = [a for a in args if a != "--skeleton-only"]
    if not args:
        print("Usage: nvme_stager.py [--skeleton-only] <config.json>", file=sys.stderr)
        return 2
    decoded: object = json.loads(pathlib.Path(args[0]).read_text(encoding="utf-8"))
    if not isinstance(decoded, dict):
        raise TypeError("Expected mapping JSON config")
    cfg = {str(k): v for k, v in cast(dict[object, object], decoded).items()}
    return stage_models(cfg, skeleton_only=skeleton_only)


if __name__ == "__main__":
    raise SystemExit(main())
