from __future__ import annotations

import contextlib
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
_CLIPSEG_PROMPTS = ("human skin", "bare skin, legs, thighs, arms, face", "clothing, fabric, stockings, tights", "hair")


class _CLIPSegAdapter:
    def __init__(self, raw: object) -> None:
        if not callable(raw):
            raise TypeError("Loaded object does not satisfy CLIPSeg model contract")
        self._raw = raw

    def to(self, *, device: torch.device, dtype: torch.dtype) -> _CLIPSegAdapter:
        if not callable(fn := object.__getattribute__(self._raw, "to")):
            raise TypeError("Model `.to` is not callable")
        return _CLIPSegAdapter(fn(device=device, dtype=dtype))

    def eval(self) -> _CLIPSegAdapter:
        if not callable(fn := object.__getattribute__(self._raw, "eval")):
            raise TypeError("Model `.eval` is not callable")
        return _CLIPSegAdapter(fn())

    def logits(self, model_inputs: Mapping[str, torch.Tensor]) -> torch.Tensor:
        if not isinstance(raw_logits := getattr(self._raw(**model_inputs), "logits", None), torch.Tensor):
            raise TypeError("CLIPSeg output missing Tensor logits")
        return raw_logits


def is_clipseg_parser_dir(model_dir: pathlib.Path) -> bool:
    if not (cfg_path := model_dir / "config.json").is_file():
        return False
    try:
        if not isinstance(raw := json.loads(cfg_path.read_text(encoding="utf-8")), Mapping):
            return False
    except (OSError, ValueError):
        return False
    data = cast(Mapping[object, object], raw)
    archs = (
        [str(x).lower() for x in cast(Sequence[object], ar)]
        if (isinstance(ar := data.get("architectures"), Sequence) and not isinstance(ar, str))
        else []
    )
    return str(data.get("model_type", "")).strip().lower() == "clipseg" or any("clipseg" in a for a in archs)


