"""Remote script: instant per-file symlink skeleton + dual-pipe HF/Drive NVMe promotion."""

from __future__ import annotations

import contextlib
import hashlib
import json
import math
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
from dataclasses import dataclass
from http.client import HTTPMessage
from typing import IO, cast
from urllib.parse import urlparse

_fcntl = None if sys.platform == "win32" else __import__("fcntl")

STAGING_DIR_NAME = ".models_nvme_staging"
LOCK_FILENAME = ".nvme_stager.lock"
STATUS_FILENAME = ".nvme_stage_status.json"
TUNING_FILENAME = "workbench_tuning.json"
_GOOGLE_AGENT_UA = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"
_PWRITE = cast("Callable[[int, bytes | memoryview, int], int] | None", getattr(os, "pwrite", None))


def _req_pos_int(mapping: dict[str, object], *keys: str) -> int:
    for key in keys:
        val = mapping.get(key)
        if isinstance(val, int) and not isinstance(val, bool) and val > 0:
            return val
    raise ValueError(f"Missing required positive integer stager parameter ({'/'.join(keys)}).")


def _req_pos_float(mapping: dict[str, object], *keys: str) -> float:
    for key in keys:
        val = mapping.get(key)
        if isinstance(val, int | float) and not isinstance(val, bool) and math.isfinite(float(val)) and float(val) > 0:
            return float(val)
    raise ValueError(f"Missing required positive numeric stager parameter ({'/'.join(keys)}).")


@dataclass(frozen=True, slots=True)
class StagerTuning:
    min_free_headroom_bytes: int
    hf_direct_min_bytes: int
    drive_copy_buf_bytes: int
    hf_chunk_bytes: int
    hf_io_block_bytes: int
    hf_streams_per_file: int
    hf_file_workers: int
    drive_file_workers: int
    http_timeout_s: float

    @classmethod
    def from_config(cls, cfg: dict[str, object], work_dir: pathlib.Path) -> StagerTuning:
        merged: dict[str, object] = {}
        raw_tp = cfg.get("tuning_path")
        default_tp = os.environ.get("WORKBENCH_TUNING_PATH", str(work_dir / TUNING_FILENAME))
        tuning_path = pathlib.Path(raw_tp if isinstance(raw_tp, str) and raw_tp else default_tp)
        if tuning_path.is_file() and isinstance(loaded := json.loads(tuning_path.read_text(encoding="utf-8")), dict):
            merged.update({str(k): v for k, v in cast("dict[object, object]", loaded).items()})
        if isinstance(inline := cfg.get("tuning"), dict):
            merged.update({str(k): v for k, v in cast("dict[object, object]", inline).items()})
        merged.update(cfg)
        return cls(
            min_free_headroom_bytes=_req_pos_int(merged, "min_free_headroom_bytes", "minFreeHeadroomBytes"),
            hf_direct_min_bytes=_req_pos_int(merged, "hf_direct_min_bytes", "hfDirectMinBytes"),
            drive_copy_buf_bytes=_req_pos_int(merged, "drive_copy_buf_bytes", "driveCopyBufBytes"),
            hf_chunk_bytes=_req_pos_int(merged, "hf_chunk_bytes", "hfChunkBytes"),
            hf_io_block_bytes=_req_pos_int(merged, "hf_io_block_bytes", "hfIoBlockBytes"),
            hf_streams_per_file=_req_pos_int(merged, "hf_streams_per_file", "hfStreamsPerFile"),
            hf_file_workers=_req_pos_int(merged, "hf_file_workers", "hfFileWorkers"),
            drive_file_workers=_req_pos_int(merged, "drive_file_workers", "driveFileWorkers"),
            http_timeout_s=_req_pos_float(merged, "http_timeout_s", "httpTimeoutS"),
        )


def _as_str(val: object, ctx: str = "value") -> str:
    if not isinstance(val, str):
        raise TypeError(f"Expected string for {ctx}")
    return val


