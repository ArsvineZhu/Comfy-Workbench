"""Built-in NSFW tag detection and 8-group semantic Danbooru tag classification."""

from __future__ import annotations

import re
from collections.abc import Set as AbstractSet

from comfy_studio.tags import (
    EXACT_NSFW_TAGS,
    NSFW_PREFIXES,
    NSFW_TOKENS,
    normalize_space_tag,
    normalize_under_tag,
)

TAG_GROUP_ORDER: tuple[str, ...] = (
    "nsfw",
    "subject",
    "appearance",
    "wardrobe",
    "pose",
    "composition",
    "scene",
    "other",
)

_TOKEN_SPLIT_RE = re.compile(r"[\s(),\[\]{}:/]+")
_SUBJECT_COUNT_RE = re.compile(r"^\d+(?:girl|boy)s?$")
_KAOMOJI_POSE_TAGS = frozenset({":d", ":o", ":p", ":3", ";d", ";p", "^_^", ">_<", "o_o", "0_0", "uwu", "owo", "xd"})


def _phrases(raw: str) -> frozenset[str]:
    return frozenset(part.strip() for part in raw.split(",") if part.strip())


def _words(raw: str) -> frozenset[str]:
    return frozenset(raw.split())


_COMPOSITION_EXACT = _phrases(
    """
    from below, from above, from behind, from side, dutch angle, pov, fisheye, straight-on,
    profile, eye level, foreshortening, perspective, full body, upper body, lower body,
    cowboy shot, portrait, close-up, wide shot, very wide shot, out of frame,
    feet out of frame, head out of frame, cropped, depth of field, blurry background,
    blurry foreground, bokeh, motion blur, centered, symmetry, off-center, multiple views,
    split screen, vignette, dynamic angle, wide-angle
    """
)

_SUBJECT_EXACT = _phrases(
    """
    solo, multiple girls, multiple boys, everyone, couple, loli, chibi, shota, maid, angel,
    elf, witch, schoolgirl, catgirl, fox girl, wolf girl, bunny girl, demon girl, android,
    monster girl, virtual youtuber, woman, man, child, siblings, twins
    """
)

_WARDROBE_EXACT = _phrases(
    """
    skirt, miniskirt, pleated skirt, shirt, dress, jacket, coat, sweater, hoodie, cardigan,
    vest, blouse, pants, shorts, jeans, uniform, school uniform, serafuku, sailor collar,
    swimsuit, bikini, kimono, yukata, leotard, apron, cape, cloak, sleeves, sleeveless,
    collar, collared shirt, necktie, bowtie, ribbon, bow, frills, lace, open clothes,
    unbuttoned, tucked in, thighhighs, kneehighs, socks, pantyhose, stockings, legwear,
    garter, thighlet, thigh strap, shoes, boots, loafers, sneakers, heels, sandals, slippers,
    barefoot, bare legs, jewelry, necklace, choker, earrings, bracelet, ring, glasses,
    sunglasses, hat, beret, cap, hood, crown, tiara, veil, hairband, hairpin, hairclip,
    hair ornament, hair ribbon, hair bow, hair flower, gloves, scarf, belt, bag, backpack,
    umbrella, weapon, sword, gun, staff, wand, headphones, underwear, panties, bra, corset,
    bodysuit, tights, hakama, obi, sash, suspenders, epaulettes, buttons, zipper, pocket,
    plaid, striped, polka dot, checkered
    """
)

_WARDROBE_TOKENS = _words(
    """
    skirt miniskirt dress shirt jacket coat uniform swimsuit bikini kimono yukata gloves socks
    thighhighs pantyhose stockings shoes boots glasses jewelry choker earrings hairband hairpin
    hairclip thighlet ribbon necktie hoodie sweater leotard panties underwear
    """
)

_WARDROBE_SUFFIXES = (
    " skirt",
    " dress",
    " shirt",
    " jacket",
    " coat",
    " uniform",
    " gloves",
    " socks",
    " shoes",
    " boots",
    " hat",
    " ribbon",
    " bow",
    " sleeves",
    " collar",
    " necktie",
    " thighhighs",
    " pantyhose",
    " stockings",
    " swimsuit",
    " bikini",
    " kimono",
    " hoodie",
    " sweater",
    " shorts",
    " pants",
    " cape",
    " scarf",
    " choker",
    " earrings",
    " glasses",
    " hairband",
    " hairpin",
    " hairclip",
    " ornament",
    " belt",
    " strap",
    " apron",
)

