from __future__ import annotations

import base64
import hashlib
import json
import os
import pathlib
import shutil
import sys
import urllib.request
from http.client import HTTPMessage
from typing import IO, cast
from urllib.parse import urlparse

_CFG_B64 = ""
_DEFAULT_DRIVE_SUBDIRS = ("input", "output", "workflows", "local_custom_nodes")
_GOOGLE_AGENT_UA = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"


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


def _load_cfg() -> dict[str, object]:
    if not _CFG_B64:
        raise RuntimeError("Missing injected _CFG_B64")
    if not isinstance(decoded := json.loads(base64.b64decode(_CFG_B64).decode("utf-8")), dict):
        raise TypeError("Expected mapping payload")
    return {str(k): v for k, v in cast("dict[object, object]", decoded).items()}


def _as_str(val: object, ctx: str = "value") -> str:
    if not isinstance(val, str):
        raise TypeError(f"Expected string for {ctx}")
    return val


def _safe_rel(raw: str, ctx: str = "path", *, single_segment: bool = False) -> str:
    clean = raw.strip()
    if not clean or clean.startswith("/") or "\\" in clean or any(p in {"", ".", ".."} for p in clean.split("/")):
        raise ValueError(f"Invalid {ctx}: '{raw}'")
    if single_segment and "/" in clean:
        raise ValueError(f"Expected single filename for {ctx}: '{raw}'")
    return clean


def _as_int(val: object, ctx: str = "value") -> int:
    if isinstance(val, bool) or not isinstance(val, int):
        raise TypeError(f"Expected int for {ctx}")
    return val


def _as_str_list(val: object) -> list[str]:
    return [str(x) for x in cast("list[object]", val)] if isinstance(val, list) else []


def sha256_file(path: pathlib.Path) -> str:
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest().lower()


def main() -> int:
    cfg = _load_cfg()
    drive_root = pathlib.Path(_as_str(cfg["drive_root"], "drive_root"))
    tmp_dir = pathlib.Path(_as_str(cfg.get("tmp_dir", "/content/_hf_tmp"), "tmp_dir"))
    verify_sha = bool(cfg.get("verify_existing_sha256", False)) or os.environ.get("VERIFY_EXISTING_SHA256", "0") == "1"
    raw_m = cfg.get("hf_models")
    hf_models = (
        [
            {str(k): v for k, v in cast("dict[object, object]", it).items()}
            for it in cast("list[object]", raw_m)
            if isinstance(it, dict)
        ]
        if isinstance(raw_m, list)
        else []
    )
    if not drive_root.exists():
        print(f"Google Drive not mounted at {drive_root} — run colab drivemount first", file=sys.stderr)
        return 1
    subdirs = _as_str_list(cfg.get("drive_subdirs")) or list(
        dict.fromkeys([*(_as_str(m["dest"], "dest") for m in hf_models), *_DEFAULT_DRIVE_SUBDIRS])
    )
    for sub in subdirs:
        (drive_root / _safe_rel(sub, "drive_subdir")).mkdir(parents=True, exist_ok=True)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    tok = os.environ.get("HF_TOKEN", "").strip()
    headers = {"User-Agent": _GOOGLE_AGENT_UA, **({"Authorization": f"Bearer {tok}"} if tok else {})}
    opener = urllib.request.build_opener(_NoAuthCrossHostRedirectHandler())
    for it in hf_models:
        iid = _as_str(it["id"], "id")
        dest_rel = _safe_rel(_as_str(it["dest"], "dest"), "dest")
        save_as = _safe_rel(_as_str(it["save_as"], "save_as"), "save_as", single_segment=True)
        url = _as_str(it["url"], "url")
        exp_b = _as_int(it["bytes"], "bytes")
        exp_sha = _as_str(it["sha256"], "sha256").lower()
        dest_p = drive_root / dest_rel / save_as
        dest_p.parent.mkdir(parents=True, exist_ok=True)
        if dest_p.exists() and dest_p.stat().st_size == exp_b:
            if not verify_sha:
                print(f"[SKIP] {dest_rel}/{save_as} ({exp_b / (1024**2):.2f} MB)", flush=True)
                continue
            if (act_sha := sha256_file(dest_p)) == exp_sha:
                print(f"[OK]   {dest_rel}/{save_as} (SHA256 verified)", flush=True)
                continue
            print(f"[REDO] {save_as} SHA256 mismatch: {act_sha} != {exp_sha}", flush=True)
        part_p = tmp_dir / f"{save_as}.part"
        tmp_d = dest_p.with_name(f"{dest_p.name}.part")
        part_p.unlink(missing_ok=True)
        print(f"[DOWN] {save_as} ({exp_b / (1024**2):.2f} MB) <- {url}", flush=True)
        h = hashlib.sha256()
        written = 0
        next_pct = 10
        try:
            with opener.open(urllib.request.Request(url, headers=headers), timeout=60) as resp, open(part_p, "wb") as f:
                total = int(cl) if (cl := resp.headers.get("Content-Length")) else exp_b
                while chunk := resp.read(1024 * 1024):
                    if isinstance(chunk, bytes | bytearray):
                        f.write(chunk)
                        h.update(chunk)
                        written += len(chunk)
                        while int(written * 100 / max(total, 1)) >= next_pct and next_pct <= 100:
                            mb_w = written / (1024**2)
                            mb_t = total / (1024**2)
                            print(f"  [{iid}] {next_pct:3d}% ({mb_w:.1f}/{mb_t:.1f} MB)", flush=True)
                            next_pct += 10
            if written != exp_b or h.hexdigest().lower() != exp_sha:
                raise RuntimeError(f"Integrity mismatch for {save_as}: bytes={written}/{exp_b}")
            shutil.move(str(part_p), str(tmp_d))
            os.replace(str(tmp_d), str(dest_p))
            print(f"[SAVED] {dest_p} (SHA256 OK)", flush=True)
        except BaseException:
            part_p.unlink(missing_ok=True)
            tmp_d.unlink(missing_ok=True)
            raise
    shutil.rmtree(tmp_dir, ignore_errors=True)
    req_paths = _as_str_list(cfg.get("required_check_paths")) or [
        f"{_safe_rel(_as_str(m['dest']), 'dest')}/{_safe_rel(_as_str(m['save_as']), 'save_as', single_segment=True)}"
        for m in hf_models
    ]
    missing = 0
    for rel in req_paths:
        ok = (p := drive_root / (cr := _safe_rel(rel, "required_check_paths"))).exists()
        missing += 0 if ok else 1
        sz = f"({p.stat().st_size / (1024**2):.2f} MB)" if ok else "(MISSING)"
        print(f"  {'OK  ' if ok else 'MISS'} {cr} {sz}", flush=True)
    print("\nALL_ASSETS_READY" if missing == 0 else f"\nWARNING: {missing} item(s) missing in Drive.", flush=True)
    return 0 if missing == 0 else 2


if __name__ == "__main__":
    if (rc := main()) != 0:
        sys.exit(rc)
