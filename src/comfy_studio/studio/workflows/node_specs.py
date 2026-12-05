"""Static widget slot lookup and remote ComfyUI /object_info inspection helpers."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from pathlib import Path

from comfy_studio.paths import resolve_color_profile_dirs
from comfy_studio.studio.types import JsonObject, is_json_dict, is_object_list, is_object_sequence

type InputTypesLookup = Callable[[str], Mapping[str, object] | None]

_SEED_INPUTS = frozenset({"seed", "noise_seed"})
_COMBO_OBJECT_INFO_MAP: dict[str, tuple[str, str]] = {
    "checkpoint": ("CheckpointLoaderSimple", "ckpt_name"),
    "ckpt_name": ("CheckpointLoaderSimple", "ckpt_name"),
    "character_lora": ("LoraLoader", "lora_name"),
    "style_lora": ("LoraLoader", "lora_name"),
    "lora_name": ("LoraLoader", "lora_name"),
    "control_net_name": ("ControlNetLoader", "control_net_name"),
    "ipadapter_file": ("IPAdapterModelLoader", "ipadapter_file"),
    "clip_name": ("CLIPVisionLoader", "clip_name"),
    "model_name": ("UpscaleModelLoader", "model_name"),
    "vae_name": ("VAELoader", "vae_name"),
    "image": ("LoadImage", "image"),
    "calibration_profile": ("PromptIDESkinLightingGrade", "calibration_profile"),
}

DEFAULT_SAMPLERS: tuple[str, ...] = (
    "euler",
    "euler_cfg_pp",
    "euler_ancestral",
    "euler_ancestral_cfg_pp",
    "heun",
    "heunpp2",
    "dpm_2",
    "dpm_2_ancestral",
    "lms",
    "dpmpp_2s_ancestral",
    "dpmpp_2m",
    "dpmpp_2m_sde",
    "dpmpp_3m_sde",
    "res_multistep",
)
DEFAULT_SCHEDULERS: tuple[str, ...] = (
    "normal",
    "karras",
    "exponential",
    "sgm_uniform",
    "simple",
    "ddim_uniform",
    "beta",
)
DEFAULT_SAMPLING_MODES: tuple[str, ...] = ("eps", "v_prediction", "lcm", "x0", "img_to_img")
DEFAULT_SOURCE_OPTIONS: tuple[str, ...] = ("empty", "scene")
DEFAULT_POSE_SOURCE_OPTIONS: tuple[str, ...] = ("estimated", "drawn")
DEFAULT_TONE_PRESETS: tuple[str, ...] = ("corpus_sunlit", "coral_sss")
DEFAULT_STYLE_REF_MODES: tuple[str, ...] = ("strip_accents", "original", "grayscale")
DEFAULT_PARSER_BACKENDS: tuple[str, ...] = ("auto", "clipseg", "color_gate")
DEFAULT_LIGHTING_MODES: tuple[str, ...] = (
    "auto",
    "sunlit_day",
    "soft_indoor",
    "warm_sunset",
    "night_dim",
    "cluster_0",
    "cluster_1",
    "cluster_2",
    "cluster_3",
)

STATIC_WIDGET_SLOTS: dict[str, tuple[str | None, ...]] = {
    "PrimitiveInt": ("value", None),
    "PrimitiveFloat": ("value",),
    "PrimitiveBoolean": ("value",),
    "PrimitiveString": ("value",),
    "LoadImage": ("image", None),
    "SaveImage": ("filename_prefix",),
    "KSampler": ("seed", None, "steps", "cfg", "sampler_name", "scheduler", "denoise"),
    "CheckpointLoaderSimple": ("ckpt_name",),
    "LoraLoaderModelOnly": ("lora_name", "strength_model"),
    "CLIPVisionLoader": ("clip_name",),
    "CLIPTextEncode": ("text",),
    "ControlNetLoader": ("control_net_name",),
    "ControlNetApplyAdvanced": ("strength", "start_percent", "end_percent"),
    "IPAdapterModelLoader": ("ipadapter_file",),
    "IPAdapterAdvanced": ("weight", "weight_type", "combine_embeds", "start_at", "end_at", "embeds_scaling"),
    "UpscaleModelLoader": ("model_name",),
    "UltralyticsDetectorProvider": ("model_name",),
    "EmptyLatentImage": ("width", "height", "batch_size"),
    "EmptyImage": ("width", "height", "batch_size", "color"),
    "ImageScale": ("upscale_method", "width", "height", "crop"),
    "ImageBlur": ("blur_radius", "sigma"),
    "ImageToMask": ("channel",),
    "ImageCompositeMasked": ("x", "y", "resize_source"),
    "ComfySwitchNode": ("switch",),
    "ComfyMathExpression": ("expression",),
    "ModelSamplingDiscrete": ("sampling", "zsnr"),
    "RescaleCFG": ("multiplier",),
    "AnimePoseEstimator": ("confidence", "mask_gate", "mask_tolerance", "border_margin", "bbox_trim"),
    "PromptIDE": ("positive", "negative"),
    "PromptIDEWorkflowModes": (
        "source",
        "pose_source",
        "controlnet_enabled",
        "ipadapter_enabled",
        "mask_erase_enabled",
        "wash_enabled",
        "upscale_enabled",
        "face_enabled",
        "img2img_denoise",
    ),
    "PromptIDEImagePlacement": ("x", "y"),
    "PromptIDEImageDesaturate": ("saturation",),
    "PromptIDELoraBlockWeight": (
        "lora_name",
        "strength_model",
        "strength_clip",
        "in_weight",
        "mid_weight",
        "out_weight",
    ),
    "PromptIDEStyleRefSanitize": ("mode", "accent_suppress", "dark_chroma_cap"),
    "PromptIDESkinLightingGrade": (
        "enabled",
        "strength",
        "shadow_lift",
        "shadow_warmth",
        "shadow_chroma",
        "sss_edge",
        "protect_l",
        "line_protect",
        "parser_backend",
        "reference_match",
        "tone_preset",
        "sun_halation",
        "shadow_floor",
        "highlight_rolloff",
        "reference_enabled",
        "calibration_profile",
        "lighting_mode",
    ),
    "UltimateSDUpscale": (
        "upscale_by",
        "seed",
        None,
        "steps",
        "cfg",
        "sampler_name",
        "scheduler",
        "denoise",
        "mode_type",
        "tile_width",
        "tile_height",
        "mask_blur",
        "tile_padding",
        "seam_fix_mode",
        "seam_fix_denoise",
        "seam_fix_width",
        "seam_fix_mask_blur",
        "seam_fix_padding",
        "force_uniform_tiles",
        "tiled_decode",
        "batch_size",
    ),
    "FaceDetailer": (
        "guide_size",
        "guide_size_for",
        "max_size",
        "seed",
        None,
        "steps",
        "cfg",
        "sampler_name",
        "scheduler",
        "denoise",
        "feather",
        "noise_mask",
        "force_inpaint",
        "bbox_threshold",
        "bbox_dilation",
        "bbox_crop_factor",
        "sam_detection_hint",
        "sam_dilation",
        "sam_threshold",
        "sam_bbox_expansion",
        "sam_mask_hint_threshold",
        "sam_mask_hint_use_negative",
        "drop_size",
        "wildcard",
        "cycle",
        "inpaint_model",
        "noise_mask_feather",
        "tiled_encode",
        "tiled_decode",
    ),
}

_STATIC_OPTION_HINTS: dict[str, tuple[str, ...]] = {
    "source": DEFAULT_SOURCE_OPTIONS,
    "pose_source": DEFAULT_POSE_SOURCE_OPTIONS,
    "sampler_name": DEFAULT_SAMPLERS,
    "scheduler": DEFAULT_SCHEDULERS,
    "sampling": DEFAULT_SAMPLING_MODES,
    "tone_preset": DEFAULT_TONE_PRESETS,
    "style_ref_mode": DEFAULT_STYLE_REF_MODES,
    "mode": DEFAULT_STYLE_REF_MODES,
    "parser_backend": DEFAULT_PARSER_BACKENDS,
    "lighting_mode": DEFAULT_LIGHTING_MODES,
    "weight_type": (
        "linear",
        "ease in",
        "ease out",
        "ease in-out",
        "reverse in-out",
        "weak input",
        "weak output",
        "weak middle",
        "strong middle",
        "style transfer",
        "composition",
        "strong style transfer",
    ),
    "combine_embeds": ("concat", "add", "subtract", "average", "norm average"),
    "embeds_scaling": ("V only", "K+V", "K+V w/ C penalty", "K+mean(V) w/ C penalty"),
}


def object_info_lookup(object_info: Mapping[str, object] | None) -> InputTypesLookup | None:
    if not object_info:
        return None

    def _lookup(class_type: str) -> Mapping[str, object] | None:
        node_spec = object_info.get(class_type)
        if not is_json_dict(node_spec):
            return None
        inp = node_spec.get("input")
        return inp if is_json_dict(inp) else None

    return _lookup


def _is_widget_spec(spec: object) -> tuple[bool, bool]:
    if not is_object_sequence(spec) or not spec:
        return False, False
    kind = spec[0]
    meta: JsonObject = spec[1] if len(spec) > 1 and is_json_dict(spec[1]) else {}
    if meta.get("forceInput") is True:
        return False, False
    if is_object_list(kind):
        return True, bool(meta.get("image_upload"))
    if isinstance(kind, str) and kind in {"INT", "FLOAT", "BOOLEAN", "STRING", "COMBO"}:
        return True, bool(meta.get("control_after_generate"))
    return False, False


def _slots_from_input_types(spec_map: Mapping[str, object]) -> tuple[str | None, ...]:
    slots: list[str | None] = []
    for section in ("required", "optional"):
        group = spec_map.get(section)
        if not is_json_dict(group):
            continue
        for name, spec in group.items():
            is_widget, has_extra = _is_widget_spec(spec)
            if not is_widget:
                continue
            slots.append(name)
            if has_extra or name in _SEED_INPUTS:
                slots.append(None)
    return tuple(slots)


def widget_slot_names(
    class_type: str,
    node: Mapping[str, object],
    input_types_lookup: InputTypesLookup | None = None,
) -> tuple[str | None, ...]:
    static_slots = STATIC_WIDGET_SLOTS.get(class_type)
    if static_slots is not None:
        return static_slots
    if input_types_lookup is not None:
        spec_map = input_types_lookup(class_type)
        if spec_map is not None:
            return _slots_from_input_types(spec_map)
    raw_inputs = node.get("inputs")
    if is_object_list(raw_inputs):
        inferred: list[str | None] = []
        for inp in raw_inputs:
            if is_json_dict(inp) and inp.get("widget") is not None:
                name = inp.get("name")
                if isinstance(name, str):
                    inferred.append(name)
        if inferred:
            return tuple(inferred)
    return ()


def list_calibration_profile_options(*, data_dir: Path | None = None, comfy_root: Path | None = None) -> list[str]:
    """Scan Studio runtime and ComfyUI color_profiles directories for published `.json` profile names."""
    search_dirs = resolve_color_profile_dirs(data_dir=data_dir, comfy_root=comfy_root)
    found: set[str] = set()
    for base in search_dirs:
        if not base.is_dir():
            continue
        for entry in base.iterdir():
            if (
                entry.is_file()
                and entry.suffix.lower() == ".json"
                and not entry.name.startswith(".")
                and entry.stem != "none"
            ):
                found.add(entry.stem)
    return ["none", *sorted(found)]


def list_filename_options(
    input_name: str,
    binding_key: str | None = None,
    *,
    object_info: Mapping[str, object] | None = None,
    comfy_root: Path | None = None,
    data_dir: Path | None = None,
) -> list[str] | None:
    if input_name == "calibration_profile":
        merged = list_calibration_profile_options(data_dir=data_dir, comfy_root=comfy_root)
        if object_info:
            meta = spec_metadata("PromptIDESkinLightingGrade", "calibration_profile", object_info_lookup(object_info))
            opts = meta.get("options")
            if is_object_list(opts):
                for item in opts:
                    if isinstance(item, str) and item not in merged:
                        merged.append(item)
        return ["none", *sorted({opt for opt in merged if opt != "none"})]
    target = _COMBO_OBJECT_INFO_MAP.get(binding_key or "") or _COMBO_OBJECT_INFO_MAP.get(input_name)
    if target is not None and object_info:
        class_name, field_name = target
        meta = spec_metadata(class_name, field_name, object_info_lookup(object_info))
        opts = meta.get("options")
        if is_object_list(opts):
            return [item for item in opts if isinstance(item, str)]
    if target is not None and target[0] == "LoadImage" and comfy_root is not None:
        inp_dir = (comfy_root / "input").resolve()
        if inp_dir.is_dir():
            return [
                path.relative_to(inp_dir).as_posix()
                for path in sorted(inp_dir.rglob("*"))
                if path.is_file() and path.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp"}
            ]
    hint = _STATIC_OPTION_HINTS.get(input_name)
    return list(hint) if hint is not None else None


def spec_metadata(
    class_type: str,
    input_name: str,
    input_types_lookup: InputTypesLookup | None = None,
) -> JsonObject:
    if input_types_lookup is None:
        return {}
    spec_map = input_types_lookup(class_type)
    if spec_map is None:
        return {}
    for section in ("required", "optional"):
        group = spec_map.get(section)
        if not is_json_dict(group) or input_name not in group:
            continue
        spec = group[input_name]
        if is_object_sequence(spec) and spec:
            out: JsonObject = {}
            head = spec[0]
            if is_object_list(head) and all(isinstance(x, str) for x in head):
                out["options"] = head
            if len(spec) > 1 and is_json_dict(spec[1]):
                for key in ("min", "max", "step", "round", "default"):
                    if key in spec[1]:
                        out[key] = spec[1][key]
            return out
    return {}
