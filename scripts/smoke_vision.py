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
    assets = dict[str, VisionModelAsset]()
    for key in REQUIRED_MODEL_KEYS:
        if not isinstance(raw_entry := section_map.get(key), dict):
            raise ValueError(f"{manifest_path}: missing [vision_models.{key}]")
        e = cast("dict[str, object]", raw_entry)
        name = e.get("name")
        rel = e.get("path")
        url = e.get("url")
        sha = e.get("sha256")
        if not isinstance(name, str) or not name.strip():
            raise ValueError(f"{manifest_path}: [vision_models.{key}].name invalid")
        if not isinstance(rel, str) or not rel.strip() or rel.startswith("/") or ".." in rel:
            raise ValueError(f"{manifest_path}: [vision_models.{key}].path invalid: {rel!r}")
        if not isinstance(url, str) or not url.startswith(("https://", "http://")):
            raise ValueError(f"{manifest_path}: [vision_models.{key}].url invalid: {url!r}")
        if sha is not None and (not isinstance(sha, str) or len(sha.strip()) != 64):
            raise ValueError(f"{manifest_path}: [vision_models.{key}].sha256 must be 64-char hex")
        opt = [_opt_pos_int(e, k) for k in ("size_bytes", "input_side", "num_classes", "full_side", "crop_side")]
        clean_sha = sha.strip().lower() if isinstance(sha, str) else None
        assets[key] = VisionModelAsset(key, name.strip(), rel.strip(), url.strip(), clean_sha, *opt)
    return assets


def _collect_registry_defaults(node: object, out: dict[str, object]) -> None:
    if isinstance(node, dict):
        m = cast("dict[str, object]", node)
        if isinstance(kv := m.get("key"), str) and "default" in m:
            out[kv] = m["default"]
        for k, v in m.items():
            if isinstance(v, dict):
                vm = cast("dict[str, object]", v)
                if "default" in vm:
                    out.setdefault(k, vm["default"])
                _collect_registry_defaults(vm, out)
            elif isinstance(v, list):
                _collect_registry_defaults(cast("list[object]", v), out)
            elif isinstance(v, int | float | str) and not isinstance(v, bool):
                out.setdefault(k, v)
    elif isinstance(node, list):
        for item in cast("list[object]", node):
            _collect_registry_defaults(item, out)


