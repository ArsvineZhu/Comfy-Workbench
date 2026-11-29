"""Model verification, resumable download (HF / URL / private GitHub Release), and local import."""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass
from http.client import HTTPMessage
from typing import IO
from urllib.parse import urlparse

from comfy_kit.types import KitConfig, ModelImportResult, ModelSpec, ModelSyncResult, as_table, as_table_list


@dataclass(frozen=True)
class ModelStatus:
    spec: ModelSpec
    path: pathlib.Path
    state: str  # "OK" | "MISSING" | "SIZE_MISMATCH" | "SHA256_MISMATCH"
    actual_bytes: int | None
    actual_sha256: str | None = None


class NoAuthCrossHostRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Strip Authorization and GitHub octet-stream Accept headers when redirected to another host (e.g. S3)."""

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
        old_host = urlparse(req.full_url).netloc.lower()
        new_host = urlparse(newurl).netloc.lower()
        if old_host != new_host:
            for hdr_dict in (new_req.headers, new_req.unredirected_hdrs):
                for key in list(hdr_dict.keys()):
                    low = key.lower()
                    if low == "authorization":
                        hdr_dict.pop(key, None)
                    elif low == "accept" and "octet-stream" in str(hdr_dict[key]).lower():
                        hdr_dict[key] = "*/*"
        return new_req


def build_http_opener() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(NoAuthCrossHostRedirectHandler())


def sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while chunk := fh.read(8 * 1024 * 1024):
            h.update(chunk)
    return h.hexdigest().lower()


def filter_models(cfg: KitConfig, group: str | None = None) -> list[ModelSpec]:
    if not group or group == "all":
        return list(cfg.models)
    return [m for m in cfg.models if m.group == group]


def _token_from_git_origin(repo_root: pathlib.Path) -> str | None:
    git_exe = shutil.which("git")
    if not git_exe:
        return None
    res = subprocess.run(
        [git_exe, "-C", str(repo_root), "remote", "get-url", "origin"],
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode != 0:
        return None
    parsed = urlparse(res.stdout.strip())
    if (parsed.hostname or "").lower() != "github.com" or not parsed.password:
        return None
    return parsed.password


def resolve_github_token(explicit: str | None, cfg: KitConfig) -> str | None:
    if explicit and explicit.strip():
        return explicit.strip()
    for env_key in ("GH_TOKEN", "GITHUB_TOKEN"):
        val = os.environ.get(env_key, "").strip()
        if val:
            return val
    if cfg.local.github_token:
        return cfg.local.github_token
    gh_exe = shutil.which("gh")
    if gh_exe:
        res = subprocess.run([gh_exe, "auth", "token"], capture_output=True, text=True, check=False)
        if res.returncode == 0 and res.stdout.strip():
            return res.stdout.strip()
    return _token_from_git_origin(cfg.repo_root)


def resolve_model_url(model: ModelSpec, *, hf_endpoint: str | None = None) -> str:
    url = model.url
    if model.source == "hf" and hf_endpoint:
        mirror = hf_endpoint.strip().rstrip("/")
        if mirror and url.startswith("https://huggingface.co"):
            return mirror + url.removeprefix("https://huggingface.co")
    return url


def fetch_github_release_assets(
    repo: str,
    tag: str,
    token: str,
    *,
    opener: urllib.request.OpenerDirector | None = None,
) -> dict[str, str]:
    """Return mapping `{asset_name: api_asset_url}` for a GitHub release."""
    api_url = f"https://api.github.com/repos/{repo}/releases/tags/{tag}"
    req = urllib.request.Request(
        api_url,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "User-Agent": "comfy-kit",
        },
    )
    op = opener or build_http_opener()
    with op.open(req, timeout=30) as resp:
        raw: object = json.loads(resp.read().decode("utf-8"))
    data = as_table(raw, f"release {tag}")
    assets = as_table_list(data.get("assets", []), f"release {tag} assets")
    return {str(a["name"]): str(a["url"]) for a in assets if "name" in a and "url" in a}


def verify_models(
    cfg: KitConfig,
    *,
    group: str | None = None,
    full_sha256: bool = False,
) -> list[ModelStatus]:
    models_root = cfg.local.models_root
    statuses: list[ModelStatus] = []
    for spec in filter_models(cfg, group):
        target = models_root / spec.sub_dest / spec.save_as
        if not target.is_file():
            statuses.append(ModelStatus(spec=spec, path=target, state="MISSING", actual_bytes=None))
            continue
        size = target.stat().st_size
        if size != spec.bytes:
            statuses.append(ModelStatus(spec=spec, path=target, state="SIZE_MISMATCH", actual_bytes=size))
            continue
        if full_sha256:
            digest = sha256_file(target)
            state = "OK" if digest == spec.sha256 else "SHA256_MISMATCH"
            statuses.append(ModelStatus(spec=spec, path=target, state=state, actual_bytes=size, actual_sha256=digest))
        else:
            statuses.append(ModelStatus(spec=spec, path=target, state="OK", actual_bytes=size))
    return statuses


def download_file_resumable(
    url: str,
    dest_path: pathlib.Path,
    expected_bytes: int,
    expected_sha256: str,
    *,
    headers: dict[str, str] | None = None,
    label: str = "",
    opener: urllib.request.OpenerDirector | None = None,
    timeout: float = 60.0,
) -> None:
    """Download `url` to `dest_path` using a `.part` temp file, HTTP Range resume, and SHA256 verification."""
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    part_path = dest_path.with_name(dest_path.name + ".part")
    op = opener or build_http_opener()

    offset = 0
    if part_path.is_file():
        part_size = part_path.stat().st_size
        if expected_bytes > 0 and part_size == expected_bytes:
            if sha256_file(part_path) == expected_sha256.lower():
                os.replace(part_path, dest_path)
                return
            part_path.unlink()
        elif 0 < part_size < expected_bytes:
            offset = part_size
        elif part_size >= expected_bytes:
            part_path.unlink()

    req_headers: dict[str, str] = {"User-Agent": "comfy-kit", **(headers or {})}
    if offset > 0:
        req_headers["Range"] = f"bytes={offset}-"

    req = urllib.request.Request(url, headers=req_headers)
    tag = label or dest_path.name

    with op.open(req, timeout=timeout) as resp:
        status = int(getattr(resp, "status", 200))
        content_range = str(resp.headers.get("Content-Range", ""))
        append_mode = status == 206 and offset > 0 and content_range.startswith(f"bytes {offset}-")
        mode = "ab" if append_mode else "wb"
        written = offset if append_mode else 0
        total = expected_bytes or (int(resp.headers.get("Content-Length") or 0) + written)
        hasher = hashlib.sha256() if not append_mode else None
        next_pct = max(10, ((int(written * 100 / max(total, 1)) // 10) + 1) * 10)

        with open(part_path, mode) as fh:
            while chunk := resp.read(4 * 1024 * 1024):
                if not isinstance(chunk, (bytes, bytearray)):
                    continue
                fh.write(chunk)
                if hasher is not None:
                    hasher.update(chunk)
                written += len(chunk)
                if total > 0:
                    pct = int(written * 100 / total)
                    while pct >= next_pct and next_pct <= 100:
                        print(
                            f"  [{tag}] {next_pct:3d}% ({written / (1024**2):.1f}/{total / (1024**2):.1f} MB)",
                            flush=True,
                        )
                        next_pct += 10

    actual_bytes = part_path.stat().st_size
    if expected_bytes > 0 and actual_bytes != expected_bytes:
        part_path.unlink(missing_ok=True)
        raise RuntimeError(f"Size mismatch for {dest_path.name}: {actual_bytes} != {expected_bytes}")

    actual_sha = hasher.hexdigest().lower() if hasher is not None else sha256_file(part_path)
    if actual_sha != expected_sha256.lower():
        part_path.unlink(missing_ok=True)
        raise RuntimeError(f"SHA256 mismatch for {dest_path.name}: {actual_sha} != {expected_sha256}")

    os.replace(part_path, dest_path)


def sync_models(
    cfg: KitConfig,
    *,
    group: str = "all",
    hf_endpoint: str | None = None,
    github_token: str | None = None,
    verify_existing: bool = False,
    skip_release: bool = False,
) -> ModelSyncResult:
    """Download any missing/invalid models into `cfg.local.models_root`."""
    mirror = (hf_endpoint or cfg.local.hf_endpoint or "").strip() or None
    statuses = verify_models(cfg, group=group, full_sha256=verify_existing)

    needed = [st for st in statuses if st.state != "OK"]
    skipped = [st.spec.id for st in statuses if st.state == "OK"]
    for st in statuses:
        if st.state == "OK":
            print(f"[SKIP] {st.spec.rel_posix} ({st.spec.bytes / (1024**2):.1f} MB)", flush=True)

    release_assets: dict[str, str] | None = None
    token: str | None = None
    needs_release = any(st.spec.source == "github_release" for st in needed) and not skip_release
    if needs_release:
        token = resolve_github_token(github_token, cfg)
        if token:
            try:
                release_assets = fetch_github_release_assets(cfg.repo.github, cfg.repo.release_tag, token)
            except (OSError, urllib.error.URLError, ValueError, RuntimeError, json.JSONDecodeError) as exc:
                print(
                    f"[comfy-kit] WARN: Could not read GitHub Release `{cfg.repo.release_tag}` ({exc}). "
                    "Will still download public models.",
                    file=sys.stderr,
                    flush=True,
                )

    downloaded: list[str] = []
    missing_manual: list[str] = []
    opener = build_http_opener()

    for st in needed:
        spec = st.spec
        if spec.source in {"hf", "url"}:
            url = resolve_model_url(spec, hf_endpoint=mirror)
            print(f"[DOWN] {spec.rel_posix} ({spec.bytes / (1024**2):.1f} MB) <- {url}", flush=True)
            download_file_resumable(url, st.path, spec.bytes, spec.sha256, label=spec.id, opener=opener)
            downloaded.append(spec.id)
        elif spec.source == "github_release" and not skip_release and token and release_assets:
            asset_name = spec.release_asset or spec.save_as
            asset_url = release_assets.get(asset_name)
            if not asset_url:
                print(f"[WARN] Asset `{asset_name}` missing in release `{cfg.repo.release_tag}`.", file=sys.stderr)
                missing_manual.append(spec.rel_posix)
                continue
            print(f"[REL ] {spec.rel_posix} ({spec.bytes / (1024**2):.1f} MB) <- {asset_name}", flush=True)
            download_file_resumable(
                asset_url,
                st.path,
                spec.bytes,
                spec.sha256,
                headers={"Authorization": f"Bearer {token}", "Accept": "application/octet-stream"},
                label=spec.id,
                opener=opener,
            )
            downloaded.append(spec.id)
        else:
            missing_manual.append(spec.rel_posix)

    if missing_manual:
        print(
            "\n[comfy-kit] Some private/release models were not downloaded (missing GitHub auth or `--skip-release`):\n"
            + "\n".join(f"  - {p}" for p in missing_manual)
            + "\nAuthenticate with `gh auth login`, pass `--github-token <PAT>`, "
            "or run `comfy-kit models import <offline-lora-dir>`.",
            file=sys.stderr,
            flush=True,
        )

    return {
        "models_root": str(cfg.local.models_root),
        "skipped": skipped,
        "downloaded": downloaded,
        "missing": missing_manual,
    }


def import_models_from_dir(cfg: KitConfig, src_dir: pathlib.Path, *, move: bool = False) -> ModelImportResult:
    """Scan `src_dir` recursively and import any model files matching `manifest.toml` by size+SHA256."""
    if not src_dir.is_dir():
        raise FileNotFoundError(f"Import source directory not found: {src_dir}")

    by_size: dict[int, list[ModelSpec]] = {}
    for spec in cfg.models:
        by_size.setdefault(spec.bytes, []).append(spec)

    imported: list[str] = []
    already_ok: list[str] = []
    unmatched: list[str] = []

    for fp in sorted(src_dir.rglob("*")):
        if not fp.is_file():
            continue
        candidates = by_size.get(fp.stat().st_size)
        if not candidates:
            continue
        digest = sha256_file(fp)
        matched = next((m for m in candidates if m.sha256 == digest), None)
        if matched is None:
            unmatched.append(str(fp))
            continue

        dst = cfg.local.models_root / matched.sub_dest / matched.save_as
        dst.parent.mkdir(parents=True, exist_ok=True)
        if dst.is_file() and dst.stat().st_size == matched.bytes and sha256_file(dst) == matched.sha256:
            already_ok.append(matched.rel_posix)
            continue
        if fp.resolve() == dst.resolve():
            already_ok.append(matched.rel_posix)
            continue

        part = dst.with_name(dst.name + ".part")
        part.unlink(missing_ok=True)
        if move:
            shutil.move(str(fp), str(part))
        else:
            shutil.copy2(fp, part)
        os.replace(part, dst)
        imported.append(matched.rel_posix)
        print(f"[IMPORT] {fp.name} -> {matched.rel_posix}", flush=True)

    return {
        "imported": imported,
        "already_ok": already_ok,
        "unmatched_same_size": unmatched,
    }