def _safe_rel(raw: str, ctx: str = "rel") -> str:
    clean = raw.strip()
    if not clean or clean.startswith("/") or "\\" in clean or any(p in {"", ".", ".."} for p in clean.split("/")):
        raise ValueError(f"Invalid relative model path for {ctx}: '{raw}'")
    return clean


def _as_int(val: object, default: int = 0) -> int:
    return val if isinstance(val, int) and not isinstance(val, bool) else default


class _NoAuthCrossHostRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(
        self, req: urllib.request.Request, fp: IO[bytes], code: int, msg: str, headers: HTTPMessage, newurl: str
    ) -> urllib.request.Request | None:
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        old_u, new_u = urlparse(req.full_url), urlparse(newurl)
        if new_req is not None and (old_u.scheme.lower(), old_u.netloc.lower()) != (
            new_u.scheme.lower(),
            new_u.netloc.lower(),
        ):
            for hdr_dict in (new_req.headers, new_req.unredirected_hdrs):
                for key in [k for k in hdr_dict if k.lower() == "authorization"]:
                    hdr_dict.pop(key, None)
        return new_req


def _headers(url: str, *, origin: tuple[str, str], hf_token: str, byte_range: str | None = None) -> dict[str, str]:
    headers = {"User-Agent": _GOOGLE_AGENT_UA}
    parsed = urlparse(url)
    if hf_token and (parsed.scheme.lower(), parsed.netloc.lower()) == origin:
        headers["Authorization"] = f"Bearer {hf_token}"
    if byte_range:
        headers["Range"] = byte_range
    return headers


def is_real_nvme_file(dst: pathlib.Path, expected_bytes: int = 0) -> bool:
    return not dst.is_symlink() and dst.is_file() and (expected_bytes <= 0 or dst.stat().st_size == expected_bytes)


def _iter_drive_models(drive_models: pathlib.Path) -> Iterator[tuple[pathlib.Path, pathlib.Path, str]]:
    if not drive_models.is_dir():
        return
    for cur, _dirs, files in os.walk(drive_models):
        cur_p = pathlib.Path(cur)
        rel_dir = cur_p.relative_to(drive_models)
        for fn in files:
            if not fn.startswith("put_") and not fn.endswith(".part"):
                yield cur_p / fn, rel_dir, fn


