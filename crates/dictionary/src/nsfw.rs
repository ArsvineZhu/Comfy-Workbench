use std::collections::HashSet;
use std::sync::LazyLock;

use crate::model::{TagCategory, TagGroup, normalize_space_tag, normalize_under_tag, strip_weight};

pub const SENSITIVE_RATINGS: &[&str] = &[
    "rating:e",
    "rating:q",
    "rating:explicit",
    "rating:questionable",
];

const EXPLICIT_NSFW_RAW: &str = "\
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
bar censor, censor bar, convenient censoring, hentai, r-18, r18, nsfw";

const EXTRA_NSFW_RAW: &str = "\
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
saliva trail, string of saliva";

const NSFW_TOKENS_RAW: &str = "\
nipple nipples areola areolae pussy penis vaginal clitoris labia vulva pubic testicles
scrotum erection anus butthole genitals genital cum precum cumshot creampie bukkake
cumdrip orgasm ejaculation squirting paizuri fellatio cunnilingus handjob footjob thighjob
titjob buttjob masturbation fingering penetration ahegao futanari bdsm shibari dildo
vibrator crotchless nipslip cameltoe pantyshot upskirt underboob sideboob lactation
lactating urination watersports peeing fisting prolapse cervix cervical uterus condom
bondage hogtie pasties lingerie thong g-string onahole fleshlight rape gangbang orgy
threesome spitroast deepthroat irrumatio tribadism frottage gokkun nsfw hentai erotic lewd
censored uncensored censoring censor nude topless bottomless sex anal";

pub const NSFW_PREFIXES: &[&str] = &[
    "naked ",
    "cum ",
    "spread pussy",
    "spread anus",
    "no panties",
    "no bra",
    "panty ",
    "panties aside",
    "panties down",
    "breast grab",
    "breast squeeze",
    "breast press",
    "ass grab",
    "crotch grab",
];

const COMPOSITION_EXACT_RAW: &str = "\
from below, from above, from behind, from side, dutch angle, pov, fisheye, straight-on,
profile, eye level, foreshortening, perspective, full body, upper body, lower body,
cowboy shot, portrait, close-up, wide shot, very wide shot, out of frame,
feet out of frame, head out of frame, cropped, depth of field, blurry background,
blurry foreground, bokeh, motion blur, centered, symmetry, off-center, multiple views,
split screen, vignette, dynamic angle, wide-angle";

const SUBJECT_EXACT_RAW: &str = "\
solo, multiple girls, multiple boys, everyone, couple, loli, chibi, shota, maid, angel,
elf, witch, schoolgirl, catgirl, fox girl, wolf girl, bunny girl, demon girl, android,
monster girl, virtual youtuber, woman, man, child, siblings, twins";

const WARDROBE_EXACT_RAW: &str = "\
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
plaid, striped, polka dot, checkered";

const WARDROBE_TOKENS_RAW: &str = "\
skirt miniskirt dress shirt jacket coat uniform swimsuit bikini kimono yukata gloves socks
thighhighs pantyhose stockings shoes boots glasses jewelry choker earrings hairband hairpin
hairclip thighlet ribbon necktie hoodie sweater leotard panties underwear";

const WARDROBE_SUFFIXES: &[&str] = &[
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
];

const POSE_EXACT_RAW: &str = "\
smile, grin, open mouth, closed mouth, parted lips, pout, frown, angry, sad, happy, shy,
embarrassed, surprised, expressionless, serious, smug, wink, closed eyes, one eye closed,
half-closed eyes, wide-eyed, open eyes, crying, blank eyes, glare, blushing, eye contact,
standing, sitting, kneeling, lying, on back, on stomach, on side, on bed, on floor,
on ground, leaning, arms up, arm up, hand up, hands up, arms behind, hands behind,
crossed arms, crossed legs, spread legs, legs up, knees up, wariza, seiza, squatting,
crouching, bent over, all fours, walking, running, jumping, floating, flying, dancing,
sleeping, stretching, holding, hugging, waving, pointing, reaching, peace sign, v, salute,
covering, adjusting, lifting, pulling, eating, drinking, reading, playing, kissing,
head tilt, turning around, facing away, facing viewer, contrapposto, arched back";

const POSE_PREFIXES: &[&str] = &[
    "looking ",
    "hand on ",
    "hands on ",
    "finger to ",
    "holding ",
    "leaning ",
    "arms behind ",
    "hands behind ",
];

const KAOMOJI_POSE_TAGS: &[&str] = &[
    ":d", ":o", ":p", ":3", ";d", ";p", "^_^", ">_<", "o_o", "0_0", "uwu", "owo", "xd",
];

