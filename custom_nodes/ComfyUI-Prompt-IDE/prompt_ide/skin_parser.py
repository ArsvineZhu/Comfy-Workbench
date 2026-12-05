"""Offline CLIPSeg skin parser discovery and warm-skin Lab color gating."""

from __future__ import annotations

import importlib
import json
import logging
import pathlib
from collections.abc import Callable, Mapping, Sequence
from functools import lru_cache
from typing import cast

import torch
import torch.nn.functional as F

from .color import guided_filter_2d, smoothstep

logger = logging.getLogger(__name__)

_PREFERRED_PARSER_DIRS = ("clipseg_rd64_refined",)
_CLIPSEG_SKIN_PROMPTS = ("human skin", "bare skin, legs, thighs, arms, face")
_CLIPSEG_NEG_PROMPTS = ("clothing, fabric, stockings, tights", "hair")


class _CLIPSegAdapter:
    """Typed runtime adapter around transformers CLIPSeg models loaded offline."""

    def __init__(self, raw: object) -> None:
        if not callable(raw):
            raise TypeError("Loaded object does not satisfy CLIPSeg model contract")
        self._raw = raw

    def to(self, *, device: torch.device, dtype: torch.dtype) -> _CLIPSegAdapter:
        to_fn: object = object.__getattribute__(self._raw, "to")
        if not callable(to_fn):
            raise TypeError("Model `.to` is not callable")
        return _CLIPSegAdapter(to_fn(device=device, dtype=dtype))

    def eval(self) -> _CLIPSegAdapter:
        eval_fn: object = object.__getattribute__(self._raw, "eval")
        if not callable(eval_fn):
            raise TypeError("Model `.eval` is not callable")
        return _CLIPSegAdapter(eval_fn())

    def logits(self, model_inputs: Mapping[str, torch.Tensor]) -> torch.Tensor:
        out: object = self._raw(**model_inputs)
        raw_logits: object = getattr(out, "logits", None)
        if not isinstance(raw_logits, torch.Tensor):
            raise TypeError("CLIPSeg output missing Tensor logits")
        return raw_logits


