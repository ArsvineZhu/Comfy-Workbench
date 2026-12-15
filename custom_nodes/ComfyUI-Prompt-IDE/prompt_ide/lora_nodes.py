from __future__ import annotations

import importlib
from collections.abc import Mapping, Sequence
from typing import Protocol, cast

from ._types import InputSpec


class _ModelPatcherProtocol(Protocol):
    model: object

    def clone(self) -> _ModelPatcherProtocol: ...
    def add_patches(
        self, patches: Mapping[object, object], strength_patch: float = ..., strength_model: float = ...
    ) -> object: ...


class _ClipProtocol(Protocol):
    cond_stage_model: object

    def clone(self) -> _ClipProtocol: ...
    def add_patches(
        self, patches: Mapping[object, object], strength_patch: float = ..., strength_model: float = ...
    ) -> object: ...


def _fspec(default: float, lo: float, hi: float, step: float, tip: str) -> InputSpec:
    return ("FLOAT", {"default": default, "min": lo, "max": hi, "step": step, "tooltip": tip})


def _patch_bucket(key: object) -> str:
    head = (
        key
        if isinstance(key, str)
        else ((str(seq[0]) if (seq := cast(Sequence[object], key)) else "") if isinstance(key, Sequence) else str(key))
    )
    if not head.startswith("diffusion_model."):
        return "clip"
    if ".input_blocks." in head or ".down_blocks." in head:
        return "in"
    if ".middle_block." in head or ".mid_block." in head:
        return "mid"
    return "out" if (".output_blocks." in head or ".up_blocks." in head) else "other"


def partition_unet_patches(loaded: Mapping[object, object]) -> dict[str, dict[object, object]]:
    buckets: dict[str, dict[object, object]] = {"in": {}, "mid": {}, "out": {}, "other": {}, "clip": {}}
    for key, patch in loaded.items():
        buckets[_patch_bucket(key)][key] = patch
    return buckets


def _call_dict_fn(module: object, name: str, *args: object) -> dict[object, object]:
    if not callable(fn := getattr(module, name, None)):
        raise RuntimeError(f"Expected callable `{name}`")
    if not isinstance(raw := fn(*args), Mapping):
        raise TypeError(f"`{name}` must return a mapping")
    return dict(cast(Mapping[object, object], raw))


def _available_loras() -> list[str]:
    try:
        fn: object = getattr(importlib.import_module("folder_paths"), "get_filename_list", None)
    except ImportError:
        return []
    return (
        [str(x) for x in cast(Sequence[object], raw)]
        if (callable(fn) and isinstance(raw := fn("loras"), list | tuple))
        else []
    )


class PromptIDELoraBlockWeight:
    def __init__(self) -> None:
        self._loaded_lora: tuple[str, dict[object, object]] | None = None

    @classmethod
    def INPUT_TYPES(cls) -> dict[str, dict[str, InputSpec]]:
        return {
            "required": {
                "model": ("MODEL",),
                "clip": ("CLIP",),
                "lora_name": (_available_loras(), {"tooltip": "选择 LoRA 文件"}),
                "strength_model": _fspec(1.0, -10.0, 10.0, 0.01, "整体 UNet LoRA 强度"),
                "strength_clip": _fspec(1.0, -10.0, 10.0, 0.01, "文本编码器 CLIP LoRA 强度"),
                "in_weight": _fspec(1.0, 0.0, 2.0, 0.05, "IN 输入层（构图与局部特征）权重"),
                "mid_weight": _fspec(1.0, 0.0, 2.0, 0.05, "MID 中间层（主体结构）权重"),
                "out_weight": _fspec(1.0, 0.0, 2.0, 0.05, "OUT 输出层（光影与质感）权重"),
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
        sm = float(strength_model)
        sc = float(strength_clip)
        if sm == 0.0 and sc == 0.0:
            return (model, clip)
        fp = importlib.import_module("folder_paths")
        cu = importlib.import_module("comfy.utils")
        cl = importlib.import_module("comfy.lora")
        clc = importlib.import_module("comfy.lora_convert")
        if not callable(get_p := getattr(fp, "get_full_path_or_raise", None)):
            raise RuntimeError("folder_paths.get_full_path_or_raise is unavailable")
        lora_path = str(get_p("loras", lora_name))
        if self._loaded_lora is None or self._loaded_lora[0] != lora_path:
            self._loaded_lora = (lora_path, _call_dict_fn(cu, "load_torch_file", lora_path, True))
        kmap: dict[object, object] = {}
        if sm != 0.0:
            kmap = _call_dict_fn(cl, "model_lora_keys_unet", model.model, kmap)
        if sc != 0.0:
            kmap = _call_dict_fn(cl, "model_lora_keys_clip", clip.cond_stage_model, kmap)
        buckets = partition_unet_patches(
            _call_dict_fn(cl, "load_lora", _call_dict_fn(clc, "convert_lora", self._loaded_lora[1]), kmap)
        )
        out_model = model
        out_clip = clip
        if sm != 0.0:
            scales = {"in": float(in_weight), "mid": float(mid_weight), "out": float(out_weight), "other": 1.0}
            if any(scale != 0.0 and buckets[n] for n, scale in scales.items()):
                out_model = model.clone()
                for n, scale in scales.items():
                    if scale != 0.0 and buckets[n]:
                        _ = out_model.add_patches(buckets[n], sm * scale)
        if sc != 0.0 and buckets["clip"]:
            out_clip = clip.clone()
            _ = out_clip.add_patches(buckets["clip"], sc)
        return (out_model, out_clip)