const APPEARANCE_EXACT_RAW: &str = "\
hair, twintails, ponytail, bangs, ahoge, braid, sidelocks, bun, drill hair, wavy hair,
curly hair, messy hair, floating hair, eyes, pupils, eyelashes, eyebrows, heterochromia,
sclera, ears, tail, wings, horns, halo, breasts, chest, cleavage, thighs, legs, feet,
toes, hands, fingers, collarbone, shoulders, bare shoulders, navel, waist, midriff,
stomach, armpits, back, neck, hips, ass, skin, blush, sweat, tears, freckles, mole,
scar, tattoo, fang, teeth, tongue, lips, nails, fingernails, eyeshadow, lipstick, makeup,
petite, muscular, slender, tan, dark skin, pale skin";

const APPEARANCE_TOKENS_RAW: &str = "\
hair twintails ponytail bangs ahoge braid sidelocks eyes pupils eyelashes eyebrows ears
tail wings horns halo breasts chest cleavage thighs legs feet toes collarbone shoulders
navel midriff armpits skin blush sweat tears fang teeth tongue nails fingernails";

const SCENE_EXACT_RAW: &str = "\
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
heart, food, cake, tea, coffee, cup, mug, plate, bottle, book, phone, lighting, light";

const SCENE_TOKENS_RAW: &str = "\
background sunlight backlighting sunset sunrise night moonlight indoors outdoors classroom
bedroom window sky clouds rain snow forest beach ocean";

const SCENE_SUFFIXES: &[&str] = &[
    " background",
    " sky",
    " lighting",
    " light",
    " shadow",
    " blossoms",
    " petals",
];

fn phrase_set(raw: &'static str) -> HashSet<&'static str> {
    // Leak-free static slices directly from the &'static str literal.
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect()
}

fn word_set(raw: &'static str) -> HashSet<&'static str> {
    raw.split_whitespace().collect()
}

static EXACT_NSFW_SET: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    let mut set = phrase_set(EXPLICIT_NSFW_RAW);
    set.extend(phrase_set(EXTRA_NSFW_RAW));
    set
});
static NSFW_TOKEN_SET: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| word_set(NSFW_TOKENS_RAW));
static COMPOSITION_EXACT_SET: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| phrase_set(COMPOSITION_EXACT_RAW));
static SUBJECT_EXACT_SET: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| phrase_set(SUBJECT_EXACT_RAW));
static WARDROBE_EXACT_SET: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| phrase_set(WARDROBE_EXACT_RAW));
static WARDROBE_TOKEN_SET: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| word_set(WARDROBE_TOKENS_RAW));
static POSE_EXACT_SET: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| phrase_set(POSE_EXACT_RAW));
static APPEARANCE_EXACT_SET: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| phrase_set(APPEARANCE_EXACT_RAW));
static APPEARANCE_TOKEN_SET: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| word_set(APPEARANCE_TOKENS_RAW));
static SCENE_EXACT_SET: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| phrase_set(SCENE_EXACT_RAW));
static SCENE_TOKEN_SET: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| word_set(SCENE_TOKENS_RAW));

fn split_tokens(norm_space: &str) -> Vec<&str> {
    let mut expanded = Vec::new();
    for part in norm_space.split(|ch: char| {
        ch.is_whitespace() || matches!(ch, '(' | ')' | ',' | '[' | ']' | '{' | '}' | ':' | '/')
    }) {
        if part.is_empty() {
            continue;
        }
        expanded.push(part);
        if part.contains('-') {
            for sub in part.split('-') {
                if !sub.is_empty() {
                    expanded.push(sub);
                }
            }
        }
    }
    expanded
}

/// Authoritative NSFW tag check matching `src/comfy_studio/vision/tag_classifier.py::is_nsfw_tag`.
pub fn is_nsfw_tag(tag: &str, canonical: &str) -> bool {
    is_nsfw_tag_with_extras::<std::collections::hash_map::RandomState>(tag, canonical, None)
}

pub fn is_nsfw_tag_with_extras<S: std::hash::BuildHasher>(
    tag: &str,
    canonical: &str,
    extra_nsfw: Option<&HashSet<String, S>>,
) -> bool {
    if let Some(extras) = extra_nsfw {
        let norm_under = normalize_under_tag(tag);
        if extras.contains(&norm_under) {
            return true;
        }
        if !canonical.is_empty() {
            let canon_under = normalize_under_tag(canonical);
            if extras.contains(&canon_under) {
                return true;
            }
        }
    }

    for candidate in [tag, canonical] {
        if candidate.is_empty() {
            continue;
        }
        let trimmed_lower = candidate.trim().to_lowercase();
        if SENSITIVE_RATINGS.contains(&trimmed_lower.as_str()) {
            return true;
        }
        let norm = normalize_space_tag(candidate);
        if norm.is_empty() {
            continue;
        }
        if EXACT_NSFW_SET.contains(norm.as_str()) {
            return true;
        }
        if NSFW_PREFIXES.iter().any(|prefix| norm.starts_with(prefix)) {
            return true;
        }
        if split_tokens(&norm)
            .iter()
            .any(|tok| NSFW_TOKEN_SET.contains(*tok))
        {
            return true;
        }
    }
    false
}

