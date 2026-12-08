//! Bilingual tag dictionary snapshot builder, fast search, spellcheck, lint, and NSFW classifier.

pub mod builder;
pub mod index;
pub mod lint;
mod lint_defaults;
pub mod model;
pub mod nsfw;
pub mod overlay;
pub mod search;
pub mod spell;

pub use builder::{
    BuildStats, CategoryStats, build_snapshot, check_snapshot, decode_snapshot, encode_snapshot,
    encode_snapshot_with_level, load_snapshot_file, write_snapshot,
};
pub use index::DictionaryIndex;
pub use lint::{
    LintRule, LintRulesDocument, default_lint_rules, lint_prompt, load_lint_rules, save_lint_rules,
    validate_lint_rules,
};
pub use model::{
    DictionaryEntry, DictionaryError, DictionarySnapshot, SNAPSHOT_FORMAT_VERSION, SnapshotSource,
    TagCategory, TagGroup, has_balanced_delimiters, normalize_space_tag, normalize_tag,
    normalize_under_tag, strip_weight,
};
pub use nsfw::{
    NSFW_PREFIXES, SENSITIVE_RATINGS, classify_tag_group, has_explicit_prompt_tags, is_nsfw_tag,
    is_nsfw_tag_with_extras,
};
pub use overlay::{CustomTagEntry, CustomTagOverlay, append_whitelist_tag, load_custom_tags};
pub use search::SearchOptions;
pub use spell::{SpellCandidate, SpellIndex, bounded_edit_distance};
