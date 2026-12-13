use std::collections::HashSet;
use std::sync::LazyLock;

use workbench_dictionary::{is_nsfw_tag, normalize_space_tag};

/// Unambiguously explicit anatomical or sexual tags (calibrated for PixAI v1.0).
const EXPLICIT_ONLY_RAW: &str = "\
nude, completely nude, naked, topless, bottomless, nipples, erect nipples, puffy nipples,
inverted nipples, areolae, areola, areola slip, nipple slip, nipslip, exposed breasts,
breasts out, breast slip, pussy, vaginal, clitoris, labia, vulva, mons pubis, pubic hair,
female pubic hair, male pubic hair, penis, erection, erect penis, testicles, scrotum, glans,
anus, butthole, genitals, perineum, genital peek, pussy peek, no panties, no underwear,
pussy juice, precum, cum, cumshot, creampie, internal cumshot, bukkake, facial,
cumdrip, gokkun, ejaculation, orgasm, female orgasm, squirting, lactation, lactating,
futanari, sex, group sex, threesome, orgy, gangbang, penetration, double penetration,
vaginal sex, anal, anal sex, oral, fellatio, cunnilingus, irrumatio, deepthroat, paizuri,
titjob, handjob, footjob, thighjob, thigh sex, intercrural, buttjob, masturbation,
female masturbation, male masturbation, fingering, clitoral stimulation, imminent penetration,
imminent sex, after sex, missionary, doggy style, cowgirl position, reverse cowgirl position,
mating press, sex from behind, ahegao, fucked silly, spread pussy, spread ass, spread anus,
vibrator, dildo, sex toy, anal beads, butt plug, uncensored, censored, mosaic censoring,
bar censor, censor bar, convenient censoring, hentai, r-18, r18, nsfw";

/// Suggestive / ecchi tags that are questionable alone and explicit when multiple co-occur.
const SUGGESTIVE_RAW: &str = "\
underboob, sideboob, panty peek, upskirt, cameltoe, no bra, see-through, micro bikini,
lingerie, bondage, bdsm, torn clothes, ass visible through thighs, nipple cutout,
breast press, straddling, groping, breast grab, ass grab, clothes lift, panties aside,
skirt lift, spread legs, open clothes, unbuttoned, partially unbuttoned, naked apron,
naked ribbon, naked towel, naked shirt, naked coat, naked sweater, bikini aside";

pub(crate) const EXPLICIT_PREFIXES: &[&str] = &[
    "naked ",
    "cum ",
    "spread pussy",
    "spread anus",
    "no panties",
];

pub(crate) static EXPLICIT_SET: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    EXPLICIT_ONLY_RAW
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect()
});

static SUGGESTIVE_SET: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    SUGGESTIVE_RAW
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect()
});

const PIXAI_EXPLICIT_THRESHOLD: f64 = 0.32;
const PIXAI_COOCCUR_EXPLICIT_MIN: f64 = 0.22;
const PIXAI_COOCCUR_SUGGESTIVE_MIN: f64 = 0.38;

#[derive(Debug, Clone, PartialEq)]
pub struct EvaluatedNsfw {
    pub is_nsfw: bool,
    pub level: &'static str,
    pub score: f64,
    pub source: &'static str,
}

/// Evaluate canonical NSFW verdict from scored `(category, tag, score)` entries.
/// Calibrated for PixAI v1.0 (which emits `general` / `character` tags without `rating:*`)
/// while remaining compatible with rating-emitting taggers.
pub fn evaluate_tags_nsfw(tags: &[(String, String, f64)]) -> Option<EvaluatedNsfw> {
    if tags.is_empty() {
        return None;
    }

    let mut r_explicit = 0.0_f64;
    let mut r_questionable = 0.0_f64;
    let mut r_safe = 0.0_f64;
    let mut max_explicit = 0.0_f64;
    let mut max_questionable = 0.0_f64;
    let mut suggestive_hits = 0_usize;
    let mut general_count = 0_usize;

    for (category, raw_tag, score) in tags {
        let norm = normalize_space_tag(raw_tag);
        let cat = category.to_lowercase();
        if cat == "rating" || norm.starts_with("rating:") {
            if matches!(norm.as_str(), "rating:e" | "rating:explicit" | "explicit") {
                r_explicit = r_explicit.max(*score);
            } else if matches!(
                norm.as_str(),
                "rating:q" | "rating:questionable" | "questionable"
            ) {
                r_questionable = r_questionable.max(*score);
            } else {
                r_safe = r_safe.max(*score);
            }
            continue;
        }
        if cat == "general" {
            general_count += 1;
        }
        if EXPLICIT_SET.contains(norm.as_str())
            || EXPLICIT_PREFIXES.iter().any(|pfx| norm.starts_with(pfx))
        {
            max_explicit = max_explicit.max(*score);
        } else if SUGGESTIVE_SET.contains(norm.as_str()) || is_nsfw_tag(&norm, "") {
            max_questionable = max_questionable.max(*score);
            if *score >= PIXAI_COOCCUR_SUGGESTIVE_MIN {
                suggestive_hits += 1;
            }
        }
    }

    if r_explicit >= 0.35
        || (r_explicit >= 0.25 && r_explicit >= r_questionable && r_explicit >= r_safe)
    {
        return Some(EvaluatedNsfw {
            is_nsfw: true,
            level: "explicit",
            score: round4(r_explicit.max(max_explicit)),
            source: "pixai",
        });
    }
    if max_explicit >= PIXAI_EXPLICIT_THRESHOLD
        || (max_explicit >= PIXAI_COOCCUR_EXPLICIT_MIN && max_questionable >= 0.42)
        || suggestive_hits >= 2
    {
        return Some(EvaluatedNsfw {
            is_nsfw: true,
            level: "explicit",
            score: round4(r_explicit.max(max_explicit).max(max_questionable)),
            source: "pixai",
        });
    }
    if r_questionable >= 0.45 || max_questionable >= 0.45 {
        return Some(EvaluatedNsfw {
            is_nsfw: false,
            level: "questionable",
            score: round4(r_questionable.max(max_questionable)),
            source: "pixai",
        });
    }
    if r_safe > 0.0 || general_count >= 2 {
        return Some(EvaluatedNsfw {
            is_nsfw: false,
            level: "safe",
            score: round4((1.0 - r_safe.max(0.75)).max(0.02)),
            source: "pixai",
        });
    }
    None
}

fn round4(value: f64) -> f64 {
    (value * 10_000.0).round() / 10_000.0
}
