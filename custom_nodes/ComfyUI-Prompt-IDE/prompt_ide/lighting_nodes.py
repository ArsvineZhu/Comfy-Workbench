"""Modular LoRA block-weight loading and automatic anime skin SSS / shadow-tone grading nodes."""

from __future__ import annotations

import importlib
import json
import logging
import math
import pathlib
from collections.abc import Callable, Mapping, Sequence
from functools import lru_cache
from typing import Protocol, cast

import torch
import torch.nn.functional as F

from .workflow_nodes import InputSpec, linear_to_srgb, srgb_to_linear

logger = logging.getLogger(__name__)

_SRGB_TO_XYZ_ROWS: tuple[tuple[float, float, float], ...] = (
    (0.4124564, 0.3575761, 0.1804375),
    (0.2126729, 0.7151522, 0.0721750),
    (0.0193339, 0.1191920, 0.9503041),
)
_XYZ_TO_SRGB_ROWS: tuple[tuple[float, float, float], ...] = (
    (3.2404548360214087, -1.5371388501025751, -0.4985315468684810),
    (-0.9692663898756538, 1.8760109288424910, 0.041556082346673545),
    (0.05564341960421367, -0.20402585426769818, 1.0572251624579290),
)
_WHITE_D65: tuple[float, float, float] = (
    sum(_SRGB_TO_XYZ_ROWS[0]),
    sum(_SRGB_TO_XYZ_ROWS[1]),
    sum(_SRGB_TO_XYZ_ROWS[2]),
)
_LAB_EPS = 216.0 / 24389.0
_LAB_KAPPA = 24389.0 / 27.0
_LAB_DELTA = 6.0 / 29.0

_PREFERRED_PARSER_DIRS = ("clipseg_rd64_refined",)
_CLIPSEG_SKIN_PROMPTS = ("human skin", "bare skin, legs, thighs, arms, face")
_CLIPSEG_NEG_PROMPTS = ("clothing, fabric, stockings, tights", "hair")


class _ModelPatcherProtocol(Protocol):
    model: object

    def clone(self) -> _ModelPatcherProtocol: ...

    def add_patches(
        self,
        patches: Mapping[object, object],
        strength_patch: float = ...,
        strength_model: float = ...,
    ) -> object: ...


class _ClipProtocol(Protocol):
    cond_stage_model: object

    def clone(self) -> _ClipProtocol: ...

    def add_patches(
        self,
        patches: Mapping[object, object],
        strength_patch: float = ...,
        strength_model: float = ...,
    ) -> object: ...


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


def _patch_bucket(key: object) -> str:
    if isinstance(key, str):
        head = key
    elif isinstance(key, Sequence):
        seq = cast(Sequence[object], key)
        head = str(seq[0]) if seq else ""
    else:
        head = str(key)
    if not head.startswith("diffusion_model."):
        return "clip"
    if ".input_blocks." in head or ".down_blocks." in head:
        return "in"
    if ".middle_block." in head or ".mid_block." in head:
        return "mid"
    if ".output_blocks." in head or ".up_blocks." in head:
        return "out"
    return "other"


def partition_unet_patches(loaded: Mapping[object, object]) -> dict[str, dict[object, object]]:
    """Split loaded ComfyUI LoRA patches into `in`, `mid`, `out`, `other`, and `clip` buckets."""
    buckets: dict[str, dict[object, object]] = {"in": {}, "mid": {}, "out": {}, "other": {}, "clip": {}}
    for key, patch in loaded.items():
        buckets[_patch_bucket(key)][key] = patch
    return buckets


def _call_dict_fn(module: object, name: str, *args: object) -> dict[object, object]:
    fn: object = getattr(module, name, None)
    if not callable(fn):
        raise RuntimeError(f"Expected callable `{name}`")
    raw = fn(*args)
    if not isinstance(raw, Mapping):
        raise TypeError(f"`{name}` must return a mapping")
    return dict(cast(Mapping[object, object], raw))


def _available_loras() -> list[str]:
    try:
        folder_paths = importlib.import_module("folder_paths")
    except ImportError:
        return []
    fn: object = getattr(folder_paths, "get_filename_list", None)
    if not callable(fn):
        return []
    raw = fn("loras")
    if isinstance(raw, list | tuple):
        return [str(item) for item in cast(Sequence[object], raw)]
    return []


