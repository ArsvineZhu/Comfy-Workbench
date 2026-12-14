"""End-to-end local ONNX vision worker smoke test (`vision.tag`, `subject_mask`, `detect_watermarks`, `unload`)."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import subprocess
import sys
import tempfile
import threading
import tomllib
import urllib.error
import urllib.request
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import IO, cast

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_MANIFEST = ROOT / "manifest.toml"
DEFAULT_REGISTRY = ROOT / "config" / "registry.toml"
DEFAULT_CACHE_DIR = ROOT / ".cache" / "smoke-data" / "vision_models"
DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"
SYNTHETIC_SIDE = 768
REQUIRED_MODEL_KEYS = ("watermark_detector", "pixai_onnx", "pixai_config", "u2net")


@dataclass(frozen=True)
class VisionModelAsset:
    key: str
    name: str
    rel_path: str
    url: str
    sha256: str | None
    size_bytes: int | None
    input_side: int | None = None
    num_classes: int | None = None
    full_side: int | None = None
    crop_side: int | None = None


@dataclass(frozen=True)
class SmokeThresholds:
    tag_raw: float
    tag_general: float
    watermark_conf_min: float
    watermark_max_boxes: int


def _opt_pos_int(entry: Mapping[str, object], key: str) -> int | None:
    if (raw := entry.get(key)) is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int) or raw <= 0:
        raise ValueError(f"Expected positive integer for '{key}', got {raw!r}")
    return raw


def load_manifest_vision_models(manifest_path: Path) -> dict[str, VisionModelAsset]:
    doc = tomllib.loads(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(section := doc.get("vision_models"), dict):
        raise ValueError(f"{manifest_path}: missing [vision_models] table")
    section_map = cast("dict[str, object]", section)
    assets: dict[str, VisionModelAsset] = {}
    for key in REQUIRED_MODEL_KEYS:
        if not isinstance(raw_entry := section_map.get(key), dict):
            raise ValueError(f"{manifest_path}: missing [vision_models.{key}]")
        entry = cast("dict[str, object]", raw_entry)
        name, rel_path, url, raw_sha = entry.get("name"), entry.get("path"), entry.get("url"), entry.get("sha256")
        if not isinstance(name, str) or not name.strip():
            raise ValueError(f"{manifest_path}: [vision_models.{key}].name invalid")
        if not isinstance(rel_path, str) or not rel_path.strip() or rel_path.startswith("/") or ".." in rel_path:
            raise ValueError(f"{manifest_path}: [vision_models.{key}].path invalid: {rel_path!r}")
        if not isinstance(url, str) or not url.startswith(("https://", "http://")):
            raise ValueError(f"{manifest_path}: [vision_models.{key}].url invalid: {url!r}")
        if raw_sha is not None and (not isinstance(raw_sha, str) or len(raw_sha.strip()) != 64):
            raise ValueError(f"{manifest_path}: [vision_models.{key}].sha256 must be 64-char hex")
        assets[key] = VisionModelAsset(
            key,
            name.strip(),
            rel_path.strip(),
            url.strip(),
            raw_sha.strip().lower() if isinstance(raw_sha, str) else None,
            _opt_pos_int(entry, "size_bytes"),
            _opt_pos_int(entry, "input_side"),
            _opt_pos_int(entry, "num_classes"),
            _opt_pos_int(entry, "full_side"),
            _opt_pos_int(entry, "crop_side"),
        )
    return assets


def _collect_registry_defaults(node: object, out: dict[str, object]) -> None:
    if isinstance(node, dict):
        mapping = cast("dict[str, object]", node)
        if isinstance(key_val := mapping.get("key"), str) and "default" in mapping:
            out[key_val] = mapping["default"]
        for k, v in mapping.items():
            if isinstance(v, dict):
                v_map = cast("dict[str, object]", v)
                if "default" in v_map:
                    out.setdefault(k, v_map["default"])
                _collect_registry_defaults(v_map, out)
            elif isinstance(v, list):
                _collect_registry_defaults(cast("list[object]", v), out)
            elif isinstance(v, int | float | str) and not isinstance(v, bool):
                out.setdefault(k, v)
    elif isinstance(node, list):
        for item in cast("list[object]", node):
            _collect_registry_defaults(item, out)


def _lookup_num(values: Mapping[str, object], keys: tuple[str, ...], fallback: float) -> float:
    for name in keys:
        raw = values.get(name)
        if (isinstance(raw, int | float) and not isinstance(raw, bool)) or isinstance(raw, str):
            return float(raw)
    return fallback


def resolve_thresholds(
    registry_path: Path | None,
    *,
    cli_tag_raw: float | None = None,
    cli_tag_general: float | None = None,
    cli_wm_conf: float | None = None,
    cli_wm_max: int | None = None,
) -> SmokeThresholds:
    found: dict[str, object] = {}
    if registry_path is not None and registry_path.is_file():
        _collect_registry_defaults(tomllib.loads(registry_path.read_text(encoding="utf-8")), found)
    raw_t = _lookup_num(found, ("rawThreshold", "pixaiRawThreshold", "tagRawThreshold", "raw_threshold"), 0.10)
    gen_t = _lookup_num(
        found, ("generalThreshold", "pixaiGeneralThreshold", "tagGeneralThreshold", "general_threshold"), 0.35
    )
    wm_c = _lookup_num(found, ("confidenceMin", "watermarkConfidenceMin", "confidence_min"), 0.25)
    wm_m = int(_lookup_num(found, ("maxRegions", "watermarkMaxRegions", "max_regions"), 32.0))
    return SmokeThresholds(
        cli_tag_raw if cli_tag_raw is not None else raw_t,
        cli_tag_general if cli_tag_general is not None else gen_t,
        cli_wm_conf if cli_wm_conf is not None else wm_c,
        cli_wm_max if cli_wm_max is not None else wm_m,
    )


def sha256_file(path: Path) -> str:
    with path.open("rb") as fh:
        return hashlib.file_digest(fh, "sha256").hexdigest()


def ensure_cached_asset(
    asset: VisionModelAsset, cache_dir: Path, *, user_agent: str = DEFAULT_USER_AGENT, timeout_secs: float = 120.0
) -> Path:
    dest = (cache_dir / asset.rel_path).resolve()
    if cache_dir.resolve() not in dest.parents:
        raise ValueError(f"Refusing path outside cache directory: {asset.rel_path}")
    if (
        dest.is_file()
        and dest.stat().st_size > 0
        and (asset.size_bytes is None or dest.stat().st_size == asset.size_bytes)
        and (asset.sha256 is None or sha256_file(dest) == asset.sha256)
    ):
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(f"{dest.name}.part")
    offset = part.stat().st_size if part.is_file() else 0
    if asset.size_bytes is not None and offset > asset.size_bytes:
        part.unlink(missing_ok=True)
        offset = 0
    if not (asset.size_bytes is not None and offset == asset.size_bytes):
        headers = {"User-Agent": user_agent, **({"Range": f"bytes={offset}-"} if offset > 0 else {})}
        try:
            with urllib.request.urlopen(urllib.request.Request(asset.url, headers=headers), timeout=timeout_secs) as r:
                mode = "ab" if (offset > 0 and int(getattr(r, "status", 200)) == 206) else "wb"
                with part.open(mode) as out_fh:
                    while block := r.read(1024 * 1024):
                        out_fh.write(block)
        except urllib.error.HTTPError as err:
            if not (
                err.code == 416 and asset.size_bytes and part.is_file() and part.stat().st_size == asset.size_bytes
            ):
                raise
    actual_size = part.stat().st_size if part.is_file() else 0
    if actual_size <= 0 or (asset.size_bytes is not None and actual_size != asset.size_bytes):
        part.unlink(missing_ok=True)
        raise RuntimeError(f"Size mismatch for {asset.key}: got {actual_size}, expected {asset.size_bytes}")
    if asset.sha256 is not None and (actual_sha := sha256_file(part)) != asset.sha256:
        part.unlink(missing_ok=True)
        raise RuntimeError(f"SHA-256 mismatch for {asset.key}: expected {asset.sha256}, got {actual_sha}")
    os.replace(part, dest)
    return dest


def generate_synthetic_png(path: Path, *, side: int = SYNTHETIC_SIDE) -> Path:
    image = Image.new("RGB", (side, side), (232, 238, 248))
    draw, band, cx, cy = ImageDraw.Draw(image), max(1, side // 16), side // 2, side // 2
    for idx in range(16):
        s = 235 - idx * 4
        draw.rectangle((0, idx * band, side - 1, side if idx == 15 else (idx + 1) * band), fill=(s, s + 8, 246))
    draw.ellipse((cx - 170, cy - 110, cx + 170, cy + 280), fill=(52, 68, 112), outline=(24, 30, 52), width=5)
    draw.ellipse((cx - 95, cy - 235, cx + 95, cy - 45), fill=(246, 212, 194), outline=(36, 28, 32), width=4)
    draw.rectangle((side - 188, side - 68, side - 24, side - 22), fill=(250, 250, 250), outline=(40, 40, 40), width=2)
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path, format="PNG")
    return path


def _rpc_call(
    stdin: IO[bytes], stdout: IO[bytes], req_id: int, method: str, params: dict[str, object]
) -> dict[str, object]:
    stdin.write(
        (json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}) + "\n").encode("utf-8")
    )
    stdin.flush()
    while raw_line := stdout.readline():
        if not isinstance(decoded := json.loads(raw_line.decode("utf-8")), dict):
            raise RuntimeError(f"Non-object JSON-RPC frame: {decoded!r}")
        frame = cast("dict[str, object]", decoded)
        if "method" in frame and "id" not in frame:
            if frame.get("method") not in {"$/progress", "$/output", "$/log"}:
                raise RuntimeError(f"Unexpected notification: {frame!r}")
            continue
        if frame.get("id") != req_id or "error" in frame or not isinstance(frame.get("result"), dict):
            raise RuntimeError(f"Vision RPC failure on {method}: {frame!r}")
        return cast("dict[str, object]", frame["result"])
    raise RuntimeError(f"Vision worker closed stdout on {method}")


def _assert_smoke_outputs(
    tag_res: Mapping[str, object],
    mask_res: Mapping[str, object],
    wm_res: Mapping[str, object],
    mask_path: Path,
    side: int,
    thresholds: SmokeThresholds,
) -> tuple[int, int]:
    cats, tag_prov = tag_res.get("categories"), tag_res.get("providersUsed")
    if not isinstance(cats, dict) or not isinstance(tag_prov, list) or not tag_prov:
        raise AssertionError(f"Invalid vision.tag response: {tag_res!r}")
    tag_count = 0
    for items in cast("dict[object, object]", cats).values():
        if not isinstance(items, list):
            raise AssertionError("Category bucket must be list")
        for item in cast("list[object]", items):
            entry = cast("dict[str, object]", item) if isinstance(item, dict) else {}
            sc = entry.get("score")
            if (
                not isinstance(entry.get("tag"), str)
                or isinstance(sc, bool)
                or not isinstance(sc, int | float)
                or not (0.0 <= float(sc) <= 1.0)
            ):
                raise AssertionError(f"Invalid vision.tag entry: {item!r}")
            tag_count += 1
    if mask_res.get("width") != side or mask_res.get("height") != side or not mask_path.is_file():
        raise AssertionError(f"Invalid subject_mask result: {mask_res!r}")
    with Image.open(mask_path) as mask_img:
        if mask_img.size != (side, side) or mask_img.mode != "L":
            raise AssertionError(f"Unexpected mask PNG: size={mask_img.size}, mode={mask_img.mode}")
    boxes, wm_prov = wm_res.get("boxes"), wm_res.get("providersUsed")
    if not isinstance(boxes, list) or not isinstance(wm_prov, list) or not wm_prov:
        raise AssertionError(f"Invalid detect_watermarks response: {wm_res!r}")
    box_list = cast("list[object]", boxes)
    if len(box_list) > thresholds.watermark_max_boxes:
        raise AssertionError("Watermark count exceeded maxRegions")
    for raw_box in box_list:
        box = cast("dict[str, object]", raw_box) if isinstance(raw_box, dict) else {}
        for key in ("x", "y", "w", "h", "confidence"):
            val, lo = box.get(key), thresholds.watermark_conf_min - 1e-6 if key == "confidence" else 0.0
            if (
                isinstance(val, bool)
                or not isinstance(val, int | float)
                or not math.isfinite(float(val))
                or not (lo <= float(val) <= 1.0)
            ):
                raise AssertionError(f"Invalid watermark field {key}={val!r}")
    return tag_count, len(box_list)


def run_vision_worker_smoke(
    *,
    python_exe: str,
    worker_module: str,
    model_paths: Mapping[str, Path],
    assets: Mapping[str, VisionModelAsset],
    thresholds: SmokeThresholds,
    prefer_gpu: bool,
    side: int = SYNTHETIC_SIDE,
    extra_pythonpath: Path | None = None,
) -> dict[str, object]:
    env = dict(os.environ)
    py_root = str((extra_pythonpath or (ROOT / "python")).resolve())
    env["PYTHONPATH"] = f"{py_root}{os.pathsep}{env['PYTHONPATH']}" if env.get("PYTHONPATH") else py_root
    with tempfile.TemporaryDirectory(prefix="wb-smoke-vision-") as tmp:
        tmp_dir = Path(tmp)
        img_p, mask_p = generate_synthetic_png(tmp_dir / "synthetic_768.png", side=side), tmp_dir / "subject_mask.png"
        proc = subprocess.Popen(
            [python_exe, "-m", worker_module],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            bufsize=0,
        )
        if proc.stdin is None or proc.stdout is None or proc.stderr is None:
            proc.kill()
            proc.wait(timeout=5.0)
            raise RuntimeError("Failed to open stdio pipes for vision_worker")
        p_in, p_out, p_err, err_buf = proc.stdin, proc.stdout, proc.stderr, cast("list[bytes]", [])
        err_t = threading.Thread(
            target=lambda: [err_buf.append(c) for c in iter(lambda: p_err.read(4096), b"")], daemon=True
        )
        err_t.start()
        try:
            pixai, u2, wm = assets["pixai_onnx"], assets["u2net"], assets["watermark_detector"]
            tag_res = _rpc_call(
                p_in,
                p_out,
                1,
                "vision.tag",
                {
                    "imagePath": str(img_p),
                    "modelPath": str(model_paths["pixai_onnx"]),
                    "configPath": str(model_paths["pixai_config"]),
                    "rawThreshold": thresholds.tag_raw,
                    "generalThreshold": thresholds.tag_general,
                    "preferGpu": prefer_gpu,
                    **({"inputSide": pixai.input_side} if pixai.input_side else {}),
                    **({"numClasses": pixai.num_classes} if pixai.num_classes else {}),
                },
            )
            mask_res = _rpc_call(
                p_in,
                p_out,
                2,
                "vision.subject_mask",
                {
                    "imagePath": str(img_p),
                    "modelPath": str(model_paths["u2net"]),
                    "outputMaskPath": str(mask_p),
                    **({"inputSide": u2.input_side} if u2.input_side else {}),
                },
            )
            wm_res = _rpc_call(
                p_in,
                p_out,
                3,
                "vision.detect_watermarks",
                {
                    "imagePath": str(img_p),
                    "modelPath": str(model_paths["watermark_detector"]),
                    "confidenceMin": thresholds.watermark_conf_min,
                    "maxRegions": thresholds.watermark_max_boxes,
                    "preferGpu": prefer_gpu,
                    **({"fullSide": wm.full_side} if wm.full_side else {}),
                    **({"cropSide": wm.crop_side} if wm.crop_side else {}),
                },
            )
            tag_count, box_count = _assert_smoke_outputs(tag_res, mask_res, wm_res, mask_p, side, thresholds)
            unload_res = _rpc_call(p_in, p_out, 4, "vision.unload", {"modelKind": "all"})
            unloaded = unload_res.get("unloaded")
            if not isinstance(unloaded, list) or set(cast("list[object]", unloaded)) != {"pixai", "u2net", "watermark"}:
                raise AssertionError(f"Unexpected vision.unload result: {unload_res!r}")
            p_in.close()
            exit_code = proc.wait(timeout=30.0)
            err_t.join(timeout=5.0)
            if exit_code != 0:
                raise AssertionError(
                    f"vision_worker exited with {exit_code}: {b''.join(err_buf).decode('utf-8', 'replace')}"
                )
            return {
                "tagCount": tag_count,
                "maskSize": [side, side],
                "watermarkBoxes": box_count,
                "unloaded": unloaded,
                "exitCode": exit_code,
            }
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5.0)
            for pipe in (p_in, p_out, p_err):
                if not pipe.closed:
                    pipe.close()


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    p.add_argument("--registry", type=Path, default=DEFAULT_REGISTRY)
    p.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR)
    p.add_argument("--python", default=sys.executable)
    p.add_argument("--worker-module", default="workbench_worker.vision_worker")
    p.add_argument("--user-agent", default=os.environ.get("WORKBENCH_HTTP_USER_AGENT", DEFAULT_USER_AGENT))
    p.add_argument("--download-timeout", type=float, default=300.0)
    p.add_argument("--raw-threshold", type=float, default=None)
    p.add_argument("--general-threshold", type=float, default=None)
    p.add_argument("--confidence-min", type=float, default=None)
    p.add_argument("--max-regions", type=int, default=None)
    p.add_argument("--cpu-only", action="store_true")
    p.add_argument("--json", action="store_true")
    args = p.parse_args(argv)
    assets = load_manifest_vision_models(args.manifest)
    thresholds = resolve_thresholds(
        args.registry,
        cli_tag_raw=args.raw_threshold,
        cli_tag_general=args.general_threshold,
        cli_wm_conf=args.confidence_min,
        cli_wm_max=args.max_regions,
    )
    cached = {
        k: ensure_cached_asset(
            assets[k], args.cache_dir, user_agent=str(args.user_agent), timeout_secs=float(args.download_timeout)
        )
        for k in REQUIRED_MODEL_KEYS
    }
    summary = run_vision_worker_smoke(
        python_exe=str(args.python),
        worker_module=str(args.worker_module),
        model_paths=cached,
        assets=assets,
        thresholds=thresholds,
        prefer_gpu=not bool(args.cpu_only),
    )
    print(json.dumps(summary, indent=2) if args.json else f"[smoke_vision] OK {summary}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
