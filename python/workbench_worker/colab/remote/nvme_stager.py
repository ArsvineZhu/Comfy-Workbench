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
from dataclasses import dataclass, field
from http.client import HTTPMessage
from typing import IO, cast
from urllib.parse import urlparse

_fcntl = None if sys.platform == "win32" else __import__("fcntl")
STAGING_DIR_NAME = ".models_nvme_staging"
LOCK_FILENAME = ".nvme_stager.lock"
STATUS_FILENAME = ".nvme_stage_status.json"
TUNING_FILENAME = "workbench_tuning.json"
_GOOGLE_AGENT_UA = (
    "Mozilla/5.0 (compatible; Google-Agent; "
    "+https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"
)
_PWRITE = cast("Callable[[int, bytes | memoryview, int], int] | None", getattr(os, "pwrite", None))


def _req_pos_int(mapping: dict[str, object], *keys: str) -> int:
    for k in keys:
        if isinstance(v := mapping.get(k), int) and not isinstance(v, bool) and v > 0:
            return v
    raise ValueError(f"Missing required positive integer stager parameter ({'/'.join(keys)}).")


def _req_pos_float(mapping: dict[str, object], *keys: str) -> float:
    for k in keys:
        if (
            isinstance(v := mapping.get(k), int | float)
            and not isinstance(v, bool)
            and math.isfinite(f := float(v))
            and f > 0
        ):
            return f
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
        m: dict[str, object] = {}
        raw_tp = cfg.get("tuning_path")
        default_tp = os.environ.get("WORKBENCH_TUNING_PATH", str(work_dir / TUNING_FILENAME))
        tp = pathlib.Path(raw_tp if isinstance(raw_tp, str) and raw_tp else default_tp)
        if tp.is_file() and isinstance(loaded := json.loads(tp.read_text(encoding="utf-8")), dict):
            m.update({str(k): v for k, v in cast("dict[object, object]", loaded).items()})
        if isinstance(inline := cfg.get("tuning"), dict):
            m.update({str(k): v for k, v in cast("dict[object, object]", inline).items()})
        m.update(cfg)
        pairs = (
            ("min_free_headroom_bytes", "minFreeHeadroomBytes"),
            ("hf_direct_min_bytes", "hfDirectMinBytes"),
            ("drive_copy_buf_bytes", "driveCopyBufBytes"),
            ("hf_chunk_bytes", "hfChunkBytes"),
            ("hf_io_block_bytes", "hfIoBlockBytes"),
            ("hf_streams_per_file", "hfStreamsPerFile"),
            ("hf_file_workers", "hfFileWorkers"),
            ("drive_file_workers", "driveFileWorkers"),
        )
        v0, v1, v2, v3, v4, v5, v6, v7 = (_req_pos_int(m, s, c) for s, c in pairs)
        return cls(v0, v1, v2, v3, v4, v5, v6, v7, _req_pos_float(m, "http_timeout_s", "httpTimeoutS"))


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
        ou = urlparse(req.full_url)
        nu = urlparse(newurl)
        if new_req is not None and (ou.scheme.lower(), ou.netloc.lower()) != (nu.scheme.lower(), nu.netloc.lower()):
            for d in (new_req.headers, new_req.unredirected_hdrs):
                for key in [k for k in d if k.lower() == "authorization"]:
                    d.pop(key, None)
        return new_req


def _headers(url: str, *, origin: tuple[str, str], hf_token: str, byte_range: str | None = None) -> dict[str, str]:
    p = urlparse(url)
    out = {"User-Agent": _GOOGLE_AGENT_UA}
    if hf_token and (p.scheme.lower(), p.netloc.lower()) == origin:
        out["Authorization"] = f"Bearer {hf_token}"
    if byte_range:
        out["Range"] = byte_range
    return out


def is_real_nvme_file(dst: pathlib.Path, expected_bytes: int = 0) -> bool:
    return not dst.is_symlink() and dst.is_file() and (expected_bytes <= 0 or dst.stat().st_size == expected_bytes)


def _iter_drive_models(drive_models: pathlib.Path) -> Iterator[tuple[pathlib.Path, pathlib.Path, str]]:
    if drive_models.is_dir():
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
        if not dst.is_symlink() and dst.is_file() and dst.stat().st_size == src.stat().st_size:
            real_count += 1
            continue
        with contextlib.suppress(OSError):
            if not dst.is_symlink() or os.readlink(dst) != str(src):
                dst.unlink(missing_ok=True)
                dst.symlink_to(src)
        link_count += 1
    for cur, _dirs, files in os.walk(nvme_models):
        for fn in files:
            if (p := pathlib.Path(cur) / fn).is_symlink() and not p.exists():
                p.unlink()
    return real_count, link_count