class PromptIDELoraBlockWeight:
    """LoRA loader with independent SDXL UNet IN / MID / OUT block scaling."""

    def __init__(self) -> None:
        self._loaded_lora: tuple[str, dict[object, object]] | None = None

    @classmethod
    def INPUT_TYPES(cls) -> dict[str, dict[str, InputSpec]]:
        return {
            "required": {
                "model": ("MODEL",),
                "clip": ("CLIP",),
                "lora_name": (_available_loras(), {"tooltip": "选择 LoRA 文件"}),
                "strength_model": ("FLOAT", {"default": 1.0, "min": -10.0, "max": 10.0, "step": 0.01, "tooltip": "整体 UNet LoRA 强度"}),
                "strength_clip": ("FLOAT", {"default": 1.0, "min": -10.0, "max": 10.0, "step": 0.01, "tooltip": "文本编码器 CLIP LoRA 强度"}),
                "in_weight": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 2.0, "step": 0.05, "tooltip": "IN 输入层（构图与局部特征）权重"}),
                "mid_weight": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 2.0, "step": 0.05, "tooltip": "MID 中间层（主体结构）权重"}),
                "out_weight": (
                    "FLOAT",
                    {
                        "default": 1.0,
                        "min": 0.0,
                        "max": 2.0,
                        "step": 0.05,
                        "tooltip": "OUT 输出层（光影与质感）权重：角色 LoRA 降至 0.55 可保留造型并减少灰褐阴影",
                    },
                ),
            }
        }

    RETURN_TYPES = ("MODEL", "CLIP")
    RETURN_NAMES = ("MODEL", "CLIP")
    FUNCTION = "load_lora"
    CATEGORY = "Prompt IDE"

    def load_lora(
        self,
        model: _ModelPatcherProtocol,
        clip: _ClipProtocol,
        lora_name: str,
        strength_model: float,
        strength_clip: float,
        in_weight: float = 1.0,
        mid_weight: float = 1.0,
        out_weight: float = 1.0,
    ) -> tuple[_ModelPatcherProtocol, _ClipProtocol]:
        s_model = float(strength_model)
        s_clip = float(strength_clip)
        if s_model == 0.0 and s_clip == 0.0:
            return (model, clip)

        folder_paths = importlib.import_module("folder_paths")
        comfy_utils = importlib.import_module("comfy.utils")
        comfy_lora = importlib.import_module("comfy.lora")
        comfy_lora_convert = importlib.import_module("comfy.lora_convert")

        get_path_fn: object = getattr(folder_paths, "get_full_path_or_raise", None)
        if not callable(get_path_fn):
            raise RuntimeError("folder_paths.get_full_path_or_raise is unavailable")
        lora_path = str(get_path_fn("loras", lora_name))

        if self._loaded_lora is not None and self._loaded_lora[0] == lora_path:
            lora = self._loaded_lora[1]
        else:
            lora = _call_dict_fn(comfy_utils, "load_torch_file", lora_path, True)
            self._loaded_lora = (lora_path, lora)

        key_map: dict[object, object] = {}
        if s_model != 0.0:
            key_map = _call_dict_fn(comfy_lora, "model_lora_keys_unet", model.model, key_map)
        if s_clip != 0.0:
            key_map = _call_dict_fn(comfy_lora, "model_lora_keys_clip", clip.cond_stage_model, key_map)

        converted = _call_dict_fn(comfy_lora_convert, "convert_lora", lora)
        loaded = _call_dict_fn(comfy_lora, "load_lora", converted, key_map)
        buckets = partition_unet_patches(loaded)

        out_model = model
        if s_model != 0.0:
            scales = {
                "in": float(in_weight),
                "mid": float(mid_weight),
                "out": float(out_weight),
                "other": 1.0,
            }
            if any(scale != 0.0 and buckets[name] for name, scale in scales.items()):
                cloned_model = model.clone()
                for name, scale in scales.items():
                    patch_group = buckets[name]
                    if scale != 0.0 and patch_group:
                        _ = cloned_model.add_patches(patch_group, s_model * scale)
                out_model = cloned_model

        out_clip = clip
        if s_clip != 0.0 and buckets["clip"]:
            cloned_clip = clip.clone()
            _ = cloned_clip.add_patches(buckets["clip"], s_clip)
            out_clip = cloned_clip

        return (out_model, out_clip)


def linear_rgb_to_lab(linear_rgb: torch.Tensor) -> torch.Tensor:
    """Convert unclipped linear sRGB `(..., 3)` tensor to CIE Lab (D65)."""
    dtype = torch.float64 if linear_rgb.dtype == torch.float64 else torch.float32
    lin = linear_rgb.to(dtype=dtype)
    m_xyz = torch.tensor(_SRGB_TO_XYZ_ROWS, dtype=dtype, device=lin.device)
    white = torch.tensor(_WHITE_D65, dtype=dtype, device=lin.device)
    xyz = lin @ m_xyz.t()
    rel = xyz / white
    ft = torch.where(
        rel > _LAB_EPS,
        torch.pow(rel.clamp(min=_LAB_EPS), 1.0 / 3.0),
        (_LAB_KAPPA * rel + 16.0) / 116.0,
    )
    luma = 116.0 * ft[..., 1] - 16.0
    ch_a = 500.0 * (ft[..., 0] - ft[..., 1])
    ch_b = 200.0 * (ft[..., 1] - ft[..., 2])
    return torch.stack((luma, ch_a, ch_b), dim=-1)


def lab_to_linear_rgb(lab: torch.Tensor) -> torch.Tensor:
    """Convert CIE Lab (D65) `(..., 3)` tensor to unclipped linear sRGB."""
    dtype = torch.float64 if lab.dtype == torch.float64 else torch.float32
    lab_f = lab.to(dtype=dtype)
    fy = (lab_f[..., 0] + 16.0) / 116.0
    fx = lab_f[..., 1] / 500.0 + fy
    fz = fy - lab_f[..., 2] / 200.0
    f3 = torch.stack((fx, fy, fz), dim=-1)
    rel = torch.where(
        f3 > _LAB_DELTA,
        f3 * f3 * f3,
        (116.0 * f3 - 16.0) / _LAB_KAPPA,
    )
    white = torch.tensor(_WHITE_D65, dtype=dtype, device=lab_f.device)
    m_rgb = torch.tensor(_XYZ_TO_SRGB_ROWS, dtype=dtype, device=lab_f.device)
    return (rel * white) @ m_rgb.t()


def compress_chroma_to_linear_srgb(lab: torch.Tensor, steps: int = 20) -> tuple[torch.Tensor, torch.Tensor]:
    """Compress out-of-gamut CIE Lab chroma at fixed `(L*, h_ab)` into linear sRGB `[0, 1]`."""
    linear = lab_to_linear_rgb(lab)
    outside = torch.any((linear < -1e-6) | (linear > 1.0 + 1e-6), dim=-1)
    factors = torch.ones(lab.shape[:-1], dtype=linear.dtype, device=linear.device)
    if not bool(torch.any(outside)):
        return linear.clamp(0.0, 1.0), factors

    req = lab[outside]
    lo = torch.zeros(req.shape[0], dtype=req.dtype, device=req.device)
    hi = torch.ones(req.shape[0], dtype=req.dtype, device=req.device)
    for _ in range(steps):
        mid = 0.5 * (lo + hi)
        cand = torch.stack((req[:, 0], req[:, 1] * mid, req[:, 2] * mid), dim=-1)
        probe = lab_to_linear_rgb(cand)
        fits = torch.all((probe >= -1e-6) & (probe <= 1.0 + 1e-6), dim=-1)
        lo = torch.where(fits, mid, lo)
        hi = torch.where(fits, hi, mid)

    fitted = torch.stack((req[:, 0], req[:, 1] * lo, req[:, 2] * lo), dim=-1)
    linear = linear.clone()
    linear[outside] = lab_to_linear_rgb(fitted)
    factors = factors.clone()
    factors[outside] = lo
    return linear.clamp(0.0, 1.0), factors


