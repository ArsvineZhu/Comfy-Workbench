"""Cloud-first Colab vision batch runner (PixAI + U2Net + Oklab) with toolchain staging."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import tarfile
import tempfile
import threading
from collections.abc import Callable
from pathlib import Path
from typing import cast

from . import runner
from .remote_io import has_remote_traceback, parse_marker_json, pick_session
from .sdk_adapter import ColabCliError

_REMOTE_RUNNER = r"""
import base64, hashlib, importlib.util, json, os, pathlib, shutil, subprocess, sys, tarfile, urllib.request
from PIL import Image

VISION_ROOT = pathlib.Path('/content/studio_vision')
TOOLCHAIN_TAR = pathlib.Path('/content/_studio_vision_tc.tar.gz')
SRC_DIR = VISION_ROOT / 'src'
if TOOLCHAIN_TAR.is_file():
    if SRC_DIR.exists():
        shutil.rmtree(SRC_DIR)
    SRC_DIR.mkdir(parents=True, exist_ok=True)
    with tarfile.open(TOOLCHAIN_TAR, 'r:gz') as tf:
        tf.extractall(SRC_DIR, filter='data')
    TOOLCHAIN_TAR.unlink(missing_ok=True)

_ort_probe = (
    "import onnxruntime as o; "
    "raise SystemExit(0 if 'CUDAExecutionProvider' in o.get_available_providers() else 1)"
)
_ort_ok = subprocess.run([sys.executable, '-c', _ort_probe], check=False).returncode == 0
if not _ort_ok:
    subprocess.run([sys.executable, '-m', 'pip', 'uninstall', '-y', '-q', 'onnxruntime'], check=False)
    subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', 'onnxruntime-gpu', 'pillow', 'numpy'], check=False)
    if importlib.util.find_spec('onnxruntime') is None:
        subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', 'onnxruntime', 'pillow', 'numpy'], check=True)

DRIVE_MODELS = pathlib.Path('/content/drive/MyDrive/ComfyUI_Cloud/vision_models')
MODEL_BASE = DRIVE_MODELS if pathlib.Path('/content/drive/MyDrive').is_dir() else (VISION_ROOT / 'models')
LOCAL_CACHE = VISION_ROOT / 'models'

req = json.loads(pathlib.Path('/content/_studio_vision_req.json').read_text(encoding='utf-8'))
SPECS = req['modelSpecs']

def ensure_model(key):
    rel, url, expected_sha = SPECS[key]
    local_p = LOCAL_CACHE / rel
    if local_p.is_file():
        return local_p
    drive_p = MODEL_BASE / rel
    local_p.parent.mkdir(parents=True, exist_ok=True)
    if drive_p.is_file():
        shutil.copy2(drive_p, local_p)
        return local_p
    tmp = local_p.with_suffix('.part')
    urllib.request.urlretrieve(url, tmp)
    if expected_sha:
        h = hashlib.sha256(tmp.read_bytes()).hexdigest().lower()
        if h != expected_sha:
            tmp.unlink(missing_ok=True)
            raise RuntimeError(f'SHA mismatch for {rel}')
    os.replace(tmp, local_p)
    if MODEL_BASE != LOCAL_CACHE and pathlib.Path('/content/drive/MyDrive').is_dir():
        drive_p.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(local_p, drive_p)
    return local_p

sys.path.insert(0, str(SRC_DIR))
from workbench_worker.vision.pixai import PixaiOnnxTagger
from workbench_worker.vision.u2net import U2NetExtractor
from workbench_worker.vision.oklab import analyze_image

tagger = PixaiOnnxTagger(ensure_model('pixai_onnx'), ensure_model('pixai_config'), prefer_gpu=True)
print(f'[vision] pixai providers={tagger.providers_used}', flush=True)
extractor = U2NetExtractor(ensure_model('u2net')) if req.get('useSubjectMask', True) else None
results = {}
total_items = len(req['items'])
for idx, item in enumerate(req['items'], 1):
    with Image.open(item['path']) as img:
        cats = tagger.tag_raw(img, raw_threshold=float(req.get('rawThreshold', 0.10)))
        palette_payload = None
        mask_b64 = None
        if req.get('withPalette', False):
            mask = extractor.extract(img) if extractor is not None else None
            if mask is not None:
                mask_b64 = base64.b64encode(mask.to_png_bytes()).decode('ascii')
            pal = analyze_image(
                img, mask, threshold=float(req.get('threshold', 0.5)), color_count=int(req.get('colorCount', 5))
            )
            palette_payload = {
                'isSubject': pal.is_subject,
                'coverage': pal.coverage,
                'width': pal.width,
                'height': pal.height,
                'averageHex': pal.average.hex,
                'selectedAverageHex': pal.selected_average.hex,
                'swatches': [
                    {'hex': s.color.hex, 'r': s.color.r, 'g': s.color.g, 'b': s.color.b, 'fraction': s.fraction}
                    for s in pal.palette
                ],
            }
        results[item['id']] = {'categories': cats, 'palette': palette_payload, 'maskPngBase64': mask_b64}
    print(f'[vision] {idx}/{total_items}', flush=True)
