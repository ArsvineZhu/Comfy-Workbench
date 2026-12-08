use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;
use workbench_contracts::{CollectionSceneSummary, CollectionSummary};

use crate::error::WorkflowError;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ItemOrigin {
    Manual,
    #[serde(rename_all = "camelCase")]
    Search {
        provider: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        query: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        external_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ModelTrigger {
        model_name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        relative_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Import {
        source: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        field: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagToken {
    pub id: String,
    pub raw: String,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redacted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<ItemOrigin>,
}

impl TagToken {
    #[must_use]
    pub fn is_redacted(&self) -> bool {
        self.redacted == Some(true)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelSlot {
    pub name: String,
    pub strength: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelBinding {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub character_lora: Option<ModelSlot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style_lora: Option<ModelSlot>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionShared {
    #[serde(default)]
    pub triggers: Vec<TagToken>,
    #[serde(default)]
    pub style: Vec<TagToken>,
    #[serde(default)]
    pub character: Vec<TagToken>,
    #[serde(default)]
    pub wardrobe: Vec<TagToken>,
    #[serde(default)]
    pub negative: Vec<TagToken>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagSection {
    pub id: String,
    pub title: String,
    pub enabled: bool,
    #[serde(default)]
    pub tokens: Vec<TagToken>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WardrobeMode {
    #[default]
    Inherit,
    Patch,
    Replace,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneOverride {
    #[serde(default)]
    pub wardrobe_mode: WardrobeMode,
    #[serde(default)]
    pub wardrobe_tokens: Vec<TagToken>,
    #[serde(default)]
    pub suppressed_token_ids: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneWorkflowState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_name: Option<String>,
    #[serde(default)]
    pub overrides: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_assets: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub random_seed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_size: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptScene {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<String>>,
    #[serde(default)]
    pub sections: Vec<TagSection>,
    #[serde(default)]
    pub r#override: SceneOverride,
    #[serde(default)]
    pub negative: Vec<TagToken>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow: Option<SceneWorkflowState>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneFolder {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptCollection {
    pub kind: String,
    pub schema_version: u32,
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub base_preset_id: Option<String>,
    #[serde(default)]
    pub workflow_name: Option<String>,
    #[serde(default)]
    pub model_binding: ModelBinding,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_params: Option<BTreeMap<String, Value>>,
    #[serde(default)]
    pub shared: CollectionShared,
    #[serde(default)]
    pub active_scene_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scene_folders: Option<Vec<SceneFolder>>,
    #[serde(default)]
    pub scenes: Vec<PromptScene>,
    #[serde(default = "default_true")]
    pub lint_enabled: bool,
    #[serde(default)]
    pub default_scene_sections: Vec<String>,
}

const fn default_true() -> bool {
    true
}

impl PromptCollection {
    #[must_use]
    pub fn extract_character_lora(&self) -> Option<String> {
        if let Some(slot) = &self.model_binding.character_lora {
            let trimmed = slot.name.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
        if let Some(params) = &self.workflow_params
            && let Some(raw) = params.get("characterLora").and_then(Value::as_str)
        {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
        None
    }

    #[must_use]
    pub fn active_scene(&self) -> Option<&PromptScene> {
        if let Some(active_id) = &self.active_scene_id
            && let Some(found) = self.scenes.iter().find(|s| &s.id == active_id)
        {
            return Some(found);
        }
        self.scenes.first()
    }

    #[must_use]
    pub fn to_summary(
        &self,
        revision: String,
        created_at: DateTime<Utc>,
        updated_at: DateTime<Utc>,
    ) -> CollectionSummary {
        let scenes = self
            .scenes
            .iter()
            .map(|scene| {
                let tag_count = scene
                    .sections
                    .iter()
                    .map(|sec| sec.tokens.len())
                    .sum::<usize>()
                    + scene.r#override.wardrobe_tokens.len()
                    + scene.negative.len();
                CollectionSceneSummary {
                    id: scene.id.clone(),
                    title: scene.title.clone(),
                    folder_id: scene.folder_id.clone(),
                    workflow_name: scene
                        .workflow
                        .as_ref()
                        .and_then(|wf| wf.workflow_name.clone()),
                    tag_count: u32::try_from(tag_count).unwrap_or(u32::MAX),
                    updated_at: DateTime::parse_from_rfc3339(&scene.updated_at)
                        .ok()
                        .map(|dt| dt.with_timezone(&Utc)),
                }
            })
            .collect();

        CollectionSummary {
            id: self.id.clone(),
            title: self.title.clone(),
            active_scene_id: self.active_scene_id.clone().unwrap_or_default(),
            workflow_name: self.workflow_name.clone(),
            scene_count: u32::try_from(self.scenes.len()).unwrap_or(u32::MAX),
            character_lora: self.extract_character_lora(),
            revision,
            created_at,
            updated_at,
            scenes,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptBasePreset {
    pub kind: String,
    pub schema_version: u32,
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub style_tokens: Vec<TagToken>,
    #[serde(default)]
    pub negative_tokens: Vec<TagToken>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style_lora: Option<ModelSlot>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetSummary {
    pub id: String,
    pub title: String,
    pub description: String,
    pub revision: String,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredCollection {
    pub collection: PromptCollection,
    pub revision: String,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredPreset {
    pub preset: PromptBasePreset,
    pub revision: String,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionBundle {
    pub kind: String,
    pub schema_version: u32,
    pub presets: Vec<StoredPreset>,
    pub collections: Vec<PromptCollection>,
}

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
