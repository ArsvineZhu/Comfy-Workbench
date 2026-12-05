"""Fast multi-tier NSFW evaluator combining PixAI tag evidence, prompt metadata, and visual skin heuristics."""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

import numpy as np
from PIL import Image, ImageOps

from comfy_studio.tags import EXPLICIT_NSFW_PREFIXES, EXPLICIT_NSFW_TAGS, normalize_space_tag

from .tag_classifier import is_nsfw_tag

NsfwLevel = Literal["safe", "questionable", "explicit"]

_TOKEN_SPLIT_RE = re.compile(r"[,;\n|]+")
_WEIGHT_WRAP_RE = re.compile(r"^\((.+):[-+]?\d+(?:\.\d+)?\)$")
_LORA_SYNTAX_RE = re.compile(r"<[^>]+>")


@dataclass(frozen=True, slots=True)
class NsfwVerdict:
    is_nsfw: bool
    level: NsfwLevel
    score: float
    source: str

    def to_json(self) -> dict[str, object]:
        return {
            "isNsfw": self.is_nsfw,
            "level": self.level,
            "score": round(float(self.score), 4),
            "source": self.source,
        }


def evaluate_tags_nsfw(tags: Sequence[tuple[str, str, float]]) -> NsfwVerdict | None:
    """Derive NSFW verdict directly from PixAI/Danbooru scored `(category, tag, score)` entries."""
    if not tags:
        return None
    r_explicit = 0.0
    r_questionable = 0.0
    r_safe = 0.0
    max_explicit = 0.0
    max_questionable = 0.0
    general_count = 0

    for category, raw_tag, score_raw in tags:
        score = float(score_raw)
        norm = normalize_space_tag(raw_tag)
        cat = category.casefold()
        if cat == "rating" or norm.startswith("rating:"):
            if norm in {"rating:e", "rating:explicit", "explicit"}:
                r_explicit = max(r_explicit, score)
            elif norm in {"rating:q", "rating:questionable", "questionable"}:
                r_questionable = max(r_questionable, score)
            else:
                r_safe = max(r_safe, score)
            continue
        if cat == "general":
            general_count += 1
        if norm in EXPLICIT_NSFW_TAGS or any(norm.startswith(p) for p in EXPLICIT_NSFW_PREFIXES):
            max_explicit = max(max_explicit, score)
        elif is_nsfw_tag(norm):
            max_questionable = max(max_questionable, score)

    if r_explicit >= 0.35 or (r_explicit >= 0.25 and r_explicit >= r_questionable and r_explicit >= r_safe):
        return NsfwVerdict(True, "explicit", max(r_explicit, max_explicit), "pixai")
    if max_explicit >= 0.45:
        return NsfwVerdict(True, "explicit", max(r_explicit, max_explicit), "pixai")
    if r_questionable >= 0.45 or max_questionable >= 0.50:
        return NsfwVerdict(False, "questionable", max(r_questionable, max_questionable), "pixai")
    if r_safe > 0.0 or general_count >= 2:
        return NsfwVerdict(False, "safe", max(0.02, 1.0 - max(r_safe, 0.75)), "pixai")
    return None


def evaluate_prompt_text_nsfw(prompt_text: str) -> NsfwVerdict | None:
    """Check prompt keywords for explicit/questionable cues when image metadata is available."""
    cleaned = _LORA_SYNTAX_RE.sub(" ", prompt_text or "").strip()
    if not cleaned:
        return None
    has_questionable = False
    for raw_part in _TOKEN_SPLIT_RE.split(cleaned):
        tok = raw_part.strip()
        if not tok or tok.upper() == "BREAK":
            continue
        while True:
            m = _WEIGHT_WRAP_RE.fullmatch(tok)
            if not m:
                break
            tok = m.group(1).strip()
        tok = tok.strip("()[]{} ")
        norm = normalize_space_tag(tok)
        if not norm:
            continue
        if norm in EXPLICIT_NSFW_TAGS or any(norm.startswith(p) for p in EXPLICIT_NSFW_PREFIXES):
            return NsfwVerdict(True, "explicit", 0.92, "prompt_meta")
        if is_nsfw_tag(norm):
            has_questionable = True
    if has_questionable:
        return NsfwVerdict(False, "questionable", 0.52, "prompt_meta")
    return None


def evaluate_image_fast_visual(image: Image.Image) -> NsfwVerdict:
    """Sub-5ms 96x96 NumPy anime skin/torso exposure estimator for uncached thumbnails."""
    transposed = ImageOps.exif_transpose(image)
    rgb_img = transposed.convert("RGB").resize((96, 96), Image.Resampling.BILINEAR)
    arr = np.asarray(rgb_img, dtype=np.float32)
    r, g, b = arr[..., 0], arr[..., 1], arr[..., 2]

    max_c = np.maximum(np.maximum(r, g), b)
    min_c = np.minimum(np.minimum(r, g), b)
    luma = 0.299 * r + 0.587 * g + 0.114 * b

    # Anime skin palette spans fair peach to warm shaded tones while rejecting white backgrounds and neutrals.
    skin = (
        (r > 88.0)
        & (luma >= 72.0)
        & (luma <= 248.0)
        & ((max_c - min_c) >= 9.0)
        & ((r - g) >= -4.0)
        & ((r - b) >= 10.0)
        & (g > b * 0.72)
    )
    skin_ratio = float(skin.mean())
    if skin_ratio < 0.18:
        return NsfwVerdict(False, "safe", round(skin_ratio * 0.8, 4), "fast_visual")

    dx = np.abs(np.diff(luma, axis=1, prepend=luma[:, :1]))
    dy = np.abs(np.diff(luma, axis=0, prepend=luma[:1, :]))
    grad = dx + dy

    torso_skin = skin[30:86, 16:80]
    torso_grad = grad[30:86, 16:80]
    torso_ratio = float(torso_skin.mean())
    smooth_torso = float((torso_skin & (torso_grad < 22.0)).mean())

    upper_face = skin[6:36, 22:74]
    upper_edges = grad[6:36, 22:74]
    face_ratio = float(upper_face.mean())
    face_detail = float((upper_edges > 26.0).mean())

    # Conservative scoring that avoids false-positives on standard upper-body clothed portraits.
    portrait_damp = 0.16 if (face_ratio > 0.24 and face_detail > 0.12 and torso_ratio < 0.28) else 0.0
    raw_score = 0.45 * skin_ratio + 0.65 * torso_ratio + 0.55 * smooth_torso - portrait_damp
    score = max(0.0, min(0.99, raw_score))
    if score >= 0.62 and torso_ratio >= 0.34:
        return NsfwVerdict(True, "explicit", score, "fast_visual")
    if score >= 0.42:
        return NsfwVerdict(False, "questionable", score, "fast_visual")
    return NsfwVerdict(False, "safe", score, "fast_visual")