def ensure_symlink_skeleton(drive_models: pathlib.Path, nvme_models: pathlib.Path) -> tuple[int, int]:
    if nvme_models.is_symlink():
        nvme_models.unlink()
    nvme_models.mkdir(parents=True, exist_ok=True)
    real_count = link_count = 0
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
        elif dst.is_file() and dst.stat().st_size == src.stat().st_size:
            real_count += 1
        else:
            if dst.is_file():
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
    view, written = memoryview(data), 0
    if _PWRITE is not None:
        while written < len(view):
            if (n := _PWRITE(fd, view[written:], offset + written)) <= 0:
                raise OSError("Short pwrite while staging model")
            written += n
        return
    with lock:
        os.lseek(fd, offset, os.SEEK_SET)
        while written < len(view):
            if (n := os.write(fd, view[written:])) <= 0:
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
    streams: int,
    chunk_bytes: int,
    io_block_bytes: int,
    timeout: float,
    hf_token: str = "",
) -> int:
    opener = urllib.request.build_opener(_NoAuthCrossHostRedirectHandler())
    parsed_origin = urlparse(url)
    origin = (parsed_origin.scheme.lower(), parsed_origin.netloc.lower())
    part_path.parent.mkdir(parents=True, exist_ok=True)
    part_path.unlink(missing_ok=True)
    try:
        probe = urllib.request.Request(
            url, headers=_headers(url, origin=origin, hf_token=hf_token, byte_range="bytes=0-0")
        )
        with opener.open(probe, timeout=timeout) as probe_resp:
            status = int(getattr(probe_resp, "status", 200))
            cdn_url = str(probe_resp.geturl())
            if status != 206:
                with open(part_path, "wb") as out_fh:
                    while blk := cast("bytes", probe_resp.read(io_block_bytes)):
                        out_fh.write(blk)
                return _verify_staged_file(part_path, expected_bytes, expected_sha256)
            _ = probe_resp.read(1)
        if expected_bytes <= 0 or streams <= 1 or expected_bytes <= chunk_bytes:
            req = urllib.request.Request(cdn_url, headers=_headers(cdn_url, origin=origin, hf_token=hf_token))
            with opener.open(req, timeout=timeout) as resp, open(part_path, "wb") as out_fh:
                while blk := cast("bytes", resp.read(io_block_bytes)):
                    out_fh.write(blk)
            return _verify_staged_file(part_path, expected_bytes, expected_sha256)

        fd = os.open(part_path, os.O_CREAT | os.O_RDWR | os.O_TRUNC | getattr(os, "O_BINARY", 0), 0o644)
        url_lock, write_lock, cdn_state = threading.Lock(), threading.Lock(), {"url": cdn_url}
        ranges = [(s, min(s + chunk_bytes - 1, expected_bytes - 1)) for s in range(0, expected_bytes, chunk_bytes)]

        def _refresh_cdn() -> None:
            r_req = urllib.request.Request(
                url, headers=_headers(url, origin=origin, hf_token=hf_token, byte_range="bytes=0-0")
            )
            with opener.open(r_req, timeout=timeout) as resp:
                if int(getattr(resp, "status", 200)) != 206:
                    raise RuntimeError("Refreshed URL does not support HTTP Range 206")
                _ = resp.read(1)
                cdn_state["url"] = str(resp.geturl())

        def _fetch_segment(start: int, end: int) -> None:
            seg_len = end - start + 1
            for attempt in range(2):
                with url_lock:
                    cur_url = cdn_state["url"]
                hdrs = _headers(cur_url, origin=origin, hf_token=hf_token, byte_range=f"bytes={start}-{end}")
                try:
                    with opener.open(urllib.request.Request(cur_url, headers=hdrs), timeout=timeout) as resp:
                        if int(getattr(resp, "status", 0)) != 206:
                            raise RuntimeError(f"Expected HTTP 206 for Range {start}-{end}")
                        offset, copied = start, 0
                        while blk := cast("bytes", resp.read(io_block_bytes)):
                            _pwrite_all(fd, blk, offset, write_lock)
                            offset, copied = offset + len(blk), copied + len(blk)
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
                for fut in as_completed([pool.submit(_fetch_segment, s, e) for s, e in ranges]):
                    fut.result()
        finally:
            os.close(fd)
        return _verify_staged_file(part_path, expected_bytes, expected_sha256)
    except BaseException as exc:
        if isinstance(exc, urllib.error.HTTPError):
            with contextlib.suppress(OSError):
                exc.close()
        with contextlib.suppress(OSError):
            part_path.unlink(missing_ok=True)
        raise


def copy_from_drive(src: pathlib.Path, part_path: pathlib.Path, *, copy_buf_bytes: int, expected_bytes: int = 0) -> int:
    target_bytes = expected_bytes if expected_bytes > 0 else src.stat().st_size
    part_path.parent.mkdir(parents=True, exist_ok=True)
    part_path.unlink(missing_ok=True)
    written = 0
    try:
        with open(src, "rb") as src_fh, open(part_path, "wb") as dst_fh:
            while chunk := src_fh.read(copy_buf_bytes):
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


