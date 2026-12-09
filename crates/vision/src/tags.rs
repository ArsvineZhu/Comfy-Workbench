use std::collections::HashSet;

use workbench_contracts::{
    AssetNsfwVerdict, AssetPalette, AssetTag, AssetUserTagState, CharacterColorDto, ComputeReceipt,
    EffectiveAssetTagItem, EffectiveAssetTags, MediaPolicy, VisionAnalysisResult,
    WatermarkCandidateDto, WatermarkRegionRect,
};
use workbench_dictionary::{
    DictionaryIndex, is_nsfw_tag, normalize_space_tag, normalize_under_tag,
};

fn is_restricted_tag(dictionary: &DictionaryIndex, category: &str, tag: &str) -> bool {
    let info = dictionary.lookup_one(tag);
    if info.is_nsfw || is_nsfw_tag(tag, info.canonical.as_deref().unwrap_or("")) {
        return true;
    }
    let normalized = normalize_space_tag(tag);
    category == "rating"
        && matches!(
            normalized.as_str(),
            "explicit" | "questionable" | "nsfw" | "rating:explicit" | "rating:questionable"
        )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_effective_tags(
    sha256: &str,
    model_tags: Vec<AssetTag>,
    user_tags: Vec<(String, AssetUserTagState)>,
    nsfw: Option<AssetNsfwVerdict>,
    dictionary: &DictionaryIndex,
    is_owner: bool,
    media_policy: MediaPolicy,
) -> EffectiveAssetTags {
    let restrict_nsfw = !is_owner && media_policy != MediaPolicy::IncludeNsfw;
    let mut redacted = !is_owner && nsfw.as_ref().is_some_and(|v| v.is_nsfw) && restrict_nsfw;

    let mut removed_keys = HashSet::new();
    let mut removed_tags = Vec::new();
    let mut added_tags = Vec::new();
    for (tag, state) in user_tags {
        let key = normalize_under_tag(&tag);
        match state {
            AssetUserTagState::Removed => {
                if removed_keys.insert(key) {
                    if restrict_nsfw && is_restricted_tag(dictionary, "general", &tag) {
                        redacted = true;
                    } else {
                        removed_tags.push(tag);
                    }
                }
            }
            AssetUserTagState::Added => added_tags.push(tag),
        }
    }

    let mut merged = Vec::new();
    let mut seen_keys = HashSet::new();

    for entry in model_tags {
        let key = normalize_under_tag(&entry.tag);
        if removed_keys.contains(&key) || !seen_keys.insert(key) {
            continue;
        }
        let info = dictionary.lookup_one(&entry.tag);
        let tag_nsfw = info.is_nsfw || is_restricted_tag(dictionary, &entry.category, &entry.tag);
        if restrict_nsfw && tag_nsfw {
            redacted = true;
            continue;
        }
        merged.push(EffectiveAssetTagItem {
            tag: entry.tag,
            category: entry.category,
            score: Some(entry.score),
            source: "model".to_owned(),
            zh: info.zh,
            group: info.group,
            is_nsfw: tag_nsfw,
        });
    }

    for tag in added_tags {
        let key = normalize_under_tag(&tag);
        if removed_keys.contains(&key) || !seen_keys.insert(key) {
            continue;
        }
        let info = dictionary.lookup_one(&tag);
        let tag_nsfw = info.is_nsfw || is_restricted_tag(dictionary, "general", &tag);
        if restrict_nsfw && tag_nsfw {
            redacted = true;
            continue;
        }
        merged.push(EffectiveAssetTagItem {
            tag,
            category: "general".to_owned(),
            score: None,
            source: "user".to_owned(),
            zh: info.zh,
            group: info.group,
            is_nsfw: tag_nsfw,
        });
    }

    EffectiveAssetTags {
        sha256: sha256.to_owned(),
        tags: merged,
        removed_tags,
        nsfw,
        redacted,
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_analysis_result(
    sha256: &str,
    mut tags: Vec<AssetTag>,
    palettes: Vec<AssetPalette>,
    character_colors: Vec<CharacterColorDto>,
    watermark_candidates: Vec<WatermarkCandidateDto>,
    watermark_regions: Vec<WatermarkRegionRect>,
    nsfw: Option<AssetNsfwVerdict>,
    dictionary: &DictionaryIndex,
    is_owner: bool,
    media_policy: MediaPolicy,
    used_cloud: bool,
    compute: ComputeReceipt,
) -> VisionAnalysisResult {
    let is_nsfw = nsfw.as_ref().is_some_and(|v| v.is_nsfw);
    let restrict_nsfw = !is_owner && media_policy != MediaPolicy::IncludeNsfw;
    let can_view_media = is_owner
        || match media_policy {
            MediaPolicy::MetadataOnly => false,
            MediaPolicy::SafeImagesOnly => !is_nsfw,
            MediaPolicy::IncludeNsfw => true,
        };

    let mut redacted = !can_view_media;
    if restrict_nsfw {
        let before = tags.len();
        tags.retain(|t| !is_restricted_tag(dictionary, &t.category, &t.tag));
        if tags.len() < before {
            redacted = true;
        }
    }

    VisionAnalysisResult {
        sha256: sha256.to_owned(),
        tags,
        palettes,
        character_colors,
        watermark_candidates,
        watermark_regions,
        nsfw,
        used_cloud,
        redacted,
        compute: Some(compute),
    }
}
