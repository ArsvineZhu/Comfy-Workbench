use std::collections::{BTreeMap, BTreeSet};

use workbench_contracts::{
    StageCatalog, StageModelCategory, StageModelOption, StageModelTier, StageProfileOption,
};
use workbench_platform::config::{LocalOverrides, Manifest, ModelProfileSpec, ModelSpec};

use crate::provider::ComputeError;

const ORDERED_BUILTIN_PROFILES: &[&str] = &["wai", "noobai", "all", "none"];

pub(crate) fn merged_profiles(
    manifest: &Manifest,
    overrides: &LocalOverrides,
) -> BTreeMap<String, ModelProfileSpec> {
    let mut profiles = manifest.profiles.clone();
    for (name, spec) in &overrides.profiles {
        profiles.insert(name.clone(), spec.clone());
    }
    profiles
}

#[must_use]
pub fn classify_model_category(dest: &str) -> StageModelCategory {
    let trimmed = dest.trim().trim_matches('/');
    let sub = trimmed.strip_prefix("models/").unwrap_or(trimmed);
    if sub.eq_ignore_ascii_case("checkpoints") {
        StageModelCategory::Checkpoint
    } else if sub.eq_ignore_ascii_case("loras") {
        StageModelCategory::Lora
    } else if sub.eq_ignore_ascii_case("controlnet") {
        StageModelCategory::Controlnet
    } else {
        StageModelCategory::Utility
    }
}

#[must_use]
pub fn classify_model_tier(model: &ModelSpec) -> StageModelTier {
    match model
        .stage_tier
        .as_deref()
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("required") => StageModelTier::Required,
        Some("style_lora") => StageModelTier::StyleLora,
        Some("character_lora") => StageModelTier::CharacterLora,
        Some("optional_extra") => StageModelTier::OptionalExtra,
        _ => {
            if model.group.eq_ignore_ascii_case("core") {
                StageModelTier::Required
            } else if classify_model_category(&model.dest) == StageModelCategory::Lora {
                StageModelTier::StyleLora
            } else {
                StageModelTier::OptionalExtra
            }
        }
    }
}

pub(crate) fn resolve_profile_selection<'a>(
    manifest: &'a Manifest,
    overrides: &LocalOverrides,
    profile_name: &str,
    extra_include: &[String],
) -> Result<(Vec<&'a ModelSpec>, BTreeSet<String>), ComputeError> {
    let profiles = merged_profiles(manifest, overrides);
    let profile = profiles.get(profile_name).ok_or_else(|| {
        ComputeError::InvalidInput(format!("Unknown stage profile '{profile_name}'"))
    })?;

    let known_ids: BTreeSet<&str> = manifest.models.iter().map(|m| m.id.as_str()).collect();
    let mut extra_set = BTreeSet::new();
    for raw in extra_include {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !known_ids.contains(trimmed) {
            return Err(ComputeError::InvalidInput(format!(
                "Unknown stage model '{trimmed}'"
            )));
        }
        extra_set.insert(trimmed.to_owned());
    }

    let group_set: BTreeSet<&str> = profile.groups.iter().map(String::as_str).collect();
    let mut include_set: BTreeSet<String> = profile.include.iter().cloned().collect();
    include_set.extend(extra_set.iter().cloned());
    let exclude_set: BTreeSet<&str> = profile
        .exclude
        .iter()
        .map(String::as_str)
        .filter(|id| !extra_set.contains(*id))
        .collect();

    let selected: Vec<&'a ModelSpec> = manifest
        .models
        .iter()
        .filter(|model| {
            !exclude_set.contains(model.id.as_str())
                && (group_set.contains(model.group.as_str())
                    || include_set.contains(model.id.as_str()))
        })
        .collect();

    Ok((selected, include_set))
}

pub fn resolve_profile_model_ids(
    manifest: &Manifest,
    overrides: &LocalOverrides,
    profile_name: &str,
    extra_include: &[String],
) -> Result<Vec<String>, ComputeError> {
    let (selected, _) =
        resolve_profile_selection(manifest, overrides, profile_name, extra_include)?;
    Ok(selected.into_iter().map(|m| m.id.clone()).collect())
}

#[must_use]
pub fn build_stage_catalog(manifest: &Manifest, overrides: &LocalOverrides) -> StageCatalog {
    let profiles_map = merged_profiles(manifest, overrides);
    let mut ordered_names = Vec::new();
    for &builtin in ORDERED_BUILTIN_PROFILES {
        if profiles_map.contains_key(builtin) {
            ordered_names.push(builtin.to_owned());
        }
    }
    for name in profiles_map.keys() {
        if !ORDERED_BUILTIN_PROFILES.contains(&name.as_str()) {
            ordered_names.push(name.clone());
        }
    }

    let default_profile = overrides
        .colab
        .stage_profile
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty() && profiles_map.contains_key(*name))
        .or_else(|| {
            let base = manifest.colab_defaults.stage_profile.trim();
            profiles_map.contains_key(base).then_some(base)
        })
        .map(ToOwned::to_owned)
        .or_else(|| ordered_names.first().cloned())
        .unwrap_or_else(|| manifest.colab_defaults.stage_profile.clone());

    let mut profiles = Vec::with_capacity(ordered_names.len());
    for id in ordered_names {
        let Ok((selected, _)) = resolve_profile_selection(manifest, overrides, &id, &[]) else {
            continue;
        };
        let total_bytes: u64 = selected.iter().map(|m| m.bytes).sum();
        let model_count = u32::try_from(selected.len()).unwrap_or(u32::MAX);
        let model_ids = selected.into_iter().map(|m| m.id.clone()).collect();
        profiles.push(StageProfileOption {
            includes_all_drive_models: id == "all",
            id,
            model_ids,
            model_count,
            total_bytes,
        });
    }

    let models = manifest
        .models
        .iter()
        .map(|model| StageModelOption {
            id: model.id.clone(),
            save_as: model.save_as.clone(),
            dest: model.dest.clone(),
            group: model.group.clone(),
            category: classify_model_category(&model.dest),
            tier: classify_model_tier(model),
            bytes: model.bytes,
        })
        .collect();

    StageCatalog {
        default_profile,
        profiles,
        models,
    }
}
