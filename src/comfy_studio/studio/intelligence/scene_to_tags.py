"""Convert natural-language scene descriptions into grouped Danbooru tags."""

from __future__ import annotations

import math
import re

from comfy_studio.studio.types import JsonObject, StudioApiError

from .danbooru_lexicon import DanbooruLexicon, LexiconEntry, norm_tag_key
from .llm_settings import LLM_SLOTS, HttpJsonFn, LlmSettings, decompose_scene_with_llm

SLOT_TO_GROUP: tuple[tuple[str, str, str], ...] = (
    ("subject", "subject", "触发词与主体"),
    ("appearance", "appearance", "外貌特征"),
    ("wardrobe", "wardrobe", "服装与配饰"),
    ("pose_expression", "pose-expression", "动作与表情"),
    ("composition", "composition", "镜头与构图"),
    ("scene_lighting", "scene-lighting", "场景与光影"),
)

_CLAUSE_SPLIT_RE = re.compile(
    r"[\uff0c,\u3002\uff1b;\u3001\n]+|(?:\s+(?:and|with)\s+)|(?:但是|而且|并且|同时|以及|搭配|带着|拿着|手持)"
)
_SENTENCE_SPLIT_RE = re.compile(r"[\uff0c,\u3002\uff1b;\n]+")
_NEG_ITEM_SPLIT_RE = re.compile(r"[\u3001,\uff0c/]+|\s+(?:and|or)\s+", re.IGNORECASE)
_NEGATIVE_PREFIX_RE = re.compile(
    r"^(?:(?:不要|别画|不能有|避免|禁止|排除|不可有|不想要|没有|勿)\s*"
    r"|(?i:don't\s+want|avoid|without|no)\s+)(.+)$"
)
_LEADING_FILLER_RE = re.compile(
    r"^(?:画面中?(?:有|是)?|一个|一名|一位|穿着?|戴着?|留着?|有着?|站在|坐在|躺在|位于|在)\s*"
)

_NEGATION_REWRITES: tuple[tuple[re.Pattern[str], str, str], ...] = (
    (re.compile(r"(?:没穿鞋|没有穿鞋|不穿鞋|光着?脚|赤脚|光脚|赤足)"), "wardrobe", "barefoot"),
    (re.compile(r"(?:没穿袜子?|没有穿袜子?|不穿袜子?|光着?腿|裸腿)"), "wardrobe", "bare legs"),
    (re.compile(r"(?:纯白背景|白色背景|全白背景|白底)"), "scene_lighting", "white background"),
    (re.compile(r"(?:简单背景|干净背景|纯色背景|无背景|没有背景)"), "scene_lighting", "simple background"),
    (re.compile(r"(?:不看镜头|没有看镜头|移开视线|看向别处|侧目)"), "pose_expression", "looking away"),
    (re.compile(r"(?:看着?镜头|直视镜头|看着?观者|看向观众)"), "pose_expression", "looking at viewer"),
    (re.compile(r"(?:闭着?眼睛?|闭眼|闭目)"), "pose_expression", "closed eyes"),
    (re.compile(r"(?:睁着?一只眼|单眼闭合|眨眼)"), "pose_expression", "one eye closed"),
    (re.compile(r"(?:仰拍|低角度|仰视)"), "composition", "from below"),
    (re.compile(r"(?:俯拍|高角度|俯视)"), "composition", "from above"),
    (re.compile(r"(?:背面视角|从背后|背影)"), "composition", "from behind"),
    (re.compile(r"(?:侧视|侧面视角|从侧面)"), "composition", "from side"),
    (re.compile(r"(?:全身像?|全身照|完整全身)"), "composition", "full body"),
    (re.compile(r"(?:上半身|半身像?|半身照)"), "composition", "upper body"),
    (re.compile(r"(?:面部?特写|大头特写|特写)"), "composition", "close-up"),
    (re.compile(r"(?:广角|远景)"), "composition", "wide shot"),
    (re.compile(r"(?:强烈)?逆光"), "scene_lighting", "backlighting"),
    (re.compile(r"(?:夕阳|黄昏|日落|落日)"), "scene_lighting", "sunset"),
    (re.compile(r"(?:阳光|日光)"), "scene_lighting", "sunlight"),
    (re.compile(r"(?:暖光|暖色光|暖色调)"), "scene_lighting", "warm lighting"),
    (re.compile(r"(?:冷光|冷色光|冷色调)"), "scene_lighting", "cool lighting"),
    (re.compile(r"(?:户外|室外)"), "scene_lighting", "outdoors"),
    (re.compile(r"(?:室内|屋内)"), "scene_lighting", "indoors"),
)

