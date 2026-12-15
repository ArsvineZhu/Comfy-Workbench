from __future__ import annotations

import base64
import contextlib
import hashlib
import io
import json
import os
import re
import tarfile
import tempfile
import threading
import uuid
from collections.abc import Callable, Mapping
from pathlib import Path, PurePosixPath
from typing import cast

from . import runner
from .remote_io import has_remote_traceback, parse_marker_json, pick_session
from .sdk_adapter import ColabCliError

_SAFE_SUFFIX_RE = re.compile(r"^\.[a-z0-9]{1,8}$")

_REMOTE_RUNNER_BODY = r"""
import base64, hashlib, importlib.util, json, os, pathlib, shutil, subprocess, sys, tarfile, urllib.request
from PIL import Image
UA = (
    'Mozilla/5.0 (compatible; Google-Agent; '
    '+https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)'
)
BATCH_DIR = pathlib.Path(_BATCH_DIR_STR)
try:
    VISION_ROOT = pathlib.Path('/content/workbench_vision')
    TOOLCHAIN_TAR = BATCH_DIR / 'tc.tar.gz'
    SRC_DIR = BATCH_DIR / 'src'
    if TOOLCHAIN_TAR.is_file():
        SRC_DIR.mkdir(parents=True, exist_ok=True)
        with tarfile.open(TOOLCHAIN_TAR, 'r:gz') as tf:
            tf.extractall(SRC_DIR, filter='data')
        TOOLCHAIN_TAR.unlink(missing_ok=True)
    _probe = (
        "import onnxruntime as o; "
        "raise SystemExit(0 if 'CUDAExecutionProvider' in o.get_available_providers() else 1)"
    )
    if subprocess.run([sys.executable, '-c', _probe], check=False).returncode != 0:
        subprocess.run([sys.executable, '-m', 'pip', 'uninstall', '-y', '-q', 'onnxruntime'], check=False)
        subprocess.run(
            [sys.executable, '-m', 'pip', 'install', '-q', 'onnxruntime-gpu', 'pillow', 'numpy'], check=False
        )
        if importlib.util.find_spec('onnxruntime') is None:
            subprocess.run(
                [sys.executable, '-m', 'pip', 'install', '-q', 'onnxruntime', 'pillow', 'numpy'], check=True
            )
    DRIVE_MODELS = pathlib.Path('/content/drive/MyDrive/ComfyUI_Cloud/vision_models')
    LOCAL_CACHE = VISION_ROOT / 'models'
    MODEL_BASE = DRIVE_MODELS if pathlib.Path('/content/drive/MyDrive').is_dir() else LOCAL_CACHE
    req = json.loads((BATCH_DIR / 'req.json').read_text(encoding='utf-8'))
    def ensure_model(key):
        rel, url, expected_sha = req['modelSpecs'][key]
        if not rel or rel.startswith('/') or '\\' in rel or any(p in ('', '.', '..') for p in rel.split('/')):
            raise ValueError(f'Invalid model relPath: {rel}')
        local_p, drive_p = LOCAL_CACHE / rel, MODEL_BASE / rel
        if local_p.is_file():
            return local_p
        local_p.parent.mkdir(parents=True, exist_ok=True)
        if drive_p.is_file():
            shutil.copy2(drive_p, local_p)
            return local_p
        tmp = local_p.with_name(f'.{local_p.name}.{os.getpid()}.part')
        dl_req = urllib.request.Request(url, headers={'User-Agent': UA})
        with urllib.request.urlopen(dl_req, timeout=120.0) as r, tmp.open('wb') as f:
            while blk := r.read(1024 * 1024):
                f.write(blk)
        if expected_sha and hashlib.sha256(tmp.read_bytes()).hexdigest().lower() != expected_sha.lower():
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
    tagger = PixaiOnnxTagger(
        ensure_model('pixai_onnx'),
        ensure_model('pixai_config'),
        input_side=req.get('inputSide'),
        num_classes=req.get('numClasses'),
        prefer_gpu=True,
    )
    print(f'[vision] pixai providers={tagger.providers_used}', flush=True)
    extractor = U2NetExtractor(ensure_model('u2net')) if req.get('useSubjectMask', True) else None
    raw_t, gen_t, u2_side = float(req['rawThreshold']), float(req['generalThreshold']), req.get('u2netInputSide')
    results, total_items = {}, len(req['items'])
    for idx, item in enumerate(req['items'], 1):
        with Image.open(item['path']) as img:
            cats = tagger.tag(img, raw_threshold=raw_t, general_threshold=gen_t)
            palette_payload = mask_b64 = None
            if req.get('withPalette', False):
                mask = extractor.extract(img, input_side=u2_side) if extractor is not None else None
                if mask is not None:
                    mask_b64 = base64.b64encode(mask.to_png_bytes()).decode('ascii')
                pal = analyze_image(
                    img, mask=mask, threshold=float(req['threshold']), color_count=int(req['colorCount'])
                )
                sw = [
                    {'hex': s.color.hex, 'r': s.color.r, 'g': s.color.g, 'b': s.color.b, 'fraction': s.fraction}
                    for s in pal.palette
                ]
                palette_payload = {
                    'isSubject': pal.is_subject,
                    'coverage': pal.coverage,
                    'width': pal.width,
                    'height': pal.height,
                    'averageHex': pal.average.hex,
                    'selectedAverageHex': pal.selected_average.hex,
                    'swatches': sw,
                }
            results[item['id']] = {'categories': cats, 'palette': palette_payload, 'maskPngBase64': mask_b64}
        print(f'[vision] {idx}/{total_items}', flush=True)
    print('WORKBENCH_VISION_BEGIN')
    print(json.dumps(results))
    print('WORKBENCH_VISION_END')
finally:
    shutil.rmtree(BATCH_DIR, ignore_errors=True)
"""