def _pwrite_all(fd: int, data: bytes, offset: int, lock: threading.Lock) -> None:
    view = memoryview(data)
    written = 0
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


def _write_stream_to_path(stream: IO[bytes], part_path: pathlib.Path, io_block_bytes: int) -> None:
    with open(part_path, "wb") as out_fh:
        while blk := stream.read(io_block_bytes):
            out_fh.write(blk)


@dataclass(slots=True)
class _RangeSegmentFetcher:
    opener: urllib.request.OpenerDirector
    url: str
    origin: tuple[str, str]
    hf_token: str
    timeout: float
    io_block_bytes: int
    fd: int
    cdn_url: str
    url_lock: threading.Lock = field(default_factory=threading.Lock)
    write_lock: threading.Lock = field(default_factory=threading.Lock)

    def refresh_cdn(self) -> None:
        r_req = urllib.request.Request(
            self.url, headers=_headers(self.url, origin=self.origin, hf_token=self.hf_token, byte_range="bytes=0-0")
        )
        with self.opener.open(r_req, timeout=self.timeout) as resp:
            if int(getattr(resp, "status", 200)) != 206:
                raise RuntimeError("Refreshed URL does not support HTTP Range 206")
            _ = resp.read(1)
            self.cdn_url = str(resp.geturl())

    def fetch_segment(self, start: int, end: int) -> None:
        seg_len = end - start + 1
        for attempt in range(2):
            with self.url_lock:
                cur_url = self.cdn_url
            hdrs = _headers(cur_url, origin=self.origin, hf_token=self.hf_token, byte_range=f"bytes={start}-{end}")
            try:
                with self.opener.open(urllib.request.Request(cur_url, headers=hdrs), timeout=self.timeout) as resp:
                    if int(getattr(resp, "status", 0)) != 206:
                        raise RuntimeError(f"Expected HTTP 206 for Range {start}-{end}")
                    copied = 0
                    while blk := cast("bytes", resp.read(self.io_block_bytes)):
                        _pwrite_all(self.fd, blk, start + copied, self.write_lock)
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
                    with self.url_lock:
                        if self.cdn_url == cur_url:
                            self.refresh_cdn()
            except (OSError, RuntimeError):
                if attempt == 1:
                    raise
                time.sleep(0.5)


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
    po = urlparse(url)
    origin = (po.scheme.lower(), po.netloc.lower())
    part_path.parent.mkdir(parents=True, exist_ok=True)
    part_path.unlink(missing_ok=True)
    try:
        probe = urllib.request.Request(
            url, headers=_headers(url, origin=origin, hf_token=hf_token, byte_range="bytes=0-0")
        )
        with opener.open(probe, timeout=timeout) as pr:
            cdn_url = str(pr.geturl())
            if int(getattr(pr, "status", 200)) != 206:
                _write_stream_to_path(cast("IO[bytes]", pr), part_path, io_block_bytes)
                return _verify_staged_file(part_path, expected_bytes, expected_sha256)
            _ = pr.read(1)
        if expected_bytes <= 0 or streams <= 1 or expected_bytes <= chunk_bytes:
            req = urllib.request.Request(cdn_url, headers=_headers(cdn_url, origin=origin, hf_token=hf_token))
            with opener.open(req, timeout=timeout) as resp:
                _write_stream_to_path(cast("IO[bytes]", resp), part_path, io_block_bytes)
            return _verify_staged_file(part_path, expected_bytes, expected_sha256)
        fd = os.open(part_path, os.O_CREAT | os.O_RDWR | os.O_TRUNC | getattr(os, "O_BINARY", 0), 0o644)
        fetcher = _RangeSegmentFetcher(opener, url, origin, hf_token, timeout, io_block_bytes, fd, cdn_url)
        ranges = [(s, min(s + chunk_bytes - 1, expected_bytes - 1)) for s in range(0, expected_bytes, chunk_bytes)]
        try:
            os.ftruncate(fd, expected_bytes)
            with ThreadPoolExecutor(max_workers=min(streams, len(ranges))) as pool:
                for fut in as_completed([pool.submit(fetcher.fetch_segment, s, e) for s, e in ranges]):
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
    target = expected_bytes if expected_bytes > 0 else src.stat().st_size
    written = 0
    part_path.parent.mkdir(parents=True, exist_ok=True)
    part_path.unlink(missing_ok=True)
    try:
        with open(src, "rb") as sf, open(part_path, "wb") as df:
            while chunk := sf.read(copy_buf_bytes):
                df.write(chunk)
                written += len(chunk)
        if written != target:
            raise RuntimeError(f"Drive copy size mismatch for {src.name}: {written} != {target}")
        return written
    except BaseException:
        with contextlib.suppress(OSError):
            part_path.unlink(missing_ok=True)
        raise


