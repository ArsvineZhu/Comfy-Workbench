"""Modular LoRA loader with independent SDXL UNet IN / MID / OUT block scaling."""

from __future__ import annotations

import importlib
from collections.abc import Mapping, Sequence
from typing import Protocol, cast

from ._types import InputSpec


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
                "strength_model": (
                    "FLOAT",
                    {"default": 1.0, "min": -10.0, "max": 10.0, "step": 0.01, "tooltip": "整体 UNet LoRA 强度"},
                ),
                "strength_clip": (
                    "FLOAT",
                    {"default": 1.0, "min": -10.0, "max": 10.0, "step": 0.01, "tooltip": "文本编码器 CLIP LoRA 强度"},
                ),
                "in_weight": (
                    "FLOAT",
                    {
                        "default": 1.0,
                        "min": 0.0,
                        "max": 2.0,
                        "step": 0.05,
                        "tooltip": "IN 输入层（构图与局部特征）权重",
                    },
                ),
                "mid_weight": (
                    "FLOAT",
                    {"default": 1.0, "min": 0.0, "max": 2.0, "step": 0.05, "tooltip": "MID 中间层（主体结构）权重"},
                ),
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
