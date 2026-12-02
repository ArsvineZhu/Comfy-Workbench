"""Cloud-first Colab vision inference (PixAI Tagger + U2Net + Oklab) with toolchain staging."""

from __future__ import annotations

import hashlib
import io
import json
import tarfile
import tempfile
from pathlib import Path
from typing import Any, cast

from comfy_kit.cloud.colab_runner import ColabCliError, SessionInfo, exec_script, list_sessions, upload_file

_REMOTE_RUNNER = r"""
import hashlib, importlib.util, json, os, pathlib, shutil, subprocess, sys, tarfile, urllib.request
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

if importlib.util.find_spec('onnxruntime') is None:
    subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', 'onnxruntime-gpu', 'pillow', 'numpy'], check=False)
    if importlib.util.find_spec('onnxruntime') is None:
        subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', 'onnxruntime', 'pillow', 'numpy'], check=True)

DRIVE_MODELS = pathlib.Path('/content/drive/MyDrive/ComfyUI_Cloud/vision_models')
MODEL_BASE = DRIVE_MODELS if pathlib.Path('/content/drive/MyDrive').is_dir() else (VISION_ROOT / 'models')
LOCAL_CACHE = VISION_ROOT / 'models'

SPECS = {
    'pixai_onnx': (
        'pixai-tagger-v1.0/model_fp16.onnx',
        'https://huggingface.co/Mexes/pixai-tagger-v1.0-onnx-fp32-fp16-int8/resolve/0800778563144a0e6fdf41ddadd84aae3cb0dbcf/model_fp16.onnx?download=true',
        'cd668e6760bb58ec400ce1b0286e5c9133f83b543caac6a378406b7d56f8c303',
    ),
    'pixai_config': (
        'pixai-tagger-v1.0/config.json',
        'https://huggingface.co/pixai-labs/pixai-tagger-v1.0/resolve/main/config.json',
        None,
    ),
    'u2net': (
        'u2net/u2net.onnx',
        'https://huggingface.co/skillsafe-ai/u2net/resolve/main/u2net.onnx',
        '8d10d2f3bb75ae3b6d527c77944fc5e7dcd94b29809d47a739a7a728a912b491',
    ),
}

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

sys.path.insert(0, str(SRC_DIR / 'src'))
from comfy_studio.vision.pixai_onnx import PixaiOnnxTagger
from comfy_studio.vision.u2net import U2NetExtractor
from comfy_studio.vision.oklab import analyze_image

req = json.loads(pathlib.Path('/content/_studio_vision_req.json').read_text(encoding='utf-8'))
tagger = PixaiOnnxTagger(ensure_model('pixai_onnx'), ensure_model('pixai_config'), prefer_gpu=True)
extractor = U2NetExtractor(ensure_model('u2net')) if req.get('useSubjectMask', True) else None
results = {}
for item in req['items']:
    with Image.open(item['path']) as img:
        cats = tagger.tag_raw(img, raw_threshold=float(req.get('rawThreshold', 0.10)))
        palette_payload = None
        if req.get('withPalette', False):
            mask = extractor.extract(img) if extractor is not None else None
            pal = analyze_image(
                img, mask, threshold=float(req.get('threshold', 0.5)), color_count=int(req.get('colorCount', 5))
            )
            palette_payload = {
                'isSubject': pal.is_subject,
                'coverage': pal.coverage,
                'averageHex': pal.average.hex,
                'selectedAverageHex': pal.selected_average.hex,
                'swatches': [
                    {'hex': s.color.hex, 'r': s.color.r, 'g': s.color.g, 'b': s.color.b, 'fraction': s.fraction}
                    for s in pal.palette
                ],
            }
        results[item['id']] = {'categories': cats, 'palette': palette_payload}
print('STUDIO_VISION_BEGIN')
print(json.dumps(results))
print('STUDIO_VISION_END')
"""


def build_vision_toolchain_tar_gz() -> bytes:
    vision_dir = Path(__file__).resolve().parent
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        marker = tarfile.TarInfo("src/comfy_studio/__init__.py")
        marker.size = 0
        archive.addfile(marker, io.BytesIO())
        for name in ("__init__.py", "ort_adapter.py", "pixai_onnx.py", "u2net.py", "oklab.py"):
            path = vision_dir / name
            if path.is_file():
                archive.add(path, arcname=f"src/comfy_studio/vision/{name}", recursive=False)
    return buffer.getvalue()


def find_active_cloud_session(preferred_name: str | None = None) -> SessionInfo:
    sessions = [s for s in list_sessions() if s.is_tracked]
    if not sessions:
        raise ColabCliError("No active tracked Colab session found.")
    if preferred_name:
        hit = next((s for s in sessions if s.name == preferred_name), None)
        if hit is not None:
            return hit
    gpu_session = next((s for s in sessions if s.variant.upper() == "GPU" or s.hardware.upper() != "CPU"), None)
    return gpu_session or sessions[0]


def run_colab_vision_batch(
    items: list[tuple[str, Path]],
    *,
    session_name: str | None = None,
    raw_threshold: float = 0.10,
    with_palette: bool = False,
    threshold: float = 0.5,
    color_count: int = 5,
    use_subject_mask: bool = True,
) -> tuple[str, dict[str, dict[str, Any]]]:
    if not items:
        return "", {}
    session = find_active_cloud_session(session_name)

    with tempfile.TemporaryDirectory(prefix="studio_vision_") as tmp_dir:
        tmp_root = Path(tmp_dir)
        tc_path = tmp_root / "tc.tar.gz"
        tc_path.write_bytes(build_vision_toolchain_tar_gz())
        upload_file(session.name, tc_path, "content/_studio_vision_tc.tar.gz")

        remote_items: list[dict[str, str]] = []
        for item_id, local_path in items:
            suffix = local_path.suffix.lower() or ".png"
            digest = hashlib.sha256(item_id.encode("utf-8")).hexdigest()[:12]
            remote_rel = f"content/_studio_vision_{digest}{suffix}"
            upload_file(session.name, local_path, remote_rel)
            remote_items.append({"id": item_id, "path": f"/{remote_rel}"})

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
                }
            ),
            encoding="utf-8",
        )
        upload_file(session.name, req_path, "content/_studio_vision_req.json")

    cleanup = (
        f"import pathlib\n{_REMOTE_RUNNER}\n"
        "for p in pathlib.Path('/content').glob('_studio_vision_*'): p.unlink(missing_ok=True)\n"
    )
    rc, output = exec_script(session.name, cleanup, timeout=300.0, stream=False)
    if rc != 0:
        raise ColabCliError(f"Colab vision failed on '{session.name}' (exit {rc}):\n{output}")
    start = output.find("STUDIO_VISION_BEGIN")
    end = output.find("STUDIO_VISION_END")
    if start < 0 or end <= start:
        raise ColabCliError(f"Unexpected Colab vision payload:\n{output}")
    parsed: object = json.loads(output[start + len("STUDIO_VISION_BEGIN") : end].strip())
    if not isinstance(parsed, dict):
        raise ColabCliError("Colab vision returned invalid JSON payload.")
    return session.name, cast(dict[str, dict[str, Any]], parsed)