def _lookup_num(values: Mapping[str, object], keys: tuple[str, ...], fallback: float) -> float:
    for name in keys:
        if (isinstance(raw := values.get(name), int | float) and not isinstance(raw, bool)) or isinstance(raw, str):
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
    raw_t = _lookup_num(
        found,
        ("vision.tagging.rawThreshold", "rawThreshold", "pixaiRawThreshold", "tagRawThreshold", "raw_threshold"),
        0.10,
    )
    gen_t = _lookup_num(
        found,
        ("vision.tagging.generalThreshold", "generalThreshold", "pixaiGeneralThreshold", "general_threshold"),
        0.35,
    )
    wm_c = _lookup_num(
        found, ("vision.watermark.confidenceMin", "confidenceMin", "watermarkConfidenceMin", "confidence_min"), 0.25
    )
    wm_m = int(
        _lookup_num(found, ("vision.watermark.maxRegions", "maxRegions", "watermarkMaxRegions", "max_regions"), 32.0)
    )
    return SmokeThresholds(
        raw_t if cli_tag_raw is None else cli_tag_raw,
        gen_t if cli_tag_general is None else cli_tag_general,
        wm_c if cli_wm_conf is None else cli_wm_conf,
        wm_m if cli_wm_max is None else cli_wm_max,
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
        and (sz := dest.stat().st_size) > 0
        and (asset.size_bytes is None or sz == asset.size_bytes)
        and (asset.sha256 is None or sha256_file(dest) == asset.sha256)
    ):
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(f"{dest.name}.part")
    offset = part.stat().st_size if part.is_file() else 0
    if asset.size_bytes is not None and offset > asset.size_bytes:
        part.unlink(missing_ok=True)
        offset = 0
    if asset.size_bytes is None or offset != asset.size_bytes:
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
    draw = ImageDraw.Draw(image)
    band = max(1, side // 16)
    c = side // 2
    for idx in range(16):
        s = 235 - idx * 4
        draw.rectangle((0, idx * band, side - 1, side if idx == 15 else (idx + 1) * band), fill=(s, s + 8, 246))
    draw.ellipse((c - 170, c - 110, c + 170, c + 280), fill=(52, 68, 112), outline=(24, 30, 52), width=5)
    draw.ellipse((c - 95, c - 235, c + 95, c - 45), fill=(246, 212, 194), outline=(36, 28, 32), width=4)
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


def _validate_score(score: object, label: str, *, lo: float = 0.0) -> None:
    if (
        isinstance(score, bool)
        or not isinstance(score, int | float)
        or not math.isfinite(val := float(score))
        or not (lo <= val <= 1.0)
    ):
        raise AssertionError(f"Invalid {label} score: {score!r}")


def _validate_providers(res: Mapping[str, object], label: str) -> None:
    prov_list = res.get("providersUsed")
    prov_str = res.get("provider")
    if (
        isinstance(prov_list, list)
        and prov_list
        and all(isinstance(p, str) and p.strip() for p in cast("list[object]", prov_list))
    ):
        return
    if isinstance(prov_str, str) and prov_str.strip():
        return
    raise AssertionError(f"Invalid {label} provider metadata: {res!r}")


def _count_and_validate_tag_entries(tag_res: Mapping[str, object]) -> int:
    _validate_providers(tag_res, "vision.tag")
    cats = tag_res.get("categories")
    if isinstance(cats, dict):
        tag_count = 0
        for cat_name, bucket in cast("dict[object, object]", cats).items():
            if not isinstance(cat_name, str) or not cat_name.strip() or not isinstance(bucket, dict):
                raise AssertionError(f"Category bucket for {cat_name!r} must be a tag->score dict, got {bucket!r}")
            for tag_name, score in cast("dict[object, object]", bucket).items():
                if not isinstance(tag_name, str) or not tag_name.strip():
                    raise AssertionError(f"Invalid tag key in category {cat_name!r}: {tag_name!r}")
                _validate_score(score, f"vision.tag[{cat_name}.{tag_name}]")
                tag_count += 1
        return tag_count
    raw_tags = tag_res.get("tags")
    if isinstance(raw_tags, dict):
        for tag_name, score in cast("dict[object, object]", raw_tags).items():
            if not isinstance(tag_name, str) or not tag_name.strip():
                raise AssertionError(f"Invalid tag key: {tag_name!r}")
            _validate_score(score, f"vision.tag[{tag_name}]")
        return len(cast("dict[object, object]", raw_tags))
    if isinstance(raw_tags, list):
        items = cast("list[object]", raw_tags)
        for item in items:
            if not isinstance(item, dict):
                raise AssertionError(f"Invalid tag entry: {item!r}")
            entry = cast("dict[str, object]", item)
            if not isinstance(entry.get("tag"), str) or not str(entry["tag"]).strip():
                raise AssertionError(f"Invalid tag entry name: {item!r}")
            _validate_score(entry.get("score"), "vision.tag")
        return len(items)
    raise AssertionError(f"Invalid vision.tag response: {tag_res!r}")


def _assert_smoke_outputs(
    tag_res: Mapping[str, object],
    mask_res: Mapping[str, object],
    wm_res: Mapping[str, object],
    mask_path: Path,
    valid_mask_sides: set[int],
    thresholds: SmokeThresholds,
) -> tuple[int, int, list[int]]:
    tag_count = _count_and_validate_tag_entries(tag_res)
    mw, mh = mask_res.get("width"), mask_res.get("height")
    if (
        not isinstance(mask_res.get("outputMaskPath"), str)
        or isinstance(mw, bool)
        or isinstance(mh, bool)
        or not isinstance(mw, int)
        or not isinstance(mh, int)
        or mw not in valid_mask_sides
        or mh not in valid_mask_sides
        or not mask_path.is_file()
    ):
        raise AssertionError(f"Invalid subject_mask result: {mask_res!r}")
    with Image.open(mask_path) as mask_img:
        if mask_img.size != (mw, mh) or mask_img.mode != "L":
            raise AssertionError(f"Unexpected mask PNG: size={mask_img.size}, mode={mask_img.mode}")
    _validate_providers(wm_res, "vision.detect_watermarks")
    boxes = wm_res.get("boxes")
    if not isinstance(boxes, list):
        raise AssertionError(f"Invalid detect_watermarks response: {wm_res!r}")
    if len(box_list := cast("list[object]", boxes)) > thresholds.watermark_max_boxes:
        raise AssertionError("Watermark count exceeded maxRegions")
    for raw_box in box_list:
        box = cast("dict[str, object]", raw_box) if isinstance(raw_box, dict) else {}
        for key in ("x", "y", "w", "h", "confidence"):
            lo = thresholds.watermark_conf_min - 1e-6 if key == "confidence" else 0.0
            _validate_score(box.get(key), f"watermark.{key}", lo=lo)
    return tag_count, len(box_list), [mw, mh]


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
    py_paths = [str((ROOT / "python").resolve())]
    if extra_pythonpath is not None:
        py_paths.insert(0, str(extra_pythonpath.resolve()))
    if existing_pp := env.get("PYTHONPATH"):
        py_paths.append(existing_pp)
    env["PYTHONPATH"] = os.pathsep.join(dict.fromkeys(py_paths))
    with tempfile.TemporaryDirectory(prefix="wb-smoke-vision-") as tmp:
        tmp_dir = Path(tmp)
        img_p = generate_synthetic_png(tmp_dir / "synthetic_768.png", side=side)
        mask_p = tmp_dir / "subject_mask.png"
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
        p_in = proc.stdin
        p_out = proc.stdout
        p_err = proc.stderr
        err_buf = cast("list[bytes]", [])
        err_t = threading.Thread(
            target=lambda: [err_buf.append(c) for c in iter(lambda: p_err.read(4096), b"")], daemon=True
        )
        err_t.start()
        try:
            pixai = assets["pixai_onnx"]
            u2 = assets["u2net"]
            wm = assets["watermark_detector"]
            tag_p: dict[str, object] = {
                "imagePath": str(img_p),
                "modelPath": str(model_paths["pixai_onnx"]),
                "configPath": str(model_paths["pixai_config"]),
                "rawThreshold": thresholds.tag_raw,
                "generalThreshold": thresholds.tag_general,
                "preferGpu": prefer_gpu,
            }
            if pixai.input_side:
                tag_p["inputSide"] = pixai.input_side
            if pixai.num_classes:
                tag_p["numClasses"] = pixai.num_classes
            mask_p_req: dict[str, object] = {
                "imagePath": str(img_p),
                "modelPath": str(model_paths["u2net"]),
                "outputMaskPath": str(mask_p),
                **({"inputSide": u2.input_side} if u2.input_side else {}),
            }
            wm_p: dict[str, object] = {
                "imagePath": str(img_p),
                "modelPath": str(model_paths["watermark_detector"]),
                "confidenceMin": thresholds.watermark_conf_min,
                "maxRegions": thresholds.watermark_max_boxes,
                "preferGpu": prefer_gpu,
            }
            if wm.full_side:
                wm_p["fullSide"] = wm.full_side
            if wm.crop_side:
                wm_p["cropSide"] = wm.crop_side
            tag_res = _rpc_call(p_in, p_out, 1, "vision.tag", tag_p)
            mask_res = _rpc_call(p_in, p_out, 2, "vision.subject_mask", mask_p_req)
            wm_res = _rpc_call(p_in, p_out, 3, "vision.detect_watermarks", wm_p)
            valid_sides = {side, *([u2.input_side] if u2.input_side else [320])}
            tag_count, box_count, mask_size = _assert_smoke_outputs(
                tag_res, mask_res, wm_res, mask_p, valid_sides, thresholds
            )
            unload_res = _rpc_call(p_in, p_out, 4, "vision.unload", {"modelKind": "all"})
            if not isinstance(unloaded := unload_res.get("unloaded"), list) or set(cast("list[object]", unloaded)) != {
                "pixai",
                "u2net",
                "watermark",
            }:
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
                "maskSize": mask_size,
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
    for flag, default in (
        ("--manifest", DEFAULT_MANIFEST),
        ("--registry", DEFAULT_REGISTRY),
    ):
        p.add_argument(flag, type=Path, default=default)
    p.add_argument("--cache-dir", "--data-dir", dest="cache_dir", type=Path, default=DEFAULT_CACHE_DIR)
    p.add_argument("--python", default=sys.executable)
    p.add_argument("--worker-module", default="workbench_worker.vision_worker")
    p.add_argument("--user-agent", default=os.environ.get("WORKBENCH_HTTP_USER_AGENT", DEFAULT_USER_AGENT))
    p.add_argument("--download-timeout", type=float, default=300.0)
    for flag in ("--raw-threshold", "--general-threshold", "--confidence-min"):
        p.add_argument(flag, type=float, default=None)
    p.add_argument("--max-regions", type=int, default=None)
    for flag in ("--cpu-only", "--json"):
        p.add_argument(flag, action="store_true")
    args = p.parse_args(argv)
    assets = load_manifest_vision_models(args.manifest)
    th = resolve_thresholds(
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
        thresholds=th,
        prefer_gpu=not bool(args.cpu_only),
    )
    print(json.dumps(summary, indent=2) if args.json else f"[smoke_vision] OK {summary}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