def validate_model_rel_path(rel: str) -> str:
    clean = rel.strip()
    if not clean or clean.startswith("/") or "\\" in clean or any(p in {"", ".", ".."} for p in clean.split("/")):
        raise ValueError(f"Invalid modelSpec relPath '{rel}': relative POSIX path without '..' required.")
    return PurePosixPath(clean).as_posix()


def build_vision_toolchain_tar_gz() -> bytes:
    vision_dir = Path(__file__).resolve().parent.parent / "vision"
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        marker = tarfile.TarInfo("workbench_worker/__init__.py")
        marker.size = 0
        archive.addfile(marker, io.BytesIO())
        for name in ("__init__.py", "ort.py", "pixai.py", "u2net.py", "oklab.py"):
            if (path := vision_dir / name).is_file():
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


def _normalize_vision_results(
    raw_results: Mapping[str, object], output_mask_dir: Path | None
) -> dict[str, dict[str, object]]:
    normalized: dict[str, dict[str, object]] = {}
    for item_id, entry_obj in raw_results.items():
        if not isinstance(entry_obj, dict):
            continue
        entry = {str(k): v for k, v in cast("dict[object, object]", entry_obj).items()}
        mask_path: str | None = None
        if isinstance(mask_b64 := entry.get("maskPngBase64"), str) and mask_b64 and output_mask_dir is not None:
            target = output_mask_dir / f"{hashlib.sha256(item_id.encode('utf-8')).hexdigest()[:24]}.png"
            _write_bytes_atomic(target, base64.b64decode(mask_b64))
            mask_path = str(target)
        normalized[item_id] = {
            "categories": entry.get("categories") or {},
            "palette": entry.get("palette"),
            "maskPath": mask_path,
        }
    return normalized