def _estimate_dim_cool_compensation(
    luma: torch.Tensor, ch_a: torch.Tensor, ch_b: torch.Tensor, chroma: torch.Tensor
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    h, w = luma.shape
    bh, bw, border = max(1, h // 7), max(1, w // 7), torch.zeros((h, w), dtype=torch.bool, device=luma.device)
    border[:bh, :] = border[-bh:, :] = border[:, :bw] = border[:, -bw:] = True
    bsel = border & (chroma <= 55.0)
    bg_l50 = torch.median(luma[bsel if bool(bsel.any()) else border])
    csel = border & (luma >= 4.0) & (luma <= 92.0) & (chroma <= 48.0)
    if (
        int(csel.sum().item()) < 16
        and int((csel := (luma >= 4.0) & (luma <= 92.0) & (chroma <= 45.0)).sum().item()) < 16
    ):
        z = torch.zeros((), dtype=luma.dtype, device=luma.device)
        return z, z, z
    amb_a, amb_b = torch.median(ch_a[csel]), torch.median(ch_b[csel])
    dc = torch.maximum(
        ((48.0 - bg_l50) / 22.0).clamp(0.0, 1.0),
        ((60.0 - bg_l50) / 14.0).clamp(0.0, 1.0) * ((-amb_b - 3.5) / 12.0).clamp(0.0, 1.0),
    )
    return (
        dc,
        (0.55 * dc * amb_a.clamp(max=0.0)).clamp(-12.0, 0.0),
        (0.72 * dc * amb_b.clamp(max=0.0)).clamp(-18.0, 0.0),
    )


def compute_skin_color_gate(
    luma: torch.Tensor, ch_a: torch.Tensor, ch_b: torch.Tensor, chroma: torch.Tensor, *, has_semantic_prior: bool
) -> torch.Tensor:
    dc, sa, sb = _estimate_dim_cool_compensation(luma, ch_a, ch_b, chroma)
    da, db = ch_a - sa, ch_b - sb
    dc_c, dh = torch.hypot(da, db), torch.remainder(torch.rad2deg(torch.atan2(db, da)), 360.0)
    ws = smoothstep((dh - 6.0) / 10.0) * (1.0 - smoothstep((dh - 76.0) / 14.0)) * smoothstep((dc_c - 3.0) / 5.0)
    if has_semantic_prior:
        gate, lf = (
            torch.maximum(ws, smoothstep((luma - 82.0) / 6.0) * (1.0 - smoothstep((-db - 0.5) / 2.0)) * 0.90),
            smoothstep((luma - (18.0 - 4.0 * dc)) / 12.0),
        )
    else:
        gate, lf = ws * smoothstep((da - 0.5) / 2.2), smoothstep((luma - (24.0 - 8.0 * dc)) / 12.0)
    return (
        gate
        * lf
        * (1.0 - smoothstep((-da - 0.5) / 2.0))
        * (1.0 - smoothstep((-db - 1.2) / 2.0) * (1.0 - smoothstep((da - 4.0) / 3.0)))
    ).clamp(0.0, 1.0)


def _find_local_parser_dirs() -> list[pathlib.Path]:
    with contextlib.suppress(ImportError):
        mdir: object = getattr(importlib.import_module("folder_paths"), "models_dir", None)
        if isinstance(mdir, str | pathlib.Path) and (base := pathlib.Path(mdir) / "parsing").is_dir():

            def ok(p: pathlib.Path) -> bool:
                return p.is_dir() and (p / "config.json").is_file() and (p / "model.safetensors").is_file()

            cands = [base / pref for pref in _PREFERRED_PARSER_DIRS if ok(base / pref)]
            return [*cands, *(sub for sub in sorted(base.iterdir()) if sub not in cands and ok(sub))]
    return []


@lru_cache(maxsize=1)
def _load_cached_clipseg(
    model_dir_str: str, device_str: str, dtype_str: str
) -> tuple[Callable[..., Mapping[str, torch.Tensor]], _CLIPSegAdapter]:
    tf = importlib.import_module("transformers")
    pf, mf = (
        getattr(getattr(tf, "CLIPSegProcessor", None), "from_pretrained", None),
        getattr(getattr(tf, "CLIPSegForImageSegmentation", None), "from_pretrained", None),
    )
    if not callable(pf) or not callable(mf) or not callable(p_obj := pf(model_dir_str, local_files_only=True)):
        raise RuntimeError("transformers CLIPSeg classes are unavailable")

    def _run(**kw: object) -> Mapping[str, torch.Tensor]:
        if not isinstance(out := p_obj(**kw), Mapping):
            raise TypeError("Vision processor did not return a tensor mapping")
        return {str(k): v for k, v in cast(Mapping[object, object], out).items() if isinstance(v, torch.Tensor)}

    dt = torch.float16 if dtype_str == "float16" else torch.float32
    return _run, _CLIPSegAdapter(mf(model_dir_str, local_files_only=True)).to(
        device=torch.device(device_str), dtype=dt
    ).eval()


def _semantic_skin_prob(rgb_hwc: torch.Tensor, guide_l: torch.Tensor, backend: str) -> torch.Tensor | None:
    if backend == "color_gate":
        return None
    if not (cands := [d for d in _find_local_parser_dirs() if is_clipseg_parser_dir(d)]):
        if backend == "clipseg":
            logger.warning("Requested parser_backend='clipseg' but no local CLIPSeg model found; using color_gate.")
        return None
    try:
        if not callable(from_array := getattr(importlib.import_module("PIL.Image"), "fromarray", None)):
            return None
    except ImportError:
        return None
    dev = rgb_hwc.device
    with contextlib.suppress(ImportError):
        if callable(
            fn := getattr(importlib.import_module("comfy.model_management"), "get_torch_device", None)
        ) and isinstance(d := fn(), torch.device):
            dev = d
    dt = torch.float16 if dev.type == "cuda" else torch.float32
    pil_img, h, w = (
        from_array((rgb_hwc.detach().clamp(0.0, 1.0) * 255.0).round().to(torch.uint8).cpu().numpy()),
        rgb_hwc.shape[0],
        rgb_hwc.shape[1],
    )
    for mdir in cands:
        try:
            proc, model = _load_cached_clipseg(str(mdir), str(dev), "float16" if dt == torch.float16 else "float32")
            raw_in = proc(text=list(_CLIPSEG_PROMPTS), images=[pil_img] * 4, padding=True, return_tensors="pt")
            prep = {
                k: (v.to(device=dev, dtype=dt) if v.is_floating_point() else v.to(device=dev))
                for k, v in raw_in.items()
            }
            logits = model.logits(prep).float()
            up = F.interpolate(
                torch.sigmoid(logits.unsqueeze(0) if logits.ndim == 2 else logits).unsqueeze(1),
                size=(h, w),
                mode="bilinear",
                align_corners=False,
            ).squeeze(1)
            sp = ((0.65 * up[0] + 0.35 * up[1]) * (1.0 - 0.75 * up[2]) * (1.0 - 0.65 * up[3])).clamp(0.0, 1.0)
            ref = guided_filter_2d(
                (guide_l / 100.0).unsqueeze(0).unsqueeze(0),
                sp.to(device=rgb_hwc.device, dtype=torch.float32).unsqueeze(0).unsqueeze(0),
                radius=8,
                eps=1e-3,
            )
            return ref.squeeze(0).squeeze(0).clamp(0.0, 1.0)
        except (OSError, RuntimeError, ValueError, TypeError) as exc:
            logger.warning("CLIPSeg skin parser `%s` skipped: %s", mdir.name, exc)
    return None


def compute_auto_skin_mask(
    rgb_hwc: torch.Tensor, lab_hwc: torch.Tensor, *, parser_backend: str = "auto"
) -> torch.Tensor:
    luma, ch_a, ch_b = lab_hwc[..., 0], lab_hwc[..., 1], lab_hwc[..., 2]
    sem = _semantic_skin_prob(rgb_hwc, luma, parser_backend)
    cg = compute_skin_color_gate(luma, ch_a, ch_b, torch.hypot(ch_a, ch_b), has_semantic_prior=sem is not None)
    return cg if sem is None else (sem * cg).clamp(0.0, 1.0)