def acquire_lock(lock_path: pathlib.Path) -> int | None:
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o644)
    try:
        if _fcntl is not None:
            _fcntl.flock(fd, _fcntl.LOCK_EX | _fcntl.LOCK_NB)
        return fd
    except BlockingIOError:
        os.close(fd)
        return None
    except OSError:
        os.close(fd)
        raise


def write_status(status_path: pathlib.Path, data: dict[str, object]) -> None:
    tmp_path = status_path.with_name(f".{status_path.name}.tmp.{os.getpid()}")
    tmp_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp_path, status_path)


def _expand_drive_models(
    drive_models: pathlib.Path, planned: list[dict[str, object]], *, subdirs: tuple[str, ...] | None = None
) -> list[dict[str, object]]:
    seen = {_safe_rel(_as_str(it["rel"], "rel")) for it in planned}
    extras: list[dict[str, object]] = []
    for src, rd, fn in _iter_drive_models(drive_models):
        rel_p = (rd / fn).as_posix()
        if (subdirs is None or (rd.parts and rd.parts[0] in subdirs)) and rel_p not in seen:
            extras.append(
                {
                    "id": rel_p,
                    "rel": rel_p,
                    "url": "",
                    "source": "drive",
                    "bytes": src.stat().st_size,
                    "sha256": "",
                    "tier": 2,
                }
            )
    extras.sort(key=lambda it: (-_as_int(it["bytes"]), _as_str(it["rel"])))
    return [*planned, *extras]


@dataclass(slots=True)
class _StagerCoordinator:
    drive_models: pathlib.Path
    nvme_models: pathlib.Path
    staging_dir: pathlib.Path
    status_path: pathlib.Path
    profile: str
    stage_source: str
    hf_token: str
    tuning: StagerTuning
    counters: dict[str, int]
    lock: threading.Lock = field(default_factory=threading.Lock)
    reserved_bytes: int = 0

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
            if (
                shutil.disk_usage(self.staging_dir).free - self.reserved_bytes
                < needed_bytes + self.tuning.min_free_headroom_bytes
            ):
                self.counters["skipped_low_disk"] += 1
                self.flush_status("running")
                return False
            self.reserved_bytes += needed_bytes
            return True

    def release_space(self, needed_bytes: int) -> None:
        with self.lock:
            self.reserved_bytes = max(0, self.reserved_bytes - needed_bytes)

    def promote_one(self, item: dict[str, object], channel: str) -> None:
        rel = _safe_rel(_as_str(item["rel"], "rel"))
        exp = _as_int(item.get("bytes"), 0)
        src = self.drive_models / rel
        dst = self.nvme_models / rel
        if is_real_nvme_file(dst, exp):
            return
        needed = exp if exp > 0 else (src.stat().st_size if src.is_file() else 0)
        if not self.try_reserve_space(needed):
            return
        part_path = (
            self.staging_dir / f"{hashlib.sha256(rel.encode('utf-8')).hexdigest()[:12]}_{pathlib.Path(rel).name}.part"
        )
        used = channel
        t = self.tuning
        try:
            if channel == "hf":
                try:
                    written = download_hf_multistream(
                        str(item.get("url", "")),
                        part_path,
                        exp,
                        str(item.get("sha256", "")),
                        streams=t.hf_streams_per_file,
                        chunk_bytes=t.hf_chunk_bytes,
                        io_block_bytes=t.hf_io_block_bytes,
                        timeout=t.http_timeout_s,
                        hf_token=self.hf_token,
                    )
                except (OSError, RuntimeError):
                    if not src.is_file():
                        raise
                    with self.lock:
                        self.counters["fallback_files"] += 1
                    written = copy_from_drive(src, part_path, copy_buf_bytes=t.drive_copy_buf_bytes, expected_bytes=exp)
                    used = "drive"
            else:
                if not src.is_file():
                    raise FileNotFoundError(f"Missing Drive model: {src}")
                written = copy_from_drive(src, part_path, copy_buf_bytes=t.drive_copy_buf_bytes, expected_bytes=exp)
            dst.parent.mkdir(parents=True, exist_ok=True)
            os.replace(part_path, dst)
            with self.lock:
                self.counters["promoted_hf" if used == "hf" else "promoted_drive"] += 1
                self.counters["bytes_ready"] += written
                self.flush_status("running")
        except (OSError, RuntimeError) as exc:
            with contextlib.suppress(OSError):
                part_path.unlink(missing_ok=True)
            with self.lock:
                self.counters["failed_files"] += 1
                self.flush_status("running")
            print(f"  [WARN] Failed staging {rel}: {exc}", file=sys.stderr, flush=True)
        finally:
            self.release_space(needed)