def _expand_drive_models(
    drive_models: pathlib.Path, planned: list[dict[str, object]], *, subdirs: tuple[str, ...] | None = None
) -> list[dict[str, object]]:
    seen = {_safe_rel(_as_str(item["rel"], "rel")) for item in planned}
    extras: list[dict[str, object]] = [
        {
            "id": (rel_dir / fn).as_posix(),
            "rel": (rel_dir / fn).as_posix(),
            "url": "",
            "source": "drive",
            "bytes": src.stat().st_size,
            "sha256": "",
            "tier": 2,
        }
        for src, rel_dir, fn in _iter_drive_models(drive_models)
        if (subdirs is None or (rel_dir.parts and rel_dir.parts[0] in subdirs))
        and (rel_dir / fn).as_posix() not in seen
    ]
    extras.sort(key=lambda item: (-_as_int(item["bytes"]), _as_str(item["rel"])))
    return [*planned, *extras]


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
        tuning: StagerTuning,
        counters: dict[str, int],
    ) -> None:
        self.drive_models, self.nvme_models = drive_models, nvme_models
        self.staging_dir, self.status_path = staging_dir, status_path
        self.profile, self.stage_source, self.hf_token = profile, stage_source, hf_token
        self.tuning, self.counters = tuning, counters
        self.lock, self.reserved_bytes = threading.Lock(), 0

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
            free_avail = shutil.disk_usage(self.staging_dir).free - self.reserved_bytes
            if free_avail < needed_bytes + self.tuning.min_free_headroom_bytes:
                self.counters["skipped_low_disk"] += 1
                self.flush_status("running")
                return False
            self.reserved_bytes += needed_bytes
            return True

    def release_space(self, needed_bytes: int) -> None:
        with self.lock:
            self.reserved_bytes = max(0, self.reserved_bytes - needed_bytes)

    def promote_one(self, item: dict[str, object], channel: str) -> None:
        rel, expected_bytes = _safe_rel(_as_str(item["rel"], "rel")), _as_int(item.get("bytes"), 0)
        src, dst = self.drive_models / rel, self.nvme_models / rel
        if is_real_nvme_file(dst, expected_bytes):
            return
        needed = expected_bytes if expected_bytes > 0 else (src.stat().st_size if src.is_file() else 0)
        if not self.try_reserve_space(needed):
            print(f"  [SKIP-DISK] {rel} left on Drive symlink", flush=True)
            return
        digest = hashlib.sha256(rel.encode("utf-8")).hexdigest()[:12]
        part_path = self.staging_dir / f"{digest}_{pathlib.Path(rel).name}.part"
        used_channel = channel
        try:
            if channel == "hf":
                try:
                    written = download_hf_multistream(
                        str(item.get("url", "")),
                        part_path,
                        expected_bytes,
                        str(item.get("sha256", "")),
                        streams=self.tuning.hf_streams_per_file,
                        chunk_bytes=self.tuning.hf_chunk_bytes,
                        io_block_bytes=self.tuning.hf_io_block_bytes,
                        timeout=self.tuning.http_timeout_s,
                        hf_token=self.hf_token,
                    )
                except (OSError, RuntimeError) as exc:
                    if not src.is_file():
                        raise
                    print(f"  [FALLBACK] {rel}: HF failed ({exc}); copying from Drive...", flush=True)
                    with self.lock:
                        self.counters["fallback_files"] += 1
                    written = copy_from_drive(
                        src, part_path, copy_buf_bytes=self.tuning.drive_copy_buf_bytes, expected_bytes=expected_bytes
                    )
                    used_channel = "drive"
            else:
                if not src.is_file():
                    raise FileNotFoundError(f"Missing Drive model: {src}")
                written = copy_from_drive(
                    src, part_path, copy_buf_bytes=self.tuning.drive_copy_buf_bytes, expected_bytes=expected_bytes
                )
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
    profile, stage_source = str(cfg.get("stage_profile", "none")), str(cfg.get("stage_source", "auto")).lower()
    raw_val = cfg.get("stage_models")
    raw_items = (
        [
            {str(k): v for k, v in cast("dict[object, object]", x).items()}
            for x in cast("list[object]", raw_val)
            if isinstance(x, dict)
        ]
        if isinstance(raw_val, list)
        else []
    )
    for item in raw_items:
        item["rel"] = _safe_rel(_as_str(item["rel"], "rel"))
    real_initial, link_initial = ensure_symlink_skeleton(drive_models, nvme_models)
    print(f"[stager] Symlink skeleton: {link_initial} symlink(s), {real_initial} cached NVMe file(s).", flush=True)
    if skeleton_only:
        return 0
    if profile == "all":
        plan = _expand_drive_models(drive_models, raw_items)
    elif bool(cfg.get("stage_drive_loras", False)):
        plan = _expand_drive_models(drive_models, raw_items, subdirs=("loras",))
    else:
        plan = list(raw_items)
    if not plan:
        return 0

    tuning = StagerTuning.from_config(cfg, nvme_models.parent)
    lock_fd = acquire_lock(nvme_models.parent / LOCK_FILENAME)
    if lock_fd is None:
        print("[stager] Another nvme_stager instance is already active; skipping.", flush=True)
        return 0
    try:
        t0, staging_dir = time.monotonic(), nvme_models.parent / STAGING_DIR_NAME
        staging_dir.mkdir(parents=True, exist_ok=True)
        for leftover in staging_dir.glob("*.part"):
            with contextlib.suppress(OSError):
                leftover.unlink()
        pending: list[dict[str, object]] = []
        cached_count = cached_bytes = total_target_bytes = 0
        for item in plan:
            expected_bytes = _as_int(item.get("bytes"), 0)
            total_target_bytes += expected_bytes
            dst = nvme_models / _safe_rel(_as_str(item["rel"], "rel"))
            if is_real_nvme_file(dst, expected_bytes):
                cached_count, cached_bytes = cached_count + 1, cached_bytes + dst.stat().st_size
            else:
                pending.append(item)

        hf_queue = [
            it
            for it in pending
            if str(it.get("url", ""))
            and (
                stage_source == "hf"
                or (stage_source == "auto" and _as_int(it.get("bytes"), 0) >= tuning.hf_direct_min_bytes)
            )
        ]
        hf_rels = {_as_str(it["rel"]) for it in hf_queue}
        drive_queue = [it for it in pending if _as_str(it["rel"]) not in hf_rels]
        counters = {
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
            status_path=nvme_models.parent / STATUS_FILENAME,
            profile=profile,
            stage_source=stage_source,
            hf_token=os.environ.get("HF_TOKEN", "").strip(),
            tuning=tuning,
            counters=counters,
        )
        with coord.lock:
            coord.flush_status("running" if pending else "done", elapsed_s=0.0 if not pending else None)
        if not pending:
            return 0

        def _drain(items: list[dict[str, object]], ch: str, workers: int) -> None:
            if items:
                with ThreadPoolExecutor(max_workers=min(workers, len(items))) as pool:
                    for fut in as_completed([pool.submit(coord.promote_one, it, ch) for it in items]):
                        fut.result()

        with ThreadPoolExecutor(max_workers=2) as pool:
            futs = [
                pool.submit(_drain, hf_queue, "hf", tuning.hf_file_workers),
                pool.submit(_drain, drive_queue, "drive", tuning.drive_file_workers),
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
    skeleton_only = "--skeleton-only" in args
    args = [a for a in args if a != "--skeleton-only"]
    if not args:
        print("Usage: nvme_stager.py [--skeleton-only] <config.json>", file=sys.stderr)
        return 2
    decoded: object = json.loads(pathlib.Path(args[0]).read_text(encoding="utf-8"))
    if not isinstance(decoded, dict):
        raise TypeError("Expected mapping JSON config")
    cfg = {str(k): v for k, v in cast("dict[object, object]", decoded).items()}
    return stage_models(cfg, skeleton_only=skeleton_only)


if __name__ == "__main__":
    raise SystemExit(main())