_SLOT_KEYWORDS: tuple[tuple[str, tuple[str, ...]], ...] = (
    (
        "composition",
        (
            "body",
            "shot",
            "from_",
            "angle",
            "pov",
            "fisheye",
            "depth_of_field",
            "cropped",
            "close-up",
            "blurry",
            "perspective",
            "lens",
            "视图",
            "镜头",
            "视角",
            "构图",
            "景深",
        ),
    ),
    (
        "wardrobe",
        (
            "dress",
            "skirt",
            "shirt",
            "jacket",
            "coat",
            "sweater",
            "hoodie",
            "hood",
            "vest",
            "cape",
            "leotard",
            "uniform",
            "serafuku",
            "swimsuit",
            "bikini",
            "kimono",
            "gloves",
            "thighhighs",
            "pantyhose",
            "socks",
            "shoes",
            "boots",
            "heels",
            "barefoot",
            "bare_legs",
            "hat",
            "glasses",
            "ribbon",
            "bow",
            "choker",
            "necklace",
            "earrings",
            "bracelet",
            "jewelry",
            "hairband",
            "hairpin",
            "hairclip",
            "hair_flower",
            "hair_ornament",
            "scarf",
            "necktie",
            "tie",
            "underwear",
            "panties",
            "bra",
            "sleeves",
            "off_shoulder",
            "strapless",
            "apron",
            "衣",
            "裙",
            "袜",
            "鞋",
            "足",
            "脚",
            "帽",
            "眼镜",
            "饰",
            "丝带",
            "结",
        ),
    ),
    (
        "appearance",
        (
            "hair",
            "eyes",
            "twintails",
            "ponytail",
            "bangs",
            "ahoge",
            "braid",
            "sidelocks",
            "ears",
            "tail",
            "horns",
            "wings",
            "halo",
            "skin",
            "breasts",
            "chest",
            "petite",
            "fang",
            "mole",
            "blush",
            "tears",
            "sweat",
            "lashes",
            "pupils",
            "发",
            "瞳",
            "眼",
            "耳",
            "角",
            "尾",
            "肤",
            "脸红",
        ),
    ),
    (
        "pose_expression",
        (
            "standing",
            "sitting",
            "lying",
            "kneeling",
            "walking",
            "running",
            "on_back",
            "looking",
            "smile",
            "grin",
            "mouth",
            "closed_eyes",
            "wink",
            "holding",
            "arms_up",
            "hand",
            "leaning",
            "坐",
            "站",
            "躺",
            "跪",
            "笑",
            "哭",
            "表情",
            "动作",
            "手",
            "看",
        ),
    ),
    (
        "subject",
        (
            "girl",
            "boy",
            "solo",
            "multiple_girls",
            "multiple_boys",
            "loli",
            "chibi",
            "woman",
            "man",
            "maid",
            "少女",
            "女孩",
            "男孩",
            "单人",
        ),
    ),
    (
        "scene_lighting",
        (
            "indoors",
            "outdoors",
            "background",
            "sky",
            "cloud",
            "night",
            "day",
            "sunset",
            "sunlight",
            "light",
            "shadow",
            "flower",
            "tree",
            "water",
            "rain",
            "snow",
            "room",
            "street",
            "beach",
            "forest",
            "背景",
            "场景",
            "光",
            "影",
            "花",
            "树",
            "天",
            "夜",
            "雨",
            "雪",
        ),
    ),
)


def _infer_slot(phrase: str, default: str = "scene_lighting") -> str:
    folded = norm_tag_key(phrase)
    for slot, keywords in _SLOT_KEYWORDS:
        if any(kw in folded for kw in keywords):
            return slot
    return default


def _extract_cn_terms(text: str, lexicon: DanbooruLexicon | None) -> list[str]:
    if lexicon is None or not lexicon.cn_terms:
        return []
    found: list[str] = []
    idx = 0
    while idx < len(text):
        matched = ""
        for span in range(min(lexicon.max_cn_len, len(text) - idx), 1, -1):
            piece = text[idx : idx + span]
            if piece in lexicon.cn_terms:
                matched = piece
                break
        if matched:
            found.append(matched)
            idx += len(matched)
        else:
            idx += 1
    return found


