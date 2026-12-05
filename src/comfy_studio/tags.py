"""Canonical Danbooru tag normalizers, shared NSFW vocabularies, and cached compact-v1 lexicon loader."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path
from threading import RLock
from typing import cast

from .paths import find_studio_repo_root

_WHITESPACE_RE = re.compile(r"\s+")
_COMPACT_SEP_RE = re.compile(r"[_\s]+")
_KAOMOJI_RE = re.compile(
    r"^(?:[a-z0-9^<>+=\-@*;:'\".,/|\\!?~`]_+[a-z0-9^<>+=\-@*;:'\".,/|\\!?~`]"
    r"|[:;=8xX]['\"\-]?[)D(\[\]pPoO3/\\|*])$"
)

SENSITIVE_RATINGS = frozenset({"rating:e", "rating:q", "rating:explicit", "rating:questionable"})


def _phrases(raw: str) -> frozenset[str]:
    return frozenset(part.strip() for part in raw.split(",") if part.strip())


def _words(raw: str) -> frozenset[str]:
    return frozenset(raw.split())


EXPLICIT_NSFW_TAGS: frozenset[str] = _phrases(
    """
    nude, completely nude, naked, topless, bottomless, nipples, erect nipples, puffy nipples,
    inverted nipples, areolae, areola slip, nipple slip, nipslip, exposed breasts, underboob,
    pussy, vaginal, clitoris, labia, vulva, mons pubis, pubic hair, female pubic hair,
    male pubic hair, penis, erection, erect penis, testicles, scrotum, glans, anus, butthole,
    genitals, perineum, genital peek, pussy peek, panty peek, upskirt, no panties, no underwear,
    cameltoe, pussy juice, precum, cum, cumshot, creampie, internal cumshot, bukkake, facial,
    cumdrip, gokkun, ejaculation, orgasm, female orgasm, squirting, lactation, lactating,
    futanari, sex, group sex, threesome, orgy, gangbang, penetration, double penetration,
    vaginal sex, anal, anal sex, oral, fellatio, cunnilingus, irrumatio, deepthroat, paizuri,
    titjob, handjob, footjob, thighjob, thigh sex, intercrural, buttjob, masturbation,
    female masturbation, male masturbation, fingering, clitoral stimulation, imminent penetration,
    imminent sex, after sex, missionary, doggy style, cowgirl position, reverse cowgirl position,
    mating press, sex from behind, ahegao, fucked silly, spread pussy, spread ass, spread anus,
    vibrator, dildo, sex toy, anal beads, butt plug, uncensored, censored, mosaic censoring,
    bar censor, censor bar, convenient censoring, hentai, r-18, r18, nsfw
    """
)

EXPLICIT_NSFW_PREFIXES: tuple[str, ...] = (
    "naked ",
    "cum ",
    "spread pussy",
    "spread anus",
    "no panties",
    "no bra",
)

_EXTRA_NSFW_TAGS: frozenset[str] = _phrases(
    """
    rating:e, rating:q, rating:explicit, rating:questionable,
    sideboob, no bra, pantyshot, panties aside, panties down, panties around one leg,
    pulling down panties, clothes aside, clothing aside, bra pull, bra lift, bra slip, open bra,
    wardrobe malfunction, butt crack, naked apron, naked shirt, naked ribbon, naked towel,
    naked coat, naked jacket, naked sweater, naked cape, naked hoodie, naked overalls,
    naked cloak, naked bandage, naked sheet, public nudity, exhibitionism, flashing,
    striptease, stripping, flaccid, foreskin, breast milk, hermaphrodite, x-ray, cross-section,
    uterus, cervix, cervical penetration, stomach bulge, belly bulge, womb tattoo, crotch tattoo,
    pubic tattoo, peeing, urination, wetting, watersports, scat, enema, prolapse, gape,
    pussy gape, anal gape, rape, reverse rape, molestation, chikan, groping, fondling,
    breast grab, breast squeeze, breast press, ass grab, crotch grab, hand in panties,
    hand under skirt, armpit sex, hairjob, grinding, tribadism, frottage, nipple stimulation,
    nipple tweak, nipple pull, nipple sucking, breast sucking, after vaginal, after anal,
    after masturbation, girl on top, standing sex, spooning, suspended congress, piledriver,
    full nelson, prone bone, amazon position, 69, spitroast, straddling, egg vibrator,
    hitachi magic wand, onahole, fleshlight, bdsm, bondage, shibari, tied up, hogtie, ball gag,
    crotch rope, nipple clamps, nipple piercing, clitoris piercing, genital piercing,
    chastity belt, chastity cage, pasties, nipple covers, crotchless, crotchless panties,
    micro bikini, sling swimsuit, thong, g-string, lingerie, tentacle sex, mind break, condom,
    used condom, condom wrapper, condom on penis, fisting, anal fisting, vaginal fisting,
    light censor, heart censor, steam censor, erotic, lewd, ecchi, porn, french kiss, deep kiss,
    saliva trail, string of saliva
    """
)

EXACT_NSFW_TAGS: frozenset[str] = EXPLICIT_NSFW_TAGS | _EXTRA_NSFW_TAGS

NSFW_TOKENS: frozenset[str] = _words(
    """
    nipple nipples areola areolae pussy penis vaginal clitoris labia vulva pubic testicles
    scrotum erection anus butthole genitals genital cum precum cumshot creampie bukkake
    cumdrip orgasm ejaculation squirting paizuri fellatio cunnilingus handjob footjob thighjob
    titjob buttjob masturbation fingering penetration ahegao futanari bdsm shibari dildo
    vibrator crotchless nipslip cameltoe pantyshot upskirt underboob sideboob lactation
    lactating urination watersports peeing fisting prolapse cervix cervical uterus condom
    bondage hogtie pasties lingerie thong g-string onahole fleshlight rape gangbang orgy
    threesome spitroast deepthroat irrumatio tribadism frottage gokkun nsfw hentai erotic lewd
    censored uncensored censoring censor nude topless bottomless sex anal
    """
)

NSFW_PREFIXES: tuple[str, ...] = (
    *EXPLICIT_NSFW_PREFIXES,
    "panty ",
    "panties aside",
    "panties down",
    "breast grab",
    "breast squeeze",
    "breast press",
    "ass grab",
    "crotch grab",
)


def normalize_space_tag(raw: str) -> str:
    """Normalize Danbooru tag to lowercase single-spaced form with unescaped parens."""
    cleaned = raw.strip().replace("\\(", "(").replace("\\)", ")").replace("_", " ").casefold()
    return _WHITESPACE_RE.sub(" ", cleaned)


def normalize_under_tag(raw: str) -> str:
    """Normalize Danbooru tag to lowercase underscore-joined form with unescaped parens."""
    cleaned = raw.strip().replace("\\(", "(").replace("\\)", ")").replace("_", " ").casefold()
    return _WHITESPACE_RE.sub("_", cleaned)


def normalize_lora_tag(raw: str) -> str:
    """Convert underscored Danbooru tags to WAI-friendly space form while preserving kaomoji."""
    cleaned = _WHITESPACE_RE.sub(" ", raw.strip().lower())
    if not cleaned or _KAOMOJI_RE.fullmatch(cleaned):
        return cleaned
    if "_" in cleaned and any(ch.isalpha() for ch in cleaned):
        return _WHITESPACE_RE.sub(" ", cleaned.replace("_", " ")).strip()
    return cleaned


def tag_key_variants(text: str) -> tuple[str, ...]:
    """Return deduplicated lookup variants (raw, underscored, spaced, compact) for a tag phrase."""
    trimmed = text.strip().casefold().replace("\\(", "(").replace("\\)", ")")
    if not trimmed:
        return ()
    under = _WHITESPACE_RE.sub("_", trimmed)
    spaced = under.replace("_", " ")
    compact = _COMPACT_SEP_RE.sub("", trimmed)
    variants: list[str] = []
    for candidate in (trimmed, under, spaced, compact):
        if candidate and candidate not in variants:
            variants.append(candidate)
    return tuple(variants)


def unified_tags_json_path(repo_root: Path | None = None) -> Path:
    """Return the canonical `compact-v1` bilingual Danbooru dictionary JSON path."""
    if repo_root is None:
        try:
            repo_root = find_studio_repo_root()
        except FileNotFoundError:
            repo_root = Path(__file__).resolve().parents[2]
    return repo_root / "apps" / "desktop" / "src" / "studio" / "integrations" / "keyword" / "data" / "tags.json"


@dataclass(frozen=True, slots=True)
class CompactTagRow:
    canonical: str
    category: str
    count: int
    aliases: tuple[str, ...]
    translation: str
    wiki: str


@dataclass(frozen=True, slots=True)
class CompactTagDataset:
    path: Path | None
    mtime_ns: int
    rows: tuple[CompactTagRow, ...]


_COMPACT_LOCK = RLock()
_COMPACT_CACHE: dict[str, tuple[int, CompactTagDataset]] = {}


def load_compact_tags(path: Path | None = None, *, repo_root: Path | None = None) -> CompactTagDataset:
    """Load and mtime-cache the unified `compact-v1` tag dictionary once across Studio and Vision."""
    target = path if path is not None else unified_tags_json_path(repo_root)
    if not target.is_file():
        return CompactTagDataset(path=None, mtime_ns=0, rows=())
    resolved = target.resolve()
    mtime_ns = resolved.stat().st_mtime_ns
    cache_key = str(resolved)
    with _COMPACT_LOCK:
        cached = _COMPACT_CACHE.get(cache_key)
        if cached is not None and cached[0] == mtime_ns:
            return cached[1]

    raw: object = json.loads(resolved.read_text(encoding="utf-8"))
    parsed_rows: list[CompactTagRow] = []
    if isinstance(raw, dict):
        raw_dict = cast(dict[str, object], raw)
        raw_cats = raw_dict.get("categories")
        categories: list[str] = (
            [item if isinstance(item, str) else "Unknown" for item in cast(list[object], raw_cats)]
            if isinstance(raw_cats, list)
            else []
        )
        rows_obj = raw_dict.get("rows")
        if isinstance(rows_obj, list):
            for entry in cast(list[object], rows_obj):
                if not isinstance(entry, list) or not entry:
                    continue
                row = cast(list[object], entry)
                canonical = row[0] if isinstance(row[0], str) else ""
                if not canonical:
                    continue
                cat_idx = row[1] if len(row) > 1 and type(row[1]) is int else -1
                category = categories[cat_idx] if 0 <= cat_idx < len(categories) else "Unknown"
                raw_cnt = row[2] if len(row) > 2 else 0
                count = int(raw_cnt) if isinstance(raw_cnt, int | float) and not isinstance(raw_cnt, bool) else 0
                raw_aliases = row[3] if len(row) > 3 else None
                aliases = (
                    tuple(item for item in cast(list[object], raw_aliases) if isinstance(item, str) and item)
                    if isinstance(raw_aliases, list)
                    else ()
                )
                translation = row[4] if len(row) > 4 and isinstance(row[4], str) else ""
                wiki = row[5] if len(row) > 5 and isinstance(row[5], str) else ""
                parsed_rows.append(
                    CompactTagRow(
                        canonical=canonical,
                        category=category,
                        count=count,
                        aliases=aliases,
                        translation=translation,
                        wiki=wiki,
                    )
                )

    dataset = CompactTagDataset(path=resolved, mtime_ns=mtime_ns, rows=tuple(parsed_rows))
    with _COMPACT_LOCK:
        _COMPACT_CACHE[cache_key] = (mtime_ns, dataset)
    return dataset