def is_clipseg_parser_dir(model_dir: pathlib.Path) -> bool:
    """Return True if a local `models/parsing/*` directory contains a CLIPSeg model."""
    cfg_path = model_dir / "config.json"
    if not cfg_path.is_file():
        return False
    try:
        raw: object = json.loads(cfg_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if not isinstance(raw, Mapping):
        return False
    data = cast(Mapping[object, object], raw)
    model_type = str(data.get("model_type", "")).strip().lower()
    archs_raw = data.get("architectures")
    archs = (
        [str(item).lower() for item in cast(Sequence[object], archs_raw)]
        if isinstance(archs_raw, Sequence) and not isinstance(archs_raw, str)
        else []
    )
    return model_type == "clipseg" or any("clipseg" in a for a in archs)


def _estimate_dim_cool_compensation(
    lightness: torch.Tensor,
    ch_a: torch.Tensor,
    ch_b: torch.Tensor,
    chroma: torch.Tensor,
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    h, w = lightness.shape
    bh, bw = max(1, h // 7), max(1, w // 7)
    border = torch.zeros((h, w), dtype=torch.bool, device=lightness.device)
    border[:bh, :] = True
    border[-bh:, :] = True
    border[:, :bw] = True
    border[:, -bw:] = True

    border_sel = border & (chroma <= 55.0)
    if not bool(border_sel.any()):
        border_sel = border
    bg_l50 = torch.median(lightness[border_sel])

    cast_sel = border & (lightness >= 4.0) & (lightness <= 92.0) & (chroma <= 48.0)
    if int(cast_sel.sum().item()) < 16:
        cast_sel = (lightness >= 4.0) & (lightness <= 92.0) & (chroma <= 45.0)
    if int(cast_sel.sum().item()) < 16:
        zeros = torch.zeros((), dtype=lightness.dtype, device=lightness.device)
        return zeros, zeros, zeros
    amb_a = torch.median(ch_a[cast_sel])
    amb_b = torch.median(ch_b[cast_sel])
    dark_factor = ((48.0 - bg_l50) / 22.0).clamp(0.0, 1.0)
    cool_factor = ((60.0 - bg_l50) / 14.0).clamp(0.0, 1.0) * ((-amb_b - 3.5) / 12.0).clamp(0.0, 1.0)
    dim_cool = torch.maximum(dark_factor, cool_factor)
    shift_a = (0.55 * dim_cool * amb_a.clamp(max=0.0)).clamp(-12.0, 0.0)
    shift_b = (0.72 * dim_cool * amb_b.clamp(max=0.0)).clamp(-18.0, 0.0)
    return dim_cool, shift_a, shift_b


def compute_skin_color_gate(
    lightness: torch.Tensor,
    ch_a: torch.Tensor,
    ch_b: torch.Tensor,
    chroma: torch.Tensor,
    *,
    has_semantic_prior: bool,
) -> torch.Tensor:
    """Return a `[0, 1]` warm-skin gate rejecting green hair, cool white cloth, and dark clothing."""
    dim_cool, shift_a, shift_b = _estimate_dim_cool_compensation(lightness, ch_a, ch_b, chroma)
    det_a = ch_a - shift_a
    det_b = ch_b - shift_b
    det_c = torch.hypot(det_a, det_b)
    det_h = torch.remainder(torch.rad2deg(torch.atan2(det_b, det_a)), 360.0)

    warm_hue = smoothstep((det_h - 6.0) / 10.0) * (1.0 - smoothstep((det_h - 76.0) / 14.0))
    chroma_gate = smoothstep((det_c - 3.0) / 5.0)
    warm_skin = warm_hue * chroma_gate
    if has_semantic_prior:
        highlight_allow = smoothstep((lightness - 82.0) / 6.0) * (1.0 - smoothstep((-det_b - 0.5) / 2.0)) * 0.90
        gate = torch.maximum(warm_skin, highlight_allow)
        luma_floor = smoothstep((lightness - (18.0 - 4.0 * dim_cool)) / 12.0)
    else:
        gate = warm_skin * smoothstep((det_a - 0.5) / 2.2)
        luma_floor = smoothstep((lightness - (24.0 - 8.0 * dim_cool)) / 12.0)
    no_green = 1.0 - smoothstep((-det_a - 0.5) / 2.0)
    no_cool_blue = 1.0 - smoothstep((-det_b - 1.2) / 2.0) * (1.0 - smoothstep((det_a - 4.0) / 3.0))
    return (gate * luma_floor * no_green * no_cool_blue).clamp(0.0, 1.0)


def _find_local_parser_dirs() -> list[pathlib.Path]:
    roots: list[pathlib.Path] = []
    try:
        folder_paths = importlib.import_module("folder_paths")
        models_dir: object = getattr(folder_paths, "models_dir", None)
        if isinstance(models_dir, str | pathlib.Path):
            roots.append(pathlib.Path(models_dir) / "parsing")
    except ImportError:
        pass
    if not roots:
        return []
    candidates: list[pathlib.Path] = []
    for base in roots:
        if not base.is_dir():
            continue
        for preferred in _PREFERRED_PARSER_DIRS:
            sub = base / preferred
            if (sub / "config.json").is_file() and (sub / "model.safetensors").is_file():
                candidates.append(sub)
        for sub in sorted(base.iterdir()):
            if (
                sub.is_dir()
                and sub not in candidates
                and (sub / "config.json").is_file()
                and (sub / "model.safetensors").is_file()
            ):
                candidates.append(sub)
    return candidates


def _wrap_processor(proc: Callable[..., object]) -> Callable[..., Mapping[str, torch.Tensor]]:
    def _run(**kwargs: object) -> Mapping[str, torch.Tensor]:
        out = proc(**kwargs)
        if not isinstance(out, Mapping):
            raise TypeError("Vision processor did not return a tensor mapping")
        result: dict[str, torch.Tensor] = {}
        for k, v in cast(Mapping[object, object], out).items():
            if isinstance(v, torch.Tensor):
                result[str(k)] = v
        return result

    return _run


@lru_cache(maxsize=1)
def _load_cached_clipseg(
    model_dir_str: str,
    device_str: str,
    dtype_str: str,
) -> tuple[Callable[..., Mapping[str, torch.Tensor]], _CLIPSegAdapter]:
    transformers = importlib.import_module("transformers")
    proc_cls = getattr(transformers, "CLIPSegProcessor", None)
    model_cls = getattr(transformers, "CLIPSegForImageSegmentation", None)
    if proc_cls is None or model_cls is None:
        raise RuntimeError("transformers CLIPSeg classes are unavailable")
    proc_from = getattr(proc_cls, "from_pretrained", None)
    model_from = getattr(model_cls, "from_pretrained", None)
    if not callable(proc_from) or not callable(model_from):
        raise RuntimeError("transformers CLIPSeg.from_pretrained is unavailable")

    processor_obj = proc_from(model_dir_str, local_files_only=True)
    if not callable(processor_obj):
        raise RuntimeError("CLIPSegProcessor is not callable")
    device = torch.device(device_str)
    dtype = torch.float16 if dtype_str == "float16" else torch.float32
    model_obj = model_from(model_dir_str, local_files_only=True)
    model_proto = _CLIPSegAdapter(model_obj).to(device=device, dtype=dtype).eval()
    return _wrap_processor(processor_obj), model_proto


def _resolve_inference_device(fallback: torch.device) -> torch.device:
    try:
        mm = importlib.import_module("comfy.model_management")
        fn = getattr(mm, "get_torch_device", None)
        if callable(fn):
            dev = fn()
            if isinstance(dev, torch.device):
                return dev
    except ImportError:
        pass
    return fallback


def _semantic_skin_prob(rgb_hwc: torch.Tensor, guide_l: torch.Tensor, backend: str) -> torch.Tensor | None:
    if backend == "color_gate":
        return None
    candidates = [model_dir for model_dir in _find_local_parser_dirs() if is_clipseg_parser_dir(model_dir)]
    if not candidates:
        if backend == "clipseg":
            logger.warning("Requested parser_backend='clipseg' but no local CLIPSeg model found; using color_gate.")
        return None
    try:
        pil_mod = importlib.import_module("PIL.Image")
    except ImportError:
        return None
    from_array = getattr(pil_mod, "fromarray", None)
    if not callable(from_array):
        return None

    device = _resolve_inference_device(rgb_hwc.device)
    dtype = torch.float16 if device.type == "cuda" else torch.float32
    dtype_str = "float16" if dtype == torch.float16 else "float32"
    u8 = (rgb_hwc.detach().clamp(0.0, 1.0) * 255.0).round().to(torch.uint8).cpu().numpy()
    pil_img = from_array(u8)
    h, w = rgb_hwc.shape[0], rgb_hwc.shape[1]

    for model_dir in candidates:
        try:
            processor, model = _load_cached_clipseg(str(model_dir), str(device), dtype_str)
            all_prompts = [*_CLIPSEG_SKIN_PROMPTS, *_CLIPSEG_NEG_PROMPTS]
            raw_inputs = processor(
                text=all_prompts,
                images=[pil_img] * len(all_prompts),
                padding=True,
                return_tensors="pt",
            )
            prepared = {
                key: (val.to(device=device, dtype=dtype) if val.is_floating_point() else val.to(device=device))
                for key, val in raw_inputs.items()
            }
            logits = model.logits(prepared).float()
            if logits.ndim == 2:
                logits = logits.unsqueeze(0)
            probs = torch.sigmoid(logits).unsqueeze(1)
            upsampled = F.interpolate(probs, size=(h, w), mode="bilinear", align_corners=False).squeeze(1)
            pos_prob = 0.65 * upsampled[0] + 0.35 * upsampled[1]
            skin_prob = (pos_prob * (1.0 - 0.75 * upsampled[2]) * (1.0 - 0.65 * upsampled[3])).clamp(0.0, 1.0)
            refined = guided_filter_2d(
                (guide_l / 100.0).unsqueeze(0).unsqueeze(0),
                skin_prob.to(device=rgb_hwc.device, dtype=torch.float32).unsqueeze(0).unsqueeze(0),
                radius=8,
                eps=1e-3,
            )
            return refined.squeeze(0).squeeze(0).clamp(0.0, 1.0)
        except (OSError, RuntimeError, ValueError, TypeError) as exc:
            logger.warning("CLIPSeg skin parser `%s` skipped: %s", model_dir.name, exc)
    return None


def compute_auto_skin_mask(
    rgb_hwc: torch.Tensor,
    lab_hwc: torch.Tensor,
    *,
    parser_backend: str = "auto",
) -> torch.Tensor:
    """Compute automatic `[0, 1]` skin probability mask from semantic parsing and warm-skin gating."""
    lightness, ch_a, ch_b = lab_hwc[..., 0], lab_hwc[..., 1], lab_hwc[..., 2]
    chroma = torch.hypot(ch_a, ch_b)
    semantic = _semantic_skin_prob(rgb_hwc, lightness, parser_backend)
    color_gate = compute_skin_color_gate(
        lightness,
        ch_a,
        ch_b,
        chroma,
        has_semantic_prior=semantic is not None,
    )
    if semantic is None:
        return color_gate
    return (semantic * color_gate).clamp(0.0, 1.0)
