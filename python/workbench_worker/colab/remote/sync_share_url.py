from __future__ import annotations

import os
import pathlib
import re
import shutil
import subprocess
import sys
import urllib.parse
import urllib.request

from .runtime_probe import load_cfg_b64

_CFG_B64 = ""
_GOOGLE_AGENT_UA = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"


def _safe_rel(raw: str) -> str:
    clean = raw.strip().replace("\\", "/").strip("/")
    if not clean or any(p in {"", ".", ".."} for p in clean.split("/")):
        raise ValueError(f"Invalid destination subdirectory: {raw!r}")
    return clean


def _refresh_nvme_links(drive_models: pathlib.Path, nvme_models: pathlib.Path) -> int:
    if not drive_models.is_dir() or not nvme_models.is_dir():
        return 0
    linked = 0
    for cur, _dirs, files in os.walk(drive_models):
        cur_p = pathlib.Path(cur)
        rel_dir = cur_p.relative_to(drive_models)
        for fn in files:
            if fn.startswith("put_") or fn.endswith(".part"):
                continue
            src = cur_p / fn
            dst = nvme_models / rel_dir / fn
            dst.parent.mkdir(parents=True, exist_ok=True)
            if not dst.is_symlink() and dst.is_file():
                continue
            if not dst.is_symlink() or os.readlink(dst) != str(src):
                dst.unlink(missing_ok=True)
                dst.symlink_to(src)
                linked += 1
    return linked


def _download_direct(share_url: str, parsed: urllib.parse.SplitResult, dest_dir: pathlib.Path) -> None:
    raw_name = pathlib.PurePosixPath(urllib.parse.unquote(parsed.path)).name
    clean_name = re.sub(r"[^A-Za-z0-9._+-]", "_", raw_name) or "shared_asset.safetensors"
    target = dest_dir / clean_name
    part = dest_dir / f".{clean_name}.part"
    headers = {"User-Agent": _GOOGLE_AGENT_UA}
    tok = os.environ.get("HF_TOKEN", "").strip()
    if tok and (parsed.hostname or "") in {"huggingface.co", "hf-mirror.com"}:
        headers["Authorization"] = f"Bearer {tok}"
    req = urllib.request.Request(share_url, headers=headers)
    with urllib.request.urlopen(req, timeout=120.0) as resp, open(part, "wb") as fh:
        while chunk := resp.read(1024 * 1024):
            fh.write(chunk)
    os.replace(part, target)
    print(f"[SYNCED] {target}", flush=True)


def main() -> int:
    cfg = load_cfg_b64(_CFG_B64)
    share_url = str(cfg["share_url"]).strip()
    drive_root = pathlib.Path(str(cfg["drive_root"]))
    dest_rel = _safe_rel(str(cfg.get("dest_subdir") or "models/loras"))
    nvme_models = pathlib.Path(str(cfg.get("nvme_models_dir") or "/content/models_nvme"))
    parsed = urllib.parse.urlsplit(share_url)
    if parsed.scheme != "https" or not parsed.netloc:
        print(f"Unsupported shareUrl (HTTPS required): {share_url}", file=sys.stderr)
        return 2
    if not drive_root.exists():
        print(f"Google Drive not mounted at {drive_root}", file=sys.stderr)
        return 1
    dest_dir = drive_root / dest_rel
    dest_dir.mkdir(parents=True, exist_ok=True)
    host = parsed.hostname or ""
    if host.endswith(("drive.google.com", "docs.google.com")):
        gdown_bin = shutil.which("gdown")
        cmd = [gdown_bin, "--fuzzy", share_url] if gdown_bin else [sys.executable, "-m", "gdown", "--fuzzy", share_url]
        if "/folders/" in parsed.path:
            cmd.insert(-1, "--folder")
        if (proc := subprocess.run(cmd, cwd=str(dest_dir), check=False)).returncode != 0:
            return proc.returncode
    else:
        _download_direct(share_url, parsed, dest_dir)
    linked = _refresh_nvme_links(drive_root / "models", nvme_models)
    print(f"SHARE_SYNC_OK dest={dest_dir} nvme_linked={linked}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
