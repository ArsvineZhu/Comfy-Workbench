"""Remote script: download public HuggingFace models into Google Drive with SHA256 verification."""

import base64
import hashlib
import json
import os
import pathlib
import shutil
import sys
import urllib.request
from typing import cast

_CFG_B64 = ""
# __INJECT_CFG__


def _load_cfg() -> dict[str, object]:
    if not _CFG_B64:
        raise RuntimeError("Missing injected _CFG_B64")
    decoded: object = json.loads(base64.b64decode(_CFG_B64).decode("utf-8"))
    if not isinstance(decoded, dict):
        raise TypeError("Expected mapping payload")
    raw = cast(dict[object, object], decoded)
    return {str(k): v for k, v in raw.items()}


def _as_str(val: object, ctx: str = "value") -> str:
    if not isinstance(val, str):
        raise TypeError(f"Expected string for {ctx}")
    return val


def _as_int(val: object, ctx: str = "value") -> int:
    if isinstance(val, bool) or not isinstance(val, int):
        raise TypeError(f"Expected int for {ctx}")
    return val


def _as_models(val: object) -> list[dict[str, object]]:
    if not isinstance(val, list):
        return []
    out: list[dict[str, object]] = []
    for item in cast(list[object], val):
        if isinstance(item, dict):
            raw = cast(dict[object, object], item)
            out.append({str(k): v for k, v in raw.items()})
    return out


def sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(8 * 1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def main() -> int:
    cfg = _load_cfg()
    drive_root = pathlib.Path(_as_str(cfg["drive_root"], "drive_root"))
    tmp_dir = pathlib.Path("/content/_hf_tmp")
    verify_existing = (
        bool(cfg.get("verify_existing_sha256", False)) or os.environ.get("VERIFY_EXISTING_SHA256", "0") == "1"
    )
    hf_token = os.environ.get("HF_TOKEN", "").strip()
    hf_models = _as_models(cfg.get("hf_models"))

    if not drive_root.exists():
        print(
            f"Google Drive not mounted at {drive_root} — run colab drivemount first",
            file=sys.stderr,
        )
        return 1

    for sub in [
        "models/checkpoints",
        "models/loras",
        "models/controlnet",
        "models/ipadapter",
        "models/clip_vision",
        "models/upscale_models",
        "models/ultralytics/bbox",
        "models/anime_pose",
        "models/background_removal",
        "models/vae",
        "models/vae_approx",
        "input",
        "output",
        "workflows",
        "local_custom_nodes",
        "prompt-ide",
    ]:
        (drive_root / sub).mkdir(parents=True, exist_ok=True)

    tmp_dir.mkdir(parents=True, exist_ok=True)
    headers: dict[str, str] = {"User-Agent": "comfy-cloud"}
    if hf_token:
        headers["Authorization"] = f"Bearer {hf_token}"

    for item in hf_models:
        item_id = _as_str(item["id"], "id")
        dest_rel = _as_str(item["dest"], "dest")
        save_as = _as_str(item["save_as"], "save_as")
        url = _as_str(item["url"], "url")
        expected_bytes = _as_int(item["bytes"], "bytes")
        expected_sha = _as_str(item["sha256"], "sha256").lower()

        dest_path = drive_root / dest_rel / save_as
        dest_path.parent.mkdir(parents=True, exist_ok=True)

        if dest_path.exists() and dest_path.stat().st_size == expected_bytes:
            if not verify_existing:
                print(f"[SKIP] {dest_rel}/{save_as} ({expected_bytes / (1024**2):.2f} MB)", flush=True)
                continue
            actual_sha = sha256_file(dest_path)
            if actual_sha == expected_sha:
                print(f"[OK]   {dest_rel}/{save_as} (SHA256 verified)", flush=True)
                continue
            print(f"[REDO] {save_as} SHA256 mismatch: {actual_sha} != {expected_sha}", flush=True)

        part_path = tmp_dir / (save_as + ".part")
        tmp_drive = dest_path.with_suffix(dest_path.suffix + ".part")
        if part_path.exists():
            part_path.unlink()

        print(f"[DOWN] {save_as} ({expected_bytes / (1024**2):.2f} MB) <- {url}", flush=True)
        h = hashlib.sha256()
        written = 0
        next_pct = 10
        req = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                raw_cl = resp.headers.get("Content-Length")
                total = int(raw_cl) if raw_cl else expected_bytes
                with open(part_path, "wb") as f:
                    while chunk := resp.read(4 * 1024 * 1024):
                        if not isinstance(chunk, (bytes, bytearray)):
                            continue
                        f.write(chunk)
                        h.update(chunk)
                        written += len(chunk)
                        pct = int(written * 100 / max(total, 1))
                        while pct >= next_pct and next_pct <= 100:
                            print(
                                f"  [{item_id}] {next_pct:3d}% ({written / (1024**2):.1f}/{total / (1024**2):.1f} MB)",
                                flush=True,
                            )
                            next_pct += 10

            actual_sha = h.hexdigest().lower()
            if written != expected_bytes:
                raise RuntimeError(f"Size mismatch for {save_as}: {written} != {expected_bytes}")
            if actual_sha != expected_sha:
                raise RuntimeError(f"SHA256 mismatch for {save_as}: {actual_sha} != {expected_sha}")

            print(f"  [{item_id}] Moving verified file to Google Drive...", flush=True)
            shutil.move(str(part_path), str(tmp_drive))
            os.replace(str(tmp_drive), str(dest_path))
            print(f"[SAVED] {dest_path} (SHA256 OK)", flush=True)
        except BaseException:
            for p in (part_path, tmp_drive):
                if p.exists():
                    p.unlink()
            raise

    shutil.rmtree(tmp_dir, ignore_errors=True)

    print("\n=== Drive Asset Readiness ===", flush=True)
    required_paths = [
        *[f"{_as_str(m['dest'])}/{_as_str(m['save_as'])}" for m in hf_models],
        "models/loras/si_illustrious_v1.safetensors",
        "models/loras/CunnystyleV9.2.safetensors",
        "workflows/Cunnylite_PRO_v4.json",
        "workflows/Cunnylite_PRO_v4.app.json",
        "workflows/CunnyLite-Pro.json",
        "local_custom_nodes/FineKnobs/__init__.py",
        "local_custom_nodes/ComfyUI-Prompt-IDE/__init__.py",
    ]
    missing_count = 0
    for rel in required_paths:
        p = drive_root / rel
        ok = p.exists()
        if not ok:
            missing_count += 1
        size_str = f"({p.stat().st_size / (1024**2):.2f} MB)" if ok else "(MISSING)"
        print(f"  {'OK  ' if ok else 'MISS'} {rel} {size_str}", flush=True)

    if missing_count == 0:
        print("\nALL_ASSETS_READY", flush=True)
        return 0
    print(f"\nWARNING: {missing_count} item(s) missing in Drive.", flush=True)
    return 2


if __name__ == "__main__":
    rc = main()
    if rc != 0:
        sys.exit(rc)