/// Check if a raw comma/newline-delimited prompt contains any explicit/NSFW tag.
pub fn has_explicit_prompt_tags(prompt: &str) -> bool {
    prompt
        .split([',', ';', '\n', '|'])
        .map(strip_weight)
        .any(|tag| !tag.is_empty() && is_nsfw_tag(&tag, ""))
}

fn is_subject_count_tag(norm: &str) -> bool {
    let bytes = norm.as_bytes();
    let digit_end = bytes.iter().take_while(|b| b.is_ascii_digit()).count();
    if digit_end == 0 {
        return false;
    }
    matches!(&norm[digit_end..], "girl" | "girls" | "boy" | "boys")
}

/// Classify a tag into one of the 8 semantic groups matching `tag_classifier.py`.
pub fn classify_tag_group(
    tag: &str,
    is_nsfw: bool,
    category: TagCategory,
    chinese: &str,
) -> TagGroup {
    if is_nsfw {
        return TagGroup::Nsfw;
    }
    let norm = normalize_space_tag(tag);
    if norm.is_empty() {
        return TagGroup::Other;
    }
    let tokens = split_tokens(&norm);

    if COMPOSITION_EXACT_SET.contains(norm.as_str())
        || norm.starts_with("from ")
        || norm.starts_with("cropped ")
        || norm.ends_with(" focus")
        || norm.ends_with(" out of frame")
    {
        return TagGroup::Composition;
    }

    if category == TagCategory::Character
        || SUBJECT_EXACT_SET.contains(norm.as_str())
        || is_subject_count_tag(&norm)
    {
        return TagGroup::Subject;
    }

    if WARDROBE_EXACT_SET.contains(norm.as_str())
        || WARDROBE_SUFFIXES.iter().any(|sfx| norm.ends_with(sfx))
        || tokens.iter().any(|tok| WARDROBE_TOKEN_SET.contains(*tok))
    {
        return TagGroup::Wardrobe;
    }

    if POSE_EXACT_SET.contains(norm.as_str())
        || KAOMOJI_POSE_TAGS.contains(&norm.as_str())
        || POSE_PREFIXES.iter().any(|pfx| norm.starts_with(pfx))
    {
        return TagGroup::Pose;
    }

    if APPEARANCE_EXACT_SET.contains(norm.as_str())
        || norm.starts_with("hair ")
        || norm.ends_with(" skin")
        || tokens.iter().any(|tok| APPEARANCE_TOKEN_SET.contains(*tok))
    {
        return TagGroup::Appearance;
    }

    if SCENE_EXACT_SET.contains(norm.as_str())
        || SCENE_SUFFIXES.iter().any(|sfx| norm.ends_with(sfx))
        || tokens.iter().any(|tok| SCENE_TOKEN_SET.contains(*tok))
    {
        return TagGroup::Scene;
    }

    classify_by_chinese(chinese)
}

fn classify_by_chinese(chinese: &str) -> TagGroup {
    if chinese.is_empty() {
        return TagGroup::Other;
    }
    if ["视角", "构图", "特写", "景别", "画外"]
        .iter()
        .any(|k| chinese.contains(k))
    {
        return TagGroup::Composition;
    }
    if [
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
    ]
    .iter()
    .any(|k| chinese.contains(k))
    {
        return TagGroup::Wardrobe;
    }
    if [
        "发", "瞳", "眼", "耳", "尾", "翼", "角", "光环", "胸", "腿", "肤", "脸红", "汗",
    ]
    .iter()
    .any(|k| chinese.contains(k))
    {
        return TagGroup::Appearance;
    }
    if [
        "坐", "站", "躺", "跪", "笑", "哭", "张嘴", "闭眼", "看向", "手持", "拥抱", "举手",
    ]
    .iter()
    .any(|k| chinese.contains(k))
    {
        return TagGroup::Pose;
    }
    if [
        "背景", "光", "影", "天", "夜", "黄昏", "室", "床", "窗", "花", "树", "水", "雨", "雪",
        "海", "街", "房",
    ]
    .iter()
    .any(|k| chinese.contains(k))
    {
        return TagGroup::Scene;
    }
    TagGroup::Other
}