def decompose_scene_offline(description: str, *, lexicon: DanbooruLexicon | None = None) -> dict[str, list[str]]:
    slots: dict[str, list[str]] = {slot: [] for slot in LLM_SLOTS}
    seen: dict[str, set[str]] = {slot: set() for slot in LLM_SLOTS}

    def add_phrase(slot: str, value: str) -> None:
        cleaned = " ".join(value.strip().split())
        if not cleaned or cleaned.casefold() in seen[slot]:
            return
        seen[slot].add(cleaned.casefold())
        slots[slot].append(cleaned)

    for raw_sentence in _SENTENCE_SPLIT_RE.split(description.strip()):
        sentence = " ".join(raw_sentence.strip().split())
        if not sentence:
            continue
        rewritten = sentence
        matched_rewrite = False
        for pattern, target_slot, tag in _NEGATION_REWRITES:
            if pattern.search(rewritten):
                add_phrase(target_slot, tag)
                rewritten = pattern.sub(" ", rewritten).strip()
                matched_rewrite = True
        if not rewritten:
            continue
        neg_sentence = _NEGATIVE_PREFIX_RE.match(rewritten)
        if neg_sentence:
            for neg_item in _NEG_ITEM_SPLIT_RE.split(neg_sentence.group(1)):
                if neg_item.strip():
                    add_phrase("negative", neg_item.strip())
            continue
        for raw_clause in _CLAUSE_SPLIT_RE.split(rewritten):
            clause = " ".join(raw_clause.strip().split())
            if not clause:
                continue
            neg_clause = _NEGATIVE_PREFIX_RE.match(clause)
            if neg_clause:
                add_phrase("negative", neg_clause.group(1).strip())
                continue
            stripped = _LEADING_FILLER_RE.sub("", clause).strip() or clause
            if lexicon is not None and lexicon.lookup(stripped, include_sensitive=True) is not None:
                add_phrase(_infer_slot(stripped), stripped)
                continue
            cn_hits = _extract_cn_terms(stripped, lexicon)
            if cn_hits:
                for term in cn_hits:
                    entry = lexicon.lookup(term, include_sensitive=True) if lexicon else None
                    hint = entry[0].canonical if entry else term
                    add_phrase(_infer_slot(hint), term)
            elif not matched_rewrite or len(stripped) >= 2:
                add_phrase(_infer_slot(stripped), stripped)
    return slots


def _compute_score(base_score: float, count: int) -> float:
    return round(base_score + 0.04 * math.log10(max(0, count) + 1), 6)


def _format_match(source_query: str, entry: LexiconEntry, score: float, kind: str) -> JsonObject:
    match_obj: JsonObject = {
        "id": f"scene-to-tags:{entry.canonical}",
        "canonical": entry.canonical,
        "displayText": entry.canonical,
        "category": entry.category,
        "score": score,
        "sourceQuery": source_query,
        "matchKind": kind,
        "alternatives": [],
    }
    if entry.translation:
        match_obj["translation"] = entry.translation
    if entry.count:
        match_obj["count"] = entry.count
    return match_obj


def resolve_scene_to_tags(
    description: str,
    *,
    include_sensitive: bool,
    use_llm: bool,
    llm_cfg: LlmSettings,
    lexicon: DanbooruLexicon,
    http_fn: HttpJsonFn | None = None,
) -> JsonObject:
    used_llm = False
    fallback_reason: str | None = None
    if use_llm and llm_cfg.enabled and llm_cfg.base_url and llm_cfg.model:
        try:
            slots = decompose_scene_with_llm(llm_cfg, description, include_sensitive=include_sensitive, http_fn=http_fn)
            used_llm = True
        except StudioApiError as error:
            fallback_reason = error.message
            slots = decompose_scene_offline(description, lexicon=lexicon)
    else:
        slots = decompose_scene_offline(description, lexicon=lexicon)

    best_positive: dict[str, tuple[str, float, JsonObject]] = {}
    negative_items: dict[str, tuple[float, JsonObject]] = {}
    for slot in LLM_SLOTS:
        for phrase in slots.get(slot, []):
            lex_hit = lexicon.lookup(phrase, include_sensitive=include_sensitive)
            if lex_hit is None:
                continue
            entry, kind = lex_hit
            score = _compute_score(1.0 if kind == "exact" else 0.92, entry.count)
            match_obj = _format_match(phrase, entry, score, kind)
            if slot == "negative":
                prev_neg = negative_items.get(entry.canonical)
                if prev_neg is None or score > prev_neg[0]:
                    negative_items[entry.canonical] = (score, match_obj)
                continue
            target_slot = slot if used_llm else _infer_slot(entry.canonical, default=slot)
            prev_pos = best_positive.get(entry.canonical)
            if prev_pos is None or score > prev_pos[1]:
                best_positive[entry.canonical] = (target_slot, score, match_obj)

    by_slot: dict[str, list[JsonObject]] = {slot: [] for slot, _, _ in SLOT_TO_GROUP}
    for slot, _score, match_obj in best_positive.values():
        if slot in by_slot:
            by_slot[slot].append(match_obj)

    groups: list[JsonObject] = [
        {"groupKey": group_key, "groupTitle": group_title, "items": by_slot[slot]}
        for slot, group_key, group_title in SLOT_TO_GROUP
        if by_slot[slot]
    ]
    engine = "llm+lexicon" if used_llm else "offline"
    response: JsonObject = {
        "engine": engine,
        "groups": groups,
        "negative": [item for _, item in negative_items.values()],
    }
    if fallback_reason:
        response["fallbackReason"] = fallback_reason
    return response
