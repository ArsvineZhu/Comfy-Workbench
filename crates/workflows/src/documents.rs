use std::collections::BTreeSet;

use uuid::Uuid;
pub use workbench_contracts::{
    CollectionBundle, CollectionSceneSummary, CollectionShared, CollectionSummary, ItemOrigin,
    ModelBinding, ModelSlot, PresetSummary, PromptBasePreset, PromptCollection, PromptScene,
    SceneFolder, SceneOverride, SceneWorkflowState, StoredCollection, StoredPreset, TagSection,
    TagToken, WardrobeMode,
};

use crate::error::WorkflowError;

pub fn validate_uuid(raw: &str, field: &str) -> Result<String, WorkflowError> {
    Uuid::parse_str(raw.trim())
        .map(|u| u.to_string())
        .map_err(|_| WorkflowError::Validation(format!("{field} must be a valid UUID")))
}

fn validate_tokens(tokens: &[TagToken], field: &str) -> Result<(), WorkflowError> {
    for (idx, tok) in tokens.iter().enumerate() {
        if tok.id.trim().is_empty() {
            return Err(WorkflowError::Validation(format!(
                "{field}[{idx}].id must be non-empty"
            )));
        }
    }
    Ok(())
}

fn validate_model_slot(slot: Option<&ModelSlot>, field: &str) -> Result<(), WorkflowError> {
    if let Some(s) = slot
        && !s.strength.is_finite()
    {
        return Err(WorkflowError::Validation(format!(
            "{field}.strength must be finite"
        )));
    }
    Ok(())
}

pub fn validate_collection(collection: &PromptCollection) -> Result<(), WorkflowError> {
    if collection.kind != "prompt-ide.collection" {
        return Err(WorkflowError::Validation(
            "collection.kind must be 'prompt-ide.collection'".to_owned(),
        ));
    }
    if collection.schema_version != 2 {
        return Err(WorkflowError::Validation(
            "collection.schemaVersion must be 2".to_owned(),
        ));
    }
    let _ = validate_uuid(&collection.id, "collection.id")?;
    if collection.title.trim().is_empty() {
        return Err(WorkflowError::Validation(
            "collection.title must be non-empty".to_owned(),
        ));
    }
    if let Some(preset_id) = &collection.base_preset_id {
        let _ = validate_uuid(preset_id, "collection.basePresetId")?;
    }
    validate_model_slot(
        collection.model_binding.character_lora.as_ref(),
        "collection.modelBinding.characterLora",
    )?;
    validate_model_slot(
        collection.model_binding.style_lora.as_ref(),
        "collection.modelBinding.styleLora",
    )?;
    validate_tokens(&collection.shared.triggers, "shared.triggers")?;
    validate_tokens(&collection.shared.style, "shared.style")?;
    validate_tokens(&collection.shared.character, "shared.character")?;
    validate_tokens(&collection.shared.wardrobe, "shared.wardrobe")?;
    validate_tokens(&collection.shared.negative, "shared.negative")?;

    let mut folder_ids = BTreeSet::new();
    if let Some(folders) = &collection.scene_folders {
        for (idx, folder) in folders.iter().enumerate() {
            let fid = validate_uuid(&folder.id, &format!("sceneFolders[{idx}].id"))?;
            if folder.title.trim().is_empty() {
                return Err(WorkflowError::Validation(format!(
                    "sceneFolders[{idx}].title must be non-empty"
                )));
            }
            if !folder_ids.insert(fid) {
                return Err(WorkflowError::Validation(format!(
                    "duplicate sceneFolder id: {}",
                    folder.id
                )));
            }
        }
    }

    let mut scene_ids = BTreeSet::new();
    for (idx, scene) in collection.scenes.iter().enumerate() {
        let sid = validate_uuid(&scene.id, &format!("scenes[{idx}].id"))?;
        if !scene_ids.insert(sid) {
            return Err(WorkflowError::Validation(format!(
                "duplicate scene id: {}",
                scene.id
            )));
        }
        if scene.title.trim().is_empty() {
            return Err(WorkflowError::Validation(format!(
                "scenes[{idx}].title must be non-empty"
            )));
        }
        if let Some(fid) = &scene.folder_id {
            let norm_fid = validate_uuid(fid, &format!("scenes[{idx}].folderId"))?;
            if !folder_ids.contains(&norm_fid) {
                return Err(WorkflowError::Validation(format!(
                    "scenes[{idx}].folderId references unknown folder '{fid}'"
                )));
            }
        }
        for (s_idx, sec) in scene.sections.iter().enumerate() {
            if sec.id.trim().is_empty() {
                return Err(WorkflowError::Validation(format!(
                    "scenes[{idx}].sections[{s_idx}].id must be non-empty"
                )));
            }
            validate_tokens(
                &sec.tokens,
                &format!("scenes[{idx}].sections[{s_idx}].tokens"),
            )?;
        }
        validate_tokens(
            &scene.r#override.wardrobe_tokens,
            &format!("scenes[{idx}].override.wardrobeTokens"),
        )?;
        validate_tokens(&scene.negative, &format!("scenes[{idx}].negative"))?;
    }

    if let Some(active) = &collection.active_scene_id {
        let norm = validate_uuid(active, "collection.activeSceneId")?;
        if !scene_ids.contains(&norm) {
            return Err(WorkflowError::Validation(format!(
                "activeSceneId '{active}' does not match any scene in collection"
            )));
        }
    }
    Ok(())
}

pub fn validate_preset(preset: &PromptBasePreset) -> Result<(), WorkflowError> {
    if preset.kind != "prompt-ide.preset" {
        return Err(WorkflowError::Validation(
            "preset.kind must be 'prompt-ide.preset'".to_owned(),
        ));
    }
    if preset.schema_version != 2 {
        return Err(WorkflowError::Validation(
            "preset.schemaVersion must be 2".to_owned(),
        ));
    }
    let _ = validate_uuid(&preset.id, "preset.id")?;
    if preset.title.trim().is_empty() {
        return Err(WorkflowError::Validation(
            "preset.title must be non-empty".to_owned(),
        ));
    }
    validate_tokens(&preset.style_tokens, "preset.styleTokens")?;
    validate_tokens(&preset.negative_tokens, "preset.negativeTokens")?;
    validate_model_slot(preset.style_lora.as_ref(), "preset.styleLora")?;
    Ok(())
}