def _smoothstep(value: torch.Tensor) -> torch.Tensor:
    t = value.clamp(0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _edge_slope(h0: float, h1: float, m0: float, m1: float) -> float:
    d = ((2.0 * h0 + h1) * m0 - h0 * m1) / (h0 + h1)
    if d * m0 <= 0.0:
        return 0.0
    if m0 * m1 <= 0.0 and abs(d) > abs(3.0 * m0):
        return 3.0 * m0
    return d


def eval_pchip(knots_x: Sequence[float], knots_y: Sequence[float], query: torch.Tensor) -> torch.Tensor:
    """Evaluate a monotone Fritsch-Carlson PCHIP curve natively on a PyTorch tensor."""
    m = len(knots_x)
    if m != len(knots_y) or m < 3:
        raise ValueError("PCHIP curve requires at least 3 matching knots")
    h = [knots_x[i + 1] - knots_x[i] for i in range(m - 1)]
    if any(step <= 0.0 for step in h):
        raise ValueError(f"PCHIP knots must be strictly increasing: {list(knots_x)}")
    delta = [(knots_y[i + 1] - knots_y[i]) / h[i] for i in range(m - 1)]
    slopes = [0.0] * m
    slopes[0] = _edge_slope(h[0], h[1], delta[0], delta[1])
    slopes[-1] = _edge_slope(h[-1], h[-2], delta[-1], delta[-2])
    for k in range(1, m - 1):
        if delta[k - 1] * delta[k] > 0.0:
            w1 = 2.0 * h[k] + h[k - 1]
            w2 = h[k] + 2.0 * h[k - 1]
            slopes[k] = (w1 + w2) / (w1 / delta[k - 1] + w2 / delta[k])

    xt = torch.tensor(knots_x, dtype=query.dtype, device=query.device)
    yt = torch.tensor(knots_y, dtype=query.dtype, device=query.device)
    ht = torch.tensor(h, dtype=query.dtype, device=query.device)
    dt = torch.tensor(slopes, dtype=query.dtype, device=query.device)
    xc = query.clamp(knots_x[0], knots_x[-1])
    idx = torch.searchsorted(xt[1:-1], xc, right=True)
    hk = ht[idx]
    t = (xc - xt[idx]) / hk
    t2 = t * t
    t3 = t2 * t
    return (
        (2.0 * t3 - 3.0 * t2 + 1.0) * yt[idx]
        + (t3 - 2.0 * t2 + t) * hk * dt[idx]
        + (-2.0 * t3 + 3.0 * t2) * yt[idx + 1]
        + (t3 - t2) * hk * dt[idx + 1]
    )


def _grey_closing_2d(channel: torch.Tensor, kernel: int) -> torch.Tensor:
    pad = kernel // 2
    dilated = F.max_pool2d(F.pad(channel, (pad, pad, pad, pad), mode="replicate"), kernel_size=kernel, stride=1)
    return -F.max_pool2d(F.pad(-dilated, (pad, pad, pad, pad), mode="replicate"), kernel_size=kernel, stride=1)


def _box_blur_2d(channel: torch.Tensor, radius: int) -> torch.Tensor:
    if radius <= 0:
        return channel
    k = 2 * radius + 1
    return F.avg_pool2d(F.pad(channel, (radius, radius, radius, radius), mode="reflect"), kernel_size=k, stride=1)


def _guided_filter_2d(guide: torch.Tensor, src: torch.Tensor, radius: int = 8, eps: float = 1e-3) -> torch.Tensor:
    mean_i = _box_blur_2d(guide, radius)
    mean_p = _box_blur_2d(src, radius)
    cov_ip = _box_blur_2d(guide * src, radius) - mean_i * mean_p
    var_i = (_box_blur_2d(guide * guide, radius) - mean_i * mean_i).clamp(min=0.0)
    a = cov_ip / (var_i + eps)
    b = mean_p - a * mean_i
    return (_box_blur_2d(a, radius) * guide + _box_blur_2d(b, radius)).clamp(0.0, 1.0)


def _gaussian_blur_2d(channel: torch.Tensor, sigma: float = 5.0) -> torch.Tensor:
    radius = max(1, math.ceil(2.5 * sigma))
    coords = torch.arange(-radius, radius + 1, dtype=channel.dtype, device=channel.device)
    kernel_1d = torch.exp(-0.5 * (coords / sigma) ** 2)
    kernel_1d = kernel_1d / kernel_1d.sum()
    kh = kernel_1d.view(1, 1, 1, -1)
    kv = kernel_1d.view(1, 1, -1, 1)
    blurred_h = F.conv2d(F.pad(channel, (radius, radius, 0, 0), mode="reflect"), kh)
    return F.conv2d(F.pad(blurred_h, (0, 0, radius, radius), mode="reflect"), kv)


def compute_line_protection_mask(lightness: torch.Tensor, protect_l: float, line_protect: float) -> torch.Tensor:
    """Protect `[0, protect_l]` near-black values plus thin dark anime outlines detected by black-hat closing."""
    l_2d = lightness.unsqueeze(0).unsqueeze(0)
    close3 = _grey_closing_2d(l_2d, 3)
    close5 = _grey_closing_2d(l_2d, 5)
    ridge = torch.maximum(close3 - l_2d, 0.8 * (close5 - l_2d)).clamp(min=0.0)
    darkness = 1.0 - _smoothstep((l_2d - 35.0) / 25.0)
    line_score = ((ridge / 14.0) * darkness * max(0.0, min(1.0, float(line_protect)))).clamp(0.0, 1.0)
    core = (line_score > 0.55).to(dtype=lightness.dtype)
    fringe = (F.max_pool2d(F.pad(core, (1, 1, 1, 1), mode="replicate"), kernel_size=3, stride=1) > 0.0) & (
        ridge > 2.5
    )
    line_mask = torch.where(
        fringe,
        torch.maximum(line_score, torch.full_like(line_score, 0.75 * line_protect)),
        line_score,
    )
    near_black = (l_2d <= float(protect_l)).to(dtype=lightness.dtype)
    return torch.maximum(near_black, line_mask).squeeze(0).squeeze(0).clamp(0.0, 1.0)


def compute_skin_color_gate(
    lightness: torch.Tensor,
    ch_a: torch.Tensor,
    ch_b: torch.Tensor,
    chroma: torch.Tensor,
    hue_deg: torch.Tensor,
    *,
    has_semantic_prior: bool,
) -> torch.Tensor:
    """Return a `[0, 1]` warm-skin gate that strictly rejects green hair, cool white cloth, and dark clothing."""
    warm_hue = _smoothstep((hue_deg - 6.0) / 10.0) * (1.0 - _smoothstep((hue_deg - 76.0) / 14.0))
    chroma_gate = _smoothstep((chroma - 3.0) / 5.0)
    warm_skin = warm_hue * chroma_gate
    if has_semantic_prior:
        highlight_allow = _smoothstep((lightness - 82.0) / 6.0) * (1.0 - _smoothstep((-ch_b - 0.5) / 2.0)) * 0.90
        gate = torch.maximum(warm_skin, highlight_allow)
        luma_floor = _smoothstep((lightness - 18.0) / 12.0)
    else:
        gate = warm_skin * _smoothstep((ch_a - 0.5) / 2.2)
        luma_floor = _smoothstep((lightness - 24.0) / 12.0)
    no_green = 1.0 - _smoothstep((-ch_a - 0.5) / 2.0)
    no_cool_blue = 1.0 - _smoothstep((-ch_b - 1.2) / 2.0) * (1.0 - _smoothstep((ch_a - 4.0) / 3.0))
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


@lru_cache(maxsize=2)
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
            refined = _guided_filter_2d(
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
    """Compute automatic `[0, 1]` skin probability mask combining semantic parsing (when present) and warm-skin gating."""
    lightness, ch_a, ch_b = lab_hwc[..., 0], lab_hwc[..., 1], lab_hwc[..., 2]
    chroma = torch.hypot(ch_a, ch_b)
    hue_deg = torch.remainder(torch.rad2deg(torch.atan2(ch_b, ch_a)), 360.0)
    semantic = _semantic_skin_prob(rgb_hwc, lightness, parser_backend)
    color_gate = compute_skin_color_gate(
        lightness,
        ch_a,
        ch_b,
        chroma,
        hue_deg,
        has_semantic_prior=semantic is not None,
    )
    if semantic is None:
        return color_gate
    return (semantic * color_gate).clamp(0.0, 1.0)


def _enforce_monotone_knots(knots_x: Sequence[float], raw_y: Sequence[float], min_step: float = 0.25) -> list[float]:
    ys = list(raw_y)
    # Index 0 and 1 (0.0 and protect_l) are fixed exact identity endpoints; interior knots sit before white (100.0).
    for idx in range(2, len(ys) - 1):
        floor_y = ys[idx - 1] + min_step
        ceil_y = knots_x[-1] - (len(ys) - 1 - idx) * min_step
        ys[idx] = max(floor_y, min(ys[idx], ceil_y))
    return ys


def _parametric_grade_lch(
    lightness: torch.Tensor,
    chroma: torch.Tensor,
    hue_deg: torch.Tensor,
    skin_alpha: torch.Tensor,
    *,
    protect_l: float,
    shadow_lift: float,
    shadow_warmth: float,
    shadow_chroma: float,
    sss_edge: float,
    tone_preset: str = "corpus_sunlit",
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    span = max(8.0, 82.0 - protect_l)
    interior_x = [protect_l + span * frac for frac in (0.18, 0.36, 0.56, 0.78)]
    knots_x = [0.0, float(protect_l), *interior_x, 82.0, 100.0]

    raw_y = [0.0, float(protect_l)]
    for lx in interior_x:
        u = max(0.0, min(1.0, (lx - protect_l) / span))
        bell = 4.0 * u * math.pow(1.0 - u, 1.45)
        raw_y.append(min(81.5, lx + float(shadow_lift) * 24.0 * bell))
    raw_y.extend([82.0, 100.0])
    knots_y = _enforce_monotone_knots(knots_x, raw_y)

    luma_target = torch.where(
        (lightness <= protect_l) | (lightness >= 82.0),
        lightness,
        eval_pchip(knots_x, knots_y, lightness),
    )

    shadow_band = _smoothstep((lightness - protect_l) / 14.0) * (1.0 - _smoothstep((lightness - 76.0) / 18.0))
    color_conf = _smoothstep((chroma - 2.0) / 6.0)

    if tone_preset == "coral_sss":
        target_hue: float | torch.Tensor = 34.5
        edge_hue_shift = -4.5
    else:
        # Calibrated from the 256-image backlit/sunlit corpus: warm peach shadow (38.5° deep -> 43.0° mid).
        target_hue = 38.5 + 4.5 * _smoothstep((lightness - 55.0) / 14.0)
        edge_hue_shift = 2.5

    shortest_to_target = ((target_hue - hue_deg + 180.0) % 360.0) - 180.0
    warm_delta = (
        shadow_warmth * shadow_band * shortest_to_target.clamp(-32.0, 12.0)
        if shadow_warmth >= 0.0
        else shadow_warmth * shadow_band * 18.0
    )
    chroma_gain = torch.exp(shadow_chroma * 0.58 * shadow_band * color_conf)

    luma_new = luma_target
    chroma_new = chroma * chroma_gain
    hue_new = hue_deg + warm_delta * color_conf

    if sss_edge > 0.0:
        lit = _smoothstep((lightness - 86.0) / 6.0)
        glow_raw = _gaussian_blur_2d(
            (lit * (skin_alpha > 0.25).to(lightness.dtype)).unsqueeze(0).unsqueeze(0),
            sigma=5.0,
        )
        edge_band = (glow_raw.squeeze(0).squeeze(0) * (1.0 - lit) * _smoothstep((lightness - 42.0) / 18.0) * 3.5).clamp(
            0.0, 1.0
        )
        luma_new = torch.where(
            lightness <= protect_l,
            luma_new,
            (luma_new + 3.5 * sss_edge * edge_band).clamp(protect_l, 99.5),
        )
        chroma_new = chroma_new * torch.exp(0.28 * sss_edge * edge_band * _smoothstep((chroma - 2.0) / 4.0))
        hue_new = hue_new + edge_hue_shift * sss_edge * edge_band * _smoothstep((chroma - 2.0) / 4.0)

    return luma_new, chroma_new, hue_new


def _reference_anchors(
    src_lab: torch.Tensor,
    src_mask: torch.Tensor,
    ref_lab: torch.Tensor,
    ref_mask: torch.Tensor,
    protect_l: float,
) -> tuple[list[float], list[float], list[float], list[float]] | None:
    src_sel = (src_mask > 0.35) & (src_lab[..., 0] > protect_l + 2.0)
    ref_sel = (ref_mask > 0.35) & (ref_lab[..., 0] > protect_l + 2.0)
    ref_cnt = int(ref_sel.sum().item())
    if int(src_sel.sum().item()) < 128 or ref_cnt < 128:
        return None
    if (ref_cnt / max(1, ref_mask.numel())) < 0.03:
        return None

    s_luma = src_lab[..., 0][src_sel]
    s_a = src_lab[..., 1][src_sel]
    s_b = src_lab[..., 2][src_sel]
    r_luma = ref_lab[..., 0][ref_sel]
    r_a = ref_lab[..., 1][ref_sel]
    r_b = ref_lab[..., 2][ref_sel]
    if float(torch.median(r_luma).item()) < 65.0:
        return None

    q_bounds = [0.0, 0.20, 0.40, 0.62, 0.84, 1.0]
    q_mids = torch.tensor([0.10, 0.30, 0.51, 0.73, 0.92], dtype=torch.float64, device=src_lab.device)
    s_qs = [float(val.item()) for val in torch.quantile(s_luma.to(torch.float64), q_mids)]
    r_qs = [float(val.item()) for val in torch.quantile(r_luma.to(torch.float64), q_mids)]

    sx: list[float] = []
    ry: list[float] = []
    cgains: list[float] = []
    dhues: list[float] = []
    s_edges = torch.quantile(s_luma.to(torch.float64), torch.tensor(q_bounds, dtype=torch.float64, device=src_lab.device))
    r_edges = torch.quantile(r_luma.to(torch.float64), torch.tensor(q_bounds, dtype=torch.float64, device=ref_lab.device))

    for i in range(5):
        sm = (s_luma >= s_edges[i]) & (s_luma <= s_edges[i + 1])
        rm = (r_luma >= r_edges[i]) & (r_luma <= r_edges[i + 1])
        if int(sm.sum().item()) < 8 or int(rm.sum().item()) < 8:
            continue
        sl_m = s_qs[i]
        rl_m = max(r_qs[i], min(sl_m, 66.0))
        if sx and sl_m <= sx[-1] + 0.5:
            continue
        sma, smb = float(s_a[sm].mean().item()), float(s_b[sm].mean().item())
        rma, rmb = float(r_a[rm].mean().item()), float(r_b[rm].mean().item())
        sc = math.hypot(sma, smb)
        rc = math.hypot(rma, rmb)
        if sc < 1e-3:
            continue
        sh = math.degrees(math.atan2(smb, sma)) % 360.0
        rh = math.degrees(math.atan2(rmb, rma)) % 360.0
        dh = ((rh - sh + 180.0) % 360.0) - 180.0 if (sc >= 8.0 and rc >= 2.0) else 0.0
        sx.append(sl_m)
        ry.append(rl_m)
        cgains.append(max(-0.8, min(0.9, math.log(max(rc, 1e-3) / sc))))
        dhues.append(max(-45.0, min(45.0, dh)))

    if len(sx) < 2 or sx[0] <= protect_l + 0.25 or sx[-1] >= 99.5:
        return None
    kx = [0.0, float(protect_l), *sx, 100.0]
    ky = _enforce_monotone_knots(kx, [0.0, float(protect_l), *ry, 100.0])
    return kx, ky, [0.0, 0.0, *cgains, 0.0], [0.0, 0.0, *dhues, 0.0]


def sanitize_style_reference_rgb(
    rgb_hwc: torch.Tensor,
    *,
    mode: str = "strip_accents",
    accent_suppress: float = 0.95,
    dark_chroma_cap: float = 0.35,
) -> torch.Tensor:
    """Uniformly tame vivid non-skin accent hues and hyper-saturated outfits while preserving sunlit skin tones and ambient air."""
    if mode == "original":
        return rgb_hwc
    linear = srgb_to_linear(rgb_hwc.to(torch.float32))
    if mode == "grayscale":
        lum = (0.2126729 * linear[..., 0] + 0.7151522 * linear[..., 1] + 0.0721750 * linear[..., 2]).clamp(0.0, 1.0)
        return linear_to_srgb(lum.unsqueeze(-1).expand_as(linear)).to(dtype=rgb_hwc.dtype)

    lab = linear_rgb_to_lab(linear)
    lightness, ch_a, ch_b = lab[..., 0], lab[..., 1], lab[..., 2]
    chroma = torch.hypot(ch_a, ch_b)
    hue = torch.remainder(torch.rad2deg(torch.atan2(ch_b, ch_a)), 360.0)

    warm_keep = (
        _smoothstep((hue - 8.0) / 10.0)
        * (1.0 - _smoothstep((hue - 68.0) / 14.0))
        * _smoothstep((lightness - 42.0) / 16.0)
    )
    supp = max(0.0, min(1.0, float(accent_suppress)))
    cap = max(0.0, min(1.0, float(dark_chroma_cap)))
    dark_atten = cap + (1.0 - cap) * _smoothstep((lightness - 46.0) / 16.0)
    warm_raw = chroma * dark_atten

    warm_knee = 18.0
    warm_headroom = max(1e-3, 8.0 + (1.0 - supp) * 24.0)
    warm_c = torch.where(
        warm_raw <= warm_knee,
        warm_raw,
        warm_knee + warm_headroom * torch.tanh((warm_raw - warm_knee) / warm_headroom),
    )

    # Uniform soft-knee ceiling across all non-skin hues preserves subtle ambient air (C* < 7)
    # so CLIP-Vision retains white balance while taming any vivid outfit/background accent color.
    c_cap = max(1e-3, 7.0 + (1.0 - supp) * 24.0)
    non_warm_c = c_cap * torch.tanh(chroma / c_cap)

    out_c = warm_keep * warm_c + (1.0 - warm_keep) * non_warm_c
    scale = torch.where(chroma > 1e-4, out_c / chroma.clamp(min=1e-4), torch.ones_like(chroma))
    out_lab = torch.stack((lightness, ch_a * scale, ch_b * scale), dim=-1)
    linear_out, _ = compress_chroma_to_linear_srgb(out_lab)
    return linear_to_srgb(linear_out).to(dtype=rgb_hwc.dtype)


class PromptIDEStyleRefSanitize:
    """Suppress vivid non-skin accent hues from style references while keeping sunlit skin tones and luminance."""

    @classmethod
    def INPUT_TYPES(cls) -> dict[str, dict[str, InputSpec]]:
        return {
            "required": {
                "image": ("IMAGE",),
                "mode": (
                    ["strip_accents", "original", "grayscale"],
                    {"default": "strip_accents", "tooltip": "strip_accents 压制非肤色强调色；original 原图直通；grayscale 转线性灰度"},
                ),
                "accent_suppress": ("FLOAT", {"default": 0.95, "min": 0.0, "max": 1.0, "step": 0.05, "tooltip": "非肤色背景/衣饰色彩压制力度"}),
                "dark_chroma_cap": ("FLOAT", {"default": 0.35, "min": 0.0, "max": 1.0, "step": 0.05, "tooltip": "暗部暖色残余色度保留上限"}),
            }
        }

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("IMAGE",)
    FUNCTION = "sanitize"
    CATEGORY = "Prompt IDE"

    def sanitize(
        self,
        image: torch.Tensor,
        mode: str = "strip_accents",
        accent_suppress: float = 0.95,
        dark_chroma_cap: float = 0.35,
    ) -> tuple[torch.Tensor]:
        if mode == "original":
            return (image,)
        if image.ndim != 4 or image.shape[-1] < 3:
            raise ValueError("输入图像必须使用 B×H×W×C（至少 3 通道）的 IMAGE 格式")
        channels = image.shape[-1]
        out_frames: list[torch.Tensor] = []
        for idx in range(image.shape[0]):
            rgb = image[idx, ..., :3]
            cleaned = sanitize_style_reference_rgb(
                rgb,
                mode=mode,
                accent_suppress=accent_suppress,
                dark_chroma_cap=dark_chroma_cap,
            )
            if channels > 3:
                out_frames.append(torch.cat((cleaned, image[idx, ..., 3:]), dim=-1))
            else:
                out_frames.append(cleaned)
        return (torch.stack(out_frames, dim=0),)


def _apply_filmic_tone_and_halation(
    linear_rgb: torch.Tensor,
    skin_mask: torch.Tensor,
    line_mask: torch.Tensor,
    *,
    strength: float,
    shadow_floor: float,
    highlight_rolloff: float,
    sun_halation: float,
) -> torch.Tensor:
    sf = max(0.0, min(1.0, float(shadow_floor))) * strength
    hr = max(0.0, min(1.0, float(highlight_rolloff))) * strength
    sh_amt = max(0.0, min(1.0, float(sun_halation))) * strength
    if sf == 0.0 and hr == 0.0 and sh_amt == 0.0:
        return linear_rgb

    out_lin = linear_rgb
    lab = linear_rgb_to_lab(out_lin)
    lightness, ch_a, ch_b = lab[..., 0], lab[..., 1], lab[..., 2]

    floor_l = 0.0
    if sf > 0.0:
        img_p1 = float(torch.quantile(lightness.reshape(-1).to(torch.float32), 0.01).item())
        target_p1 = 11.0 + 8.0 * max(0.0, min(1.0, float(shadow_floor)))
        deficit = max(0.0, target_p1 - img_p1)
        floor_l = min(sf * 14.0, deficit * 1.15)
    sf_eff = floor_l / 14.0

    if floor_l > 0.0 or hr > 0.0:
        y12 = 12.0 + floor_l * 0.66
        y24 = 24.0 + floor_l * 0.32
        y95 = 95.0 - 2.4 * hr
        ceil_l = 100.0 - 3.8 * hr
        kx = [0.0, 12.0, 24.0, 36.0, 65.0, 90.0, 95.0, 100.0]
        ky = [floor_l, y12, y24, 36.0, 65.0, 90.0, y95, ceil_l]
        mapped_l = eval_pchip(kx, ky, lightness)

        # Keep thin dark outlines sharp over skin while gently lifting matte blacks everywhere.
        toe_w = 1.0 - _smoothstep(lightness / 36.0)
        line_damp = torch.where(lightness <= 20.0, torch.ones_like(line_mask), 1.0 - 0.55 * line_mask)
        new_l = lightness + (mapped_l - lightness) * line_damp

        hi_w = _smoothstep((lightness - 91.0) / 6.0) * hr
        new_a = ch_a + 1.2 * hi_w
        new_b = ch_b - sf_eff * 3.0 * toe_w * (1.0 - skin_mask) + 2.6 * hi_w
        toned_lab = torch.stack((new_l, new_a, new_b), dim=-1)
        out_lin, _ = compress_chroma_to_linear_srgb(toned_lab)

    if sh_amt > 0.0:
        l_for_sun = lightness
        sun_core = _smoothstep((l_for_sun - 90.0) / 5.0)
        h, w = l_for_sun.shape[0], l_for_sun.shape[1]
        min_dim = min(h, w)
        sigma1 = max(4.0, 0.008 * min_dim)
        sigma2 = max(10.0, 0.020 * min_dim)
        sun_2d = sun_core.unsqueeze(0).unsqueeze(0)
        halo = (0.60 * _gaussian_blur_2d(sun_2d, sigma=sigma1) + 0.40 * _gaussian_blur_2d(sun_2d, sigma=sigma2)).squeeze(
            0
        ).squeeze(0)
        mask = (1.0 - sun_core) * _smoothstep((l_for_sun - 28.0) / 24.0) * (1.0 - line_mask) * (0.45 + 0.55 * skin_mask)
        bloom_amp = sh_amt * 0.26 * halo * mask
        apricot_tint = torch.tensor((1.0, 0.44, 0.26), dtype=out_lin.dtype, device=out_lin.device).view(1, 1, 3)
        out_lin = (out_lin + bloom_amp.unsqueeze(-1) * apricot_tint).clamp(0.0, 1.0)

    return out_lin


def grade_skin_rgb(
    rgb_hwc: torch.Tensor,
    *,
    strength: float = 0.75,
    shadow_lift: float = 0.45,
    shadow_warmth: float = 0.45,
    shadow_chroma: float = 0.35,
    sss_edge: float = 0.30,
    protect_l: float = 15.0,
    line_protect: float = 0.85,
    parser_backend: str = "auto",
    reference_hwc: torch.Tensor | None = None,
    reference_match: float = 0.0,
    tone_preset: str = "corpus_sunlit",
    sun_halation: float = 0.35,
    shadow_floor: float = 0.30,
    highlight_rolloff: float = 0.25,
) -> tuple[torch.Tensor, torch.Tensor]:
    """Grade one `(H, W, 3)` sRGB `[0, 1]` frame inside automatically isolated skin regions plus optical filmic finish."""
    s = max(0.0, min(1.0, float(strength)))
    if s == 0.0:
        zeros = torch.zeros(rgb_hwc.shape[:2], dtype=torch.float32, device=rgb_hwc.device)
        return rgb_hwc, zeros

    linear_orig = srgb_to_linear(rgb_hwc.to(torch.float32))
    lab = linear_rgb_to_lab(linear_orig)
    lightness, ch_a, ch_b = lab[..., 0], lab[..., 1], lab[..., 2]
    chroma = torch.hypot(ch_a, ch_b)
    hue_deg = torch.remainder(torch.rad2deg(torch.atan2(ch_b, ch_a)), 360.0)

    skin_mask = compute_auto_skin_mask(rgb_hwc, lab, parser_backend=parser_backend)
    line_mask = compute_line_protection_mask(lightness, protect_l=protect_l, line_protect=line_protect)
    alpha = (skin_mask * (1.0 - line_mask) * s).clamp(0.0, 1.0)
    active = (alpha > 1e-4) & (lightness > float(protect_l))

    blended_linear = linear_orig
    if bool(torch.any(active)):
        p_luma, p_chroma, p_hue = _parametric_grade_lch(
            lightness,
            chroma,
            hue_deg,
            skin_mask,
            protect_l=float(protect_l),
            shadow_lift=float(shadow_lift),
            shadow_warmth=float(shadow_warmth),
            shadow_chroma=float(shadow_chroma),
            sss_edge=float(sss_edge),
            tone_preset=tone_preset,
        )

        ref_blend = max(0.0, min(1.0, float(reference_match)))
        if reference_hwc is not None and ref_blend > 0.0:
            ref_linear = srgb_to_linear(reference_hwc.to(device=rgb_hwc.device, dtype=torch.float32))
            ref_lab = linear_rgb_to_lab(ref_linear)
            ref_mask = compute_auto_skin_mask(
                reference_hwc.to(rgb_hwc.device, torch.float32),
                ref_lab,
                parser_backend=parser_backend,
            )
            anchors = _reference_anchors(lab, skin_mask, ref_lab, ref_mask, float(protect_l))
            if anchors is not None:
                kx, ky, kgain, kdh = anchors
                ref_luma = torch.where(lightness <= protect_l, lightness, eval_pchip(kx, ky, lightness))
                conf = _smoothstep((chroma - 2.0) / 6.0)
                ref_chroma = chroma * torch.exp(conf * eval_pchip(kx, kgain, lightness))
                ref_hue = hue_deg + conf * eval_pchip(kx, kdh, lightness)
                p_luma = p_luma * (1.0 - ref_blend) + ref_luma * ref_blend
                p_chroma = p_chroma * (1.0 - ref_blend) + ref_chroma * ref_blend
                diff_h = ((ref_hue - p_hue + 180.0) % 360.0) - 180.0
                p_hue = p_hue + ref_blend * diff_h

        h_rad = torch.deg2rad(p_hue)
        graded_lab = torch.stack((p_luma, p_chroma * torch.cos(h_rad), p_chroma * torch.sin(h_rad)), dim=-1)
        linear_graded, _ = compress_chroma_to_linear_srgb(graded_lab)
        mix = alpha.unsqueeze(-1)
        blended_linear = linear_orig * (1.0 - mix) + linear_graded * mix

    blended_linear = _apply_filmic_tone_and_halation(
        blended_linear,
        skin_mask,
        line_mask,
        strength=s,
        shadow_floor=shadow_floor,
        highlight_rolloff=highlight_rolloff,
        sun_halation=sun_halation,
    )
    out_rgb = linear_to_srgb(blended_linear).to(dtype=rgb_hwc.dtype)
    return out_rgb, (skin_mask * (1.0 - line_mask)).clamp(0.0, 1.0)


class PromptIDESkinLightingGrade:
    """Automatic semantic skin segmentation + black-protected CIE LCh / SSS / halation grading node."""

    @classmethod
    def INPUT_TYPES(cls) -> dict[str, dict[str, InputSpec]]:
        return {
            "required": {
                "image": ("IMAGE",),
                "enabled": ("BOOLEAN", {"default": False, "tooltip": "开启肌肤光色与次表面散射校正"}),
                "strength": ("FLOAT", {"default": 0.75, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "整体校色混合强度"}),
                "shadow_lift": ("FLOAT", {"default": 0.45, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "提亮肤色暗部（消除偏暗死灰）"}),
                "shadow_warmth": ("FLOAT", {"default": 0.45, "min": -1.0, "max": 1.0, "step": 0.01, "tooltip": "向肤色阴影注入桃粉暖红散射"}),
                "shadow_chroma": ("FLOAT", {"default": 0.35, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "提升肤色阴影色彩饱和与通透度"}),
                "sss_edge": ("FLOAT", {"default": 0.30, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "明暗交界次表面散射红润边缘"}),
                "protect_l": ("FLOAT", {"default": 15.0, "min": 0.0, "max": 35.0, "step": 0.5, "tooltip": "极暗线稿不提亮的明度保护阈值"}),
                "line_protect": ("FLOAT", {"default": 0.85, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "细暗线稿与眼部轮廓锐度保护"}),
                "parser_backend": (["auto", "clipseg", "color_gate"], {"default": "auto", "tooltip": "皮肤区域识别引擎（推荐 auto 自动优先 CLIPSeg）"}),
            },
            "optional": {
                "reference_image": ("IMAGE",),
                "reference_match": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "向参考图肤色亮部/阴影分布对齐的权重"}),
                "tone_preset": (["corpus_sunlit", "coral_sss"], {"default": "corpus_sunlit", "tooltip": "corpus_sunlit 高光阳光肌预设；coral_sss 强桃粉次表面散射"}),
                "sun_halation": ("FLOAT", {"default": 0.35, "min": 0.0, "max": 1.0, "step": 0.05, "tooltip": "高光边缘光学暖杏红晕染"}),
                "shadow_floor": ("FLOAT", {"default": 0.30, "min": 0.0, "max": 1.0, "step": 0.05, "tooltip": "仅在暗部过死时自适应抬升黑位避免死黑"}),
                "highlight_rolloff": ("FLOAT", {"default": 0.25, "min": 0.0, "max": 1.0, "step": 0.05, "tooltip": "高光肩部奶油感柔化防止死白过曝"}),
            },
        }

    RETURN_TYPES = ("IMAGE", "MASK")
    RETURN_NAMES = ("IMAGE", "SKIN_MASK")
    FUNCTION = "grade"
    CATEGORY = "Prompt IDE"

    def grade(
        self,
        image: torch.Tensor,
        enabled: bool,
        strength: float,
        shadow_lift: float,
        shadow_warmth: float,
        shadow_chroma: float,
        sss_edge: float,
        protect_l: float,
        line_protect: float,
        parser_backend: str = "auto",
        reference_image: torch.Tensor | None = None,
        reference_match: float = 0.0,
        tone_preset: str = "corpus_sunlit",
        sun_halation: float = 0.35,
        shadow_floor: float = 0.30,
        highlight_rolloff: float = 0.25,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        if image.ndim != 4 or image.shape[-1] < 3:
            raise ValueError("输入图像必须使用 B×H×W×C（至少 3 通道）的 IMAGE 格式")
        batch, height, width, channels = image.shape
        if not enabled or float(strength) == 0.0:
            empty_mask = torch.zeros((batch, height, width), dtype=torch.float32, device=image.device)
            return (image, empty_mask)

        out_frames: list[torch.Tensor] = []
        mask_frames: list[torch.Tensor] = []
        for idx in range(batch):
            rgb = image[idx, ..., :3]
            ref_rgb: torch.Tensor | None = None
            if reference_image is not None and reference_image.ndim == 4 and reference_image.shape[0] > 0:
                ref_idx = min(idx, reference_image.shape[0] - 1)
                ref_rgb = reference_image[ref_idx, ..., :3]
            graded_rgb, skin_mask = grade_skin_rgb(
                rgb,
                strength=strength,
                shadow_lift=shadow_lift,
                shadow_warmth=shadow_warmth,
                shadow_chroma=shadow_chroma,
                sss_edge=sss_edge,
                protect_l=protect_l,
                line_protect=line_protect,
                parser_backend=parser_backend,
                reference_hwc=ref_rgb,
                reference_match=reference_match,
                tone_preset=tone_preset,
                sun_halation=sun_halation,
                shadow_floor=shadow_floor,
                highlight_rolloff=highlight_rolloff,
            )
            if channels > 3:
                out_frames.append(torch.cat((graded_rgb, image[idx, ..., 3:]), dim=-1))
            else:
                out_frames.append(graded_rgb)
            mask_frames.append(skin_mask)

        return (torch.stack(out_frames, dim=0), torch.stack(mask_frames, dim=0))
