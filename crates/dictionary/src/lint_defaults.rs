use workbench_contracts::LintSeverity;

use crate::lint::{LintRule, LintRulesDocument};

type ExclSpec = (
    &'static str,
    &'static str,
    LintSeverity,
    &'static [&'static str],
    &'static str,
);
type ContraSpec = (
    &'static str,
    &'static str,
    LintSeverity,
    &'static [&'static str],
    &'static [&'static str],
    &'static str,
);

const BUILTIN_EXCLUSIVES: &[ExclSpec] = &[
    (
        "framing-shot",
        "Framing shot conflict",
        LintSeverity::Warning,
        &[
            "full body",
            "cowboy shot",
            "upper body",
            "portrait",
            "close-up",
            "wide shot",
            "very wide shot",
        ],
        "Multiple framing shot tags active simultaneously",
    ),
    (
        "camera-angle",
        "Camera angle conflict",
        LintSeverity::Warning,
        &[
            "from above",
            "from below",
            "from behind",
            "from side",
            "straight-on",
            "dutch angle",
        ],
        "Multiple primary camera angles specified together",
    ),
    (
        "eye-gaze",
        "Eye gaze conflict",
        LintSeverity::Warning,
        &[
            "looking at viewer",
            "looking away",
            "looking back",
            "looking up",
            "looking down",
            "eyes closed",
        ],
        "Multiple gaze directions or closed eyes active together",
    ),
    (
        "lighting-time",
        "Time of day conflict",
        LintSeverity::Warning,
        &["day", "night", "sunset", "sunrise", "twilight", "darkness"],
        "Conflicting time-of-day lighting tags",
    ),
    (
        "girl-count",
        "Girl count conflict",
        LintSeverity::Error,
        &["1girl", "2girls", "3girls", "multiple girls"],
        "Conflicting subject count tags",
    ),
    (
        "main-posture",
        "Main posture conflict",
        LintSeverity::Warning,
        &[
            "standing",
            "sitting",
            "lying",
            "kneeling",
            "squatting",
            "on back",
            "on stomach",
        ],
        "Multiple primary body postures active simultaneously",
    ),
    (
        "hair-length-conflict",
        "Hair length conflict",
        LintSeverity::Warning,
        &[
            "short hair",
            "medium hair",
            "long hair",
            "very long hair",
            "absurdly long hair",
        ],
        "Multiple hair length tags conflict",
    ),
];

const BUILTIN_CONTRADICTIONS: &[ContraSpec] = &[
    (
        "solo-vs-multi",
        "Solo vs multiple subjects",
        LintSeverity::Error,
        &["solo"],
        &[
            "2girls",
            "3girls",
            "multiple girls",
            "2boys",
            "multiple boys",
            "group",
            "crowd",
        ],
        "solo contradicts multi-subject tags",
    ),
    (
        "environment-indoor-outdoor",
        "Indoor vs outdoor environment",
        LintSeverity::Warning,
        &["indoors", "bedroom", "classroom", "office"],
        &["outdoors", "sky", "blue sky", "forest", "beach", "street"],
        "Indoor and outdoor scene tags active together",
    ),
    (
        "footwear-conflict",
        "Barefoot vs footwear",
        LintSeverity::Warning,
        &["barefoot", "no shoes"],
        &[
            "boots",
            "high heels",
            "sneakers",
            "loafers",
            "mary janes",
            "shoes",
        ],
        "Barefoot and footwear tags active together",
    ),
    (
        "simple-vs-detailed-bg",
        "Simple vs detailed background",
        LintSeverity::Warning,
        &[
            "simple background",
            "white background",
            "black background",
            "grey background",
        ],
        &["detailed background", "scenery", "landscape", "cityscape"],
        "Simple background contradicts detailed scenery tags",
    ),
];

fn slist(items: &[&str]) -> Vec<String> {
    items.iter().map(|item| (*item).to_owned()).collect()
}

/// Built-in semantic conflict rules matching `src/comfy_studio/studio/intelligence/lint_rules.py`.
pub fn default_lint_rules() -> LintRulesDocument {
    let mut rules = Vec::with_capacity(BUILTIN_EXCLUSIVES.len() + BUILTIN_CONTRADICTIONS.len());
    for &(id, label, severity, tags, message) in BUILTIN_EXCLUSIVES {
        rules.push(LintRule::MutuallyExclusive {
            id: id.to_owned(),
            label: label.to_owned(),
            severity,
            tags: slist(tags),
            message: Some(message.to_owned()),
            enabled: true,
        });
    }
    for &(id, label, severity, left, right, message) in BUILTIN_CONTRADICTIONS {
        rules.push(LintRule::Contradiction {
            id: id.to_owned(),
            label: label.to_owned(),
            severity,
            left: slist(left),
            right: slist(right),
            message: Some(message.to_owned()),
            enabled: true,
        });
    }
    LintRulesDocument {
        version: 1,
        exempt_patterns: slist(&["BREAK", "AND", "<lora:*>", "embedding:*"]),
        rules,
    }
}