def stage_models(cfg: dict[str, object], *, skeleton_only: bool = False) -> int:
    drive_models = pathlib.Path(_as_str(cfg["drive_models"], "drive_models"))
    nvme_models = pathlib.Path(_as_str(cfg["nvme_models"], "nvme_models"))
    profile = str(cfg.get("stage_profile", "none"))
    stage_source = str(cfg.get("stage_source", "auto")).lower()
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
    ensure_symlink_skeleton(drive_models, nvme_models)
    if skeleton_only:
        return 0
    plan = (
        _expand_drive_models(drive_models, raw_items)
        if profile == "all"
        else (
            _expand_drive_models(drive_models, raw_items, subdirs=("loras",))
            if cfg.get("stage_drive_loras")
            else list(raw_items)
        )
    )
    if not plan:
        return 0
    tuning = StagerTuning.from_config(cfg, nvme_models.parent)
    if (lock_fd := acquire_lock(nvme_models.parent / LOCK_FILENAME)) is None:
        return 0
    try:
        t0 = time.monotonic()
        staging_dir = nvme_models.parent / STAGING_DIR_NAME
        staging_dir.mkdir(parents=True, exist_ok=True)
        for lo in staging_dir.glob("*.part"):
            with contextlib.suppress(OSError):
                lo.unlink()
        pending: list[dict[str, object]] = []
        cached_count = cached_bytes = total_bytes = 0
        for item in plan:
            exp = _as_int(item.get("bytes"), 0)
            total_bytes += exp
            if is_real_nvme_file(dst := nvme_models / _safe_rel(_as_str(item["rel"], "rel")), exp):
                cached_count = cached_count + 1
                cached_bytes = cached_bytes + dst.stat().st_size
            else:
                pending.append(item)
        hf_q = [
            it
            for it in pending
            if str(it.get("url", ""))
            and (
                stage_source == "hf"
                or (
                    stage_source == "auto"
                    and (
                        _as_int(it.get("bytes"), 0) >= tuning.hf_direct_min_bytes
                        or not (drive_models / _safe_rel(_as_str(it["rel"], "rel"))).is_file()
                    )
                )
            )
        ]
        hf_rels = {_as_str(it["rel"]) for it in hf_q}
        dr_q = [it for it in pending if _as_str(it["rel"]) not in hf_rels]
        counters = {
            "total_files": len(plan),
            "cached_files": cached_count,
            "promoted_hf": 0,
            "promoted_drive": 0,
            "fallback_files": 0,
            "skipped_low_disk": 0,
            "failed_files": 0,
            "bytes_ready": cached_bytes,
            "bytes_total": total_bytes,
        }
        coord = _StagerCoordinator(
            drive_models,
            nvme_models,
            staging_dir,
            nvme_models.parent / STATUS_FILENAME,
            profile,
            stage_source,
            os.environ.get("HF_TOKEN", "").strip(),
            tuning,
            counters,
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
                pool.submit(_drain, hf_q, "hf", tuning.hf_file_workers),
                pool.submit(_drain, dr_q, "drive", tuning.drive_file_workers),
            ]
            for fut in as_completed(futs):
                fut.result()
        with coord.lock:
            coord.flush_status("done", elapsed_s=time.monotonic() - t0)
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
    if not (args := [a for a in args if a != "--skeleton-only"]):
        return 2
    if not isinstance(decoded := json.loads(pathlib.Path(args[0]).read_text(encoding="utf-8")), dict):
        raise TypeError("Expected mapping JSON config")
    return stage_models(
        {str(k): v for k, v in cast("dict[object, object]", decoded).items()}, skeleton_only=skeleton_only
    )


if __name__ == "__main__":
    raise SystemExit(main())