def run_colab_vision_batch(
    items: list[tuple[str, Path]],
    *,
    model_specs: dict[str, list[str | None]],
    raw_threshold: float,
    general_threshold: float,
    query_timeout: float,
    exec_timeout: float,
    session_name: str | None = None,
    input_side: int | None = None,
    num_classes: int | None = None,
    u2net_input_side: int | None = None,
    with_palette: bool = False,
    threshold: float | None = None,
    color_count: int | None = None,
    use_subject_mask: bool = True,
    output_mask_dir: Path | None = None,
    cancel_event: threading.Event | None = None,
    on_output: Callable[[str], None] | None = None,
    on_log: Callable[[str, dict[str, object]], None] | None = None,
) -> tuple[str, dict[str, dict[str, object]]]:
    if with_palette and (threshold is None or color_count is None):
        raise ValueError("Parameters 'threshold' and 'colorCount' are required when 'withPalette' is true.")
    validated_specs: dict[str, list[str | None]] = {}
    for k, triple in model_specs.items():
        if len(triple) != 3 or triple[0] is None or triple[1] is None:
            raise ValueError(f"Invalid modelSpec entry for '{k}'.")
        validated_specs[k] = [validate_model_rel_path(triple[0]), triple[1], triple[2]]
    if not items:
        return "", {}
    sessions = runner.list_sessions(query_timeout=query_timeout, cancel_event=cancel_event)
    if (selected := pick_session(sessions, preferred=session_name, prefer_gpu=True, tracked_only=True)) is None:
        raise ColabCliError("No active tracked Colab session found.")
    if on_log is not None:
        on_log("colab.vision.upload_start", {"session": selected.name, "count": len(items)})
    batch_id = uuid.uuid4().hex
    batch_rel = PurePosixPath("content") / f"_workbench_vision_{batch_id}"
    batch_abs = PurePosixPath("/content") / f"_workbench_vision_{batch_id}"
    batch_abs_str = batch_abs.as_posix()
    mk_rc, mk_out = runner.exec_script(
        selected.name,
        f"import pathlib; pathlib.Path({batch_abs_str!r}).mkdir(parents=True, exist_ok=True)",
        timeout=query_timeout,
        query_timeout=query_timeout,
        stream=False,
        cancel_event=cancel_event,
    )
    if mk_rc != 0:
        raise ColabCliError(f"Failed creating remote vision batch dir on '{selected.name}': {mk_out.strip()}")
    remote_cleaned = False
    try:
        with tempfile.TemporaryDirectory(prefix="workbench_vision_") as tmp_dir:
            tmp_root = Path(tmp_dir)
            (tc_path := tmp_root / "tc.tar.gz").write_bytes(build_vision_toolchain_tar_gz())
            runner.upload_file(selected.name, tc_path, (batch_rel / "tc.tar.gz").as_posix(), cancel_event=cancel_event)
            remote_items: list[dict[str, str]] = []
            for idx, (item_id, local_path) in enumerate(items, 1):
                digest = hashlib.sha256(f"{idx}:{item_id}".encode()).hexdigest()[:16]
                raw_suffix = local_path.suffix.lower()
                ext = raw_suffix if _SAFE_SUFFIX_RE.fullmatch(raw_suffix) else ".png"
                item_filename = f"{digest}{ext}"
                runner.upload_file(
                    selected.name, local_path, (batch_rel / item_filename).as_posix(), cancel_event=cancel_event
                )
                remote_items.append({"id": item_id, "path": (batch_abs / item_filename).as_posix()})
                if on_log is not None and (idx == len(items) or idx % 10 == 0):
                    on_log(
                        "colab.vision.upload_progress", {"session": selected.name, "uploaded": idx, "total": len(items)}
                    )
            req_payload = {
                "items": remote_items,
                "rawThreshold": raw_threshold,
                "generalThreshold": general_threshold,
                "inputSide": input_side,
                "numClasses": num_classes,
                "u2netInputSide": u2net_input_side,
                "withPalette": with_palette,
                "threshold": threshold,
                "colorCount": color_count,
                "useSubjectMask": use_subject_mask,
                "modelSpecs": validated_specs,
            }
            (req_path := tmp_root / "req.json").write_text(json.dumps(req_payload), encoding="utf-8")
            runner.upload_file(selected.name, req_path, (batch_rel / "req.json").as_posix(), cancel_event=cancel_event)
        in_json = False

        def _handle_output(line: str) -> None:
            nonlocal in_json
            if (stripped := line.strip()) in {"WORKBENCH_VISION_BEGIN", "WORKBENCH_VISION_END"}:
                in_json = stripped == "WORKBENCH_VISION_BEGIN"
            elif not in_json and stripped and on_output is not None:
                on_output(line)

        script = f"_BATCH_DIR_STR = {batch_abs_str!r}\n{_REMOTE_RUNNER_BODY}\n"
        rc, output = runner.exec_script(
            selected.name,
            script,
            timeout=exec_timeout,
            query_timeout=query_timeout,
            stream=on_output is not None,
            on_output=_handle_output if on_output is not None else None,
            cancel_event=cancel_event,
        )
        remote_cleaned = "WORKBENCH_VISION_END" in output
        if rc != 0 or has_remote_traceback(output):
            raise ColabCliError(f"Colab vision failed on '{selected.name}' (exit {rc}):\n{output}")
        raw_results = parse_marker_json(output, "WORKBENCH_VISION_BEGIN", "WORKBENCH_VISION_END", label="Colab vision")
        return selected.name, _normalize_vision_results(raw_results, output_mask_dir)
    finally:
        if not remote_cleaned:
            with contextlib.suppress(Exception):
                _ = runner.exec_script(
                    selected.name,
                    f"import shutil; shutil.rmtree({batch_abs_str!r}, ignore_errors=True)",
                    timeout=query_timeout,
                    query_timeout=query_timeout,
                    max_retries=0,
                    stream=False,
                )