print('STUDIO_VISION_BEGIN')
print(json.dumps(results))
print('STUDIO_VISION_END')
"""


def build_vision_toolchain_tar_gz() -> bytes:
    """Pack pure vision modules (`ort`, `pixai`, `u2net`, `oklab`) for remote Colab execution."""
    vision_dir = Path(__file__).resolve().parent.parent / "vision"
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        marker = tarfile.TarInfo("workbench_worker/__init__.py")
        marker.size = 0
        archive.addfile(marker, io.BytesIO())
        for name in ("__init__.py", "ort.py", "pixai.py", "u2net.py", "oklab.py"):
            path = vision_dir / name
            if path.is_file():
                archive.add(path, arcname=f"workbench_worker/vision/{name}", recursive=False)
    return buffer.getvalue()


def _write_bytes_atomic(destination: Path, data: bytes) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=destination.parent, prefix=f".{destination.name}.", suffix=".part", delete=False
        ) as fh:
            tmp_path = Path(fh.name)
            fh.write(data)
        os.replace(tmp_path, destination)
        tmp_path = None
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


def run_colab_vision_batch(
    items: list[tuple[str, Path]],
    *,
    model_specs: dict[str, list[str | None]],
    session_name: str | None = None,
    raw_threshold: float = 0.10,
    with_palette: bool = False,
    threshold: float = 0.5,
    color_count: int = 5,
    use_subject_mask: bool = True,
    output_mask_dir: Path | None = None,
    cancel_event: threading.Event | None = None,
    on_log: Callable[[str], None] | None = None,
) -> tuple[str, dict[str, dict[str, object]]]:
    if not items:
        return "", {}
    selected = pick_session(
        runner.list_sessions(cancel_event=cancel_event),
        preferred=session_name,
        prefer_gpu=True,
        tracked_only=True,
    )
    if selected is None:
        raise ColabCliError("No active tracked Colab session found.")

    if on_log is not None:
        on_log(f"Colab vision ('{selected.name}'): uploading {len(items)} image(s)...")

    with tempfile.TemporaryDirectory(prefix="studio_vision_") as tmp_dir:
        tmp_root = Path(tmp_dir)
        tc_path = tmp_root / "tc.tar.gz"
        tc_path.write_bytes(build_vision_toolchain_tar_gz())
        runner.upload_file(selected.name, tc_path, "content/_studio_vision_tc.tar.gz", cancel_event=cancel_event)

        remote_items: list[dict[str, str]] = []
        for idx, (item_id, local_path) in enumerate(items, 1):
            suffix = local_path.suffix.lower() or ".png"
            digest = hashlib.sha256(item_id.encode("utf-8")).hexdigest()[:12]
            remote_rel = f"content/_studio_vision_{digest}{suffix}"
            runner.upload_file(selected.name, local_path, remote_rel, cancel_event=cancel_event)
            remote_items.append({"id": item_id, "path": f"/{remote_rel}"})
            if on_log is not None and (idx == len(items) or idx % 10 == 0):
                on_log(f"Colab vision ('{selected.name}'): uploaded {idx}/{len(items)}")

        req_path = tmp_root / "req.json"
        req_path.write_text(
            json.dumps(
                {
                    "items": remote_items,
                    "rawThreshold": raw_threshold,
                    "withPalette": with_palette,
                    "threshold": threshold,
                    "colorCount": color_count,
                    "useSubjectMask": use_subject_mask,
                    "modelSpecs": model_specs,
                }
            ),
            encoding="utf-8",
        )
        runner.upload_file(selected.name, req_path, "content/_studio_vision_req.json", cancel_event=cancel_event)

    cleanup = (
        f"import pathlib\n{_REMOTE_RUNNER}\n"
        "for p in pathlib.Path('/content').glob('_studio_vision_*'): p.unlink(missing_ok=True)\n"
    )
    in_json = False

    def _handle_output(line: str) -> None:
        nonlocal in_json
        stripped = line.strip()
        if stripped == "STUDIO_VISION_BEGIN":
            in_json = True
            return
        if stripped == "STUDIO_VISION_END":
            in_json = False
            return
        if not in_json and stripped and on_log is not None:
            on_log(line)

    rc, output = runner.exec_script(
        selected.name,
        cleanup,
        timeout=300.0,
        stream=on_log is not None,
        on_output=_handle_output if on_log is not None else None,
        cancel_event=cancel_event,
    )
    if rc != 0 or has_remote_traceback(output):
        raise ColabCliError(f"Colab vision failed on '{selected.name}' (exit {rc}):\n{output}")

    raw_results = parse_marker_json(output, "STUDIO_VISION_BEGIN", "STUDIO_VISION_END", label="Colab vision")
    normalized: dict[str, dict[str, object]] = {}
    for item_id, entry_obj in raw_results.items():
        if not isinstance(entry_obj, dict):
            continue
        entry = {str(k): v for k, v in cast(dict[object, object], entry_obj).items()}
        mask_path: str | None = None
        mask_b64 = entry.get("maskPngBase64")
        if isinstance(mask_b64, str) and mask_b64 and output_mask_dir is not None:
            safe_id = hashlib.sha256(item_id.encode("utf-8")).hexdigest()[:24]
            target = output_mask_dir / f"{safe_id}.png"
            _write_bytes_atomic(target, base64.b64decode(mask_b64))
            mask_path = str(target)
        normalized[item_id] = {
            "categories": entry.get("categories") or {},
            "palette": entry.get("palette"),
            "maskPath": mask_path,
        }
    return selected.name, normalized