_POSE_EXACT = _phrases(
    """
    smile, grin, open mouth, closed mouth, parted lips, pout, frown, angry, sad, happy, shy,
    embarrassed, surprised, expressionless, serious, smug, wink, closed eyes, one eye closed,
    half-closed eyes, wide-eyed, open eyes, crying, blank eyes, glare, blushing, eye contact,
    standing, sitting, kneeling, lying, on back, on stomach, on side, on bed, on floor,
    on ground, leaning, arms up, arm up, hand up, hands up, arms behind, hands behind,
    crossed arms, crossed legs, spread legs, legs up, knees up, wariza, seiza, squatting,
    crouching, bent over, all fours, walking, running, jumping, floating, flying, dancing,
    sleeping, stretching, holding, hugging, waving, pointing, reaching, peace sign, v, salute,
    covering, adjusting, lifting, pulling, eating, drinking, reading, playing, kissing,
    head tilt, turning around, facing away, facing viewer, contrapposto, arched back
    """
)

_POSE_PREFIXES = (
    "looking ",
    "hand on ",
    "hands on ",
    "finger to ",
    "holding ",
    "leaning ",
    "arms behind ",
    "hands behind ",
)

_APPEARANCE_EXACT = _phrases(
    """
    hair, twintails, ponytail, bangs, ahoge, braid, sidelocks, bun, drill hair, wavy hair,
    curly hair, messy hair, floating hair, eyes, pupils, eyelashes, eyebrows, heterochromia,
    sclera, ears, tail, wings, horns, halo, breasts, chest, cleavage, thighs, legs, feet,
    toes, hands, fingers, collarbone, shoulders, bare shoulders, navel, waist, midriff,
    stomach, armpits, back, neck, hips, ass, skin, blush, sweat, tears, freckles, mole,
    scar, tattoo, fang, teeth, tongue, lips, nails, fingernails, eyeshadow, lipstick, makeup,
    petite, muscular, slender, tan, dark skin, pale skin
    """
)

_APPEARANCE_TOKENS = _words(
    """
    hair twintails ponytail bangs ahoge braid sidelocks eyes pupils eyelashes eyebrows ears
    tail wings horns halo breasts chest cleavage thighs legs feet toes collarbone shoulders
    navel midriff armpits skin blush sweat tears fang teeth tongue nails fingernails
    """
)

_SCENE_EXACT = _phrases(
    """
    sunlight, backlighting, dappled sunlight, rim light, rim lighting, sunbeam, lens flare,
    bright, overexposed, dark, dim lighting, night, moonlight, shadow, dramatic shadow,
    chiaroscuro, warm lighting, cool lighting, indoors, outdoors, window, sunset, sunrise,
    twilight, glowing, neon lights, shaded face, light rays, light particles, bloom,
    spotlight, golden hour, evening, dusk, dawn, morning, day, sky, clouds, rain, snow,
    wind, fog, mist, sun, moon, stars, background, bedroom, bed, bed sheet, pillow, futon,
    couch, sofa, chair, desk, table, curtains, door, wall, floor, ceiling, carpet, rug,
    classroom, school, hallway, corridor, stairs, rooftop, balcony, street, city, building,
    bridge, park, garden, forest, woods, trees, tree, grass, field, meadow, flower, flowers,
    petals, cherry blossoms, rose, leaf, leaves, plant, beach, ocean, sea, water, river,
    lake, pool, puddle, mountain, cafe, restaurant, kitchen, bathroom, bathtub, onsen,
    shrine, temple, church, castle, ruins, library, shop, train, car, station, bench, lamp,
    lantern, candle, fire, smoke, sparkle, sparkles, bubble, bubbles, feather, feathers,
    heart, food, cake, tea, coffee, cup, mug, plate, bottle, book, phone, lighting, light
    """
)

