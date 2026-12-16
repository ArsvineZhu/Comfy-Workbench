from __future__ import annotations

import base64
import hashlib
import importlib.util
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tarfile
import urllib.request
from typing import cast

from PIL import Image

from .runtime_probe import load_cfg_b64

_CFG_B64 = ""
_GOOGLE_AGENT_UA = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"
_VISION_ROOT = pathlib.Path("/content/workbench_vision")
_DRIVE_MODELS = pathlib.Path("/content/drive/MyDrive/ComfyUI_Cloud/vision_models")


def _install_ort_gpu_if_missing() -> None:
    probe = (
        "import onnxruntime as o; raise SystemExit(0 if 'CUDAExecutionProvider' in o.get_available_providers() else 1)"
    )
    if subprocess.run([sys.executable, "-c", probe], check=False).returncode == 0:
        return
    subprocess.run([sys.executable, "-m", "pip", "uninstall", "-y", "-q", "onnxruntime"], check=False)
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "onnxruntime-gpu", "pillow", "numpy"], check=False)
    if importlib.util.find_spec("onnxruntime") is None:
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", "onnxruntime", "pillow", "numpy"], check=True)


def _ensure_model(model_specs: dict[str, object], key: str) -> pathlib.Path:
    rel_raw, url_raw, sha_raw = cast("list[object]", model_specs[key])
    rel, url, expected_sha = str(rel_raw), str(url_raw), str(sha_raw)
    if not rel or rel.startswith("/") or "\\" in rel or any(p in {"", ".", ".."} for p in rel.split("/")):
        raise ValueError(f"Invalid model relPath: {rel}")
    local_cache = _VISION_ROOT / "models"
    drive_ok = pathlib.Path("/content/drive/MyDrive").is_dir()
    model_base = _DRIVE_MODELS if drive_ok else local_cache
    local_p, drive_p = local_cache / rel, model_base / rel
    if local_p.is_file():
        return local_p
    local_p.parent.mkdir(parents=True, exist_ok=True)
    if drive_p.is_file():
        shutil.copy2(drive_p, local_p)
        return local_p
    tmp = local_p.with_name(f".{local_p.name}.{os.getpid()}.part")
    req = urllib.request.Request(url, headers={"User-Agent": _GOOGLE_AGENT_UA})
    with urllib.request.urlopen(req, timeout=120.0) as resp, tmp.open("wb") as fh:
        while blk := resp.read(1024 * 1024):
            fh.write(blk)
    if expected_sha and hashlib.sha256(tmp.read_bytes()).hexdigest().lower() != expected_sha.lower():
        tmp.unlink(missing_ok=True)
        raise RuntimeError(f"SHA mismatch for {rel}")
    os.replace(tmp, local_p)
    if model_base != local_cache and drive_ok:
        drive_p.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(local_p, drive_p)
    return local_p


def _as_opt_int(val: object) -> int | None:
    return val if isinstance(val, int) and not isinstance(val, bool) else None


def _as_float(val: object) -> float:
    if isinstance(val, int | float) and not isinstance(val, bool):
        return float(val)
    return float(str(val))


def main() -> int:
    cfg = load_cfg_b64(_CFG_B64)
    batch_dir = pathlib.Path(str(cfg["batch_dir"]))
    try:
        src_dir = batch_dir / "src"
        if (toolchain_tar := batch_dir / "tc.tar.gz").is_file():
            src_dir.mkdir(parents=True, exist_ok=True)
            with tarfile.open(toolchain_tar, "r:gz") as tf:
                tf.extractall(src_dir, filter="data")
            toolchain_tar.unlink(missing_ok=True)
        _install_ort_gpu_if_missing()
        req = cast("dict[str, object]", json.loads((batch_dir / "req.json").read_text(encoding="utf-8")))
        model_specs = cast("dict[str, object]", req["modelSpecs"])
        sys.path.insert(0, str(src_dir))
        from workbench_worker.vision.oklab import analyze_image
        from workbench_worker.vision.pixai import PixaiOnnxTagger
        from workbench_worker.vision.u2net import U2NetExtractor

        tagger = PixaiOnnxTagger(
            _ensure_model(model_specs, "pixai_onnx"),
            _ensure_model(model_specs, "pixai_config"),
            input_side=_as_opt_int(req.get("inputSide")),
            num_classes=_as_opt_int(req.get("numClasses")),
            prefer_gpu=True,
        )
        print(f"[vision] pixai providers={tagger.providers_used}", flush=True)
        extractor = (
            U2NetExtractor(_ensure_model(model_specs, "u2net")) if bool(req.get("useSubjectMask", True)) else None
        )
        raw_t, gen_t = _as_float(req["rawThreshold"]), _as_float(req["generalThreshold"])
        u2_side = _as_opt_int(req.get("u2netInputSide"))
        pal_thresh, pal_colors = _as_float(req["threshold"]), int(_as_opt_int(req["colorCount"]) or 5)
        with_pal, raw_items = bool(req.get("withPalette", False)), cast("list[dict[str, object]]", req["items"])
        results: dict[str, object] = {}
        for idx, item in enumerate(raw_items, 1):
            with Image.open(str(item["path"])) as img:
                cats = tagger.tag(img, raw_threshold=raw_t, general_threshold=gen_t)
                palette_payload = mask_b64 = None
                if with_pal:
                    mask = extractor.extract(img, input_side=u2_side) if extractor is not None else None
                    if mask is not None:
                        mask_b64 = base64.b64encode(mask.to_png_bytes()).decode("ascii")
                    pal = analyze_image(img, mask=mask, threshold=pal_thresh, color_count=pal_colors)
                    palette_payload = {
                        "isSubject": pal.is_subject,
                        "coverage": pal.coverage,
                        "width": pal.width,
                        "height": pal.height,
                        "averageHex": pal.average.hex,
                        "selectedAverageHex": pal.selected_average.hex,
                        "swatches": [
                            {"hex": s.color.hex, "r": s.color.r, "g": s.color.g, "b": s.color.b, "fraction": s.fraction}
                            for s in pal.palette
                        ],
                    }
                results[str(item["id"])] = {"categories": cats, "palette": palette_payload, "maskPngBase64": mask_b64}
            print(f"[vision] {idx}/{len(raw_items)}", flush=True)
        print("WORKBENCH_VISION_BEGIN")
        print(json.dumps(results))
        print("WORKBENCH_VISION_END")
    finally:
        shutil.rmtree(batch_dir, ignore_errors=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