_SCENE_TOKENS = _words(
    """
    background sunlight backlighting sunset sunrise night moonlight indoors outdoors classroom
    bedroom window sky clouds rain snow forest beach ocean
    """
)

_SCENE_SUFFIXES = (" background", " sky", " lighting", " light", " shadow", " blossoms", " petals")


def _split_tokens(norm_space: str) -> tuple[str, ...]:
    base = [part for part in _TOKEN_SPLIT_RE.split(norm_space) if part]
    expanded: list[str] = []
    for part in base:
        expanded.append(part)
        if "-" in part:
            expanded.extend(sub for sub in part.split("-") if sub)
    return tuple(expanded)


def is_nsfw_tag(tag: str, canonical: str = "", extra_nsfw: AbstractSet[str] = frozenset()) -> bool:
    """Return True when a Danbooru tag or canonical ref belongs to NSFW/explicit content."""
    norm_under = normalize_under_tag(tag)
    canon_under = normalize_under_tag(canonical) if canonical else ""
    if extra_nsfw and (norm_under in extra_nsfw or (canon_under and canon_under in extra_nsfw)):
        return True

    for candidate in (tag, canonical):
        if not candidate:
            continue
        norm = normalize_space_tag(candidate)
        if not norm:
            continue
        if norm in EXACT_NSFW_TAGS:
            return True
        if any(norm.startswith(prefix) for prefix in NSFW_PREFIXES):
            return True
        if any(tok in NSFW_TOKENS for tok in _split_tokens(norm)):
            return True
    return False


def classify_tag_group(tag: str, *, is_nsfw: bool = False, category: str = "general", chinese: str = "") -> str:
    """Classify a tag into one of the 8 semantic display groups in `TAG_GROUP_ORDER`."""
    if is_nsfw:
        return "nsfw"
    norm = normalize_space_tag(tag)
    if not norm:
        return "other"
    token_set = set(_split_tokens(norm))

    if (
        norm in _COMPOSITION_EXACT
        or norm.startswith(("from ", "cropped "))
        or norm.endswith((" focus", " out of frame"))
    ):
        return "composition"

    if category == "character" or norm in _SUBJECT_EXACT or bool(_SUBJECT_COUNT_RE.fullmatch(norm)):
        return "subject"

    if (
        norm in _WARDROBE_EXACT
        or any(norm.endswith(sfx) for sfx in _WARDROBE_SUFFIXES)
        or bool(token_set & _WARDROBE_TOKENS)
    ):
        return "wardrobe"

    if norm in _POSE_EXACT or norm in _KAOMOJI_POSE_TAGS or any(norm.startswith(pfx) for pfx in _POSE_PREFIXES):
        return "pose"

    if (
        norm in _APPEARANCE_EXACT
        or norm.startswith("hair ")
        or norm.endswith(" skin")
        or bool(token_set & _APPEARANCE_TOKENS)
    ):
        return "appearance"

    if norm in _SCENE_EXACT or any(norm.endswith(sfx) for sfx in _SCENE_SUFFIXES) or bool(token_set & _SCENE_TOKENS):
        return "scene"

    if chinese:
        if any(k in chinese for k in ("视角", "构图", "特写", "景别", "画外")):
            return "composition"
        if any(
            k in chinese
            for k in (
                "裙",
                "衣",
                "裤",
                "袜",
                "鞋",
                "帽",
                "饰",
                "手套",
                "领带",
                "丝带",
                "蝴蝶结",
                "发箍",
                "发卡",
                "眼镜",
            )
        ):
            return "wardrobe"
        if any(
            k in chinese for k in ("发", "瞳", "眼", "耳", "尾", "翼", "角", "光环", "胸", "腿", "肤", "脸红", "汗")
        ):
            return "appearance"
        if any(
            k in chinese for k in ("坐", "站", "躺", "跪", "笑", "哭", "张嘴", "闭眼", "看向", "手持", "拥抱", "举手")
        ):
            return "pose"
        if any(
            k in chinese
            for k in (
                "背景",
                "光",
                "影",
                "天",
                "夜",
                "黄昏",
                "室",
                "床",
                "窗",
                "花",
                "树",
                "水",
                "雨",
                "雪",
                "海",
                "街",
                "房",
            )
        ):
            return "scene"

    return "other"
