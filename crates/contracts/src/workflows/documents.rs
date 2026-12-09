use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use super::{CollectionSceneSummary, CollectionSummary};

const fn default_true() -> bool {
    true
}

fn default_collisions() -> String {
    "copy".to_owned()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ItemOrigin {
    Manual,
    #[serde(rename_all = "camelCase")]
    Search {
        provider: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        query: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        external_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ModelTrigger {
        model_name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        relative_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Import {
        source: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        field: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TagToken {
    pub id: String,
    pub raw: String,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub redacted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub origin: Option<ItemOrigin>,
}

impl TagToken {
    #[must_use]
    pub fn is_redacted(&self) -> bool {
        self.redacted == Some(true)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelSlot {
    pub name: String,
    pub strength: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelBinding {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub checkpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub character_lora: Option<ModelSlot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub style_lora: Option<ModelSlot>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TagSection {
    pub id: String,
    pub title: String,
    pub enabled: bool,
    #[serde(default)]
    pub tokens: Vec<TagToken>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum WardrobeMode {
    #[default]
    Inherit,
    Patch,
    Replace,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SceneOverride {
    #[serde(default)]
    pub wardrobe_mode: WardrobeMode,
    #[serde(default)]
    pub wardrobe_tokens: Vec<TagToken>,
    #[serde(default)]
    pub suppressed_token_ids: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SceneWorkflowState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workflow_name: Option<String>,
    #[serde(default)]
    pub overrides: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub input_assets: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub random_seed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub batch_size: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PromptScene {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub folder_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub labels: Option<Vec<String>>,
    #[serde(default)]
    pub sections: Vec<TagSection>,
    #[serde(default)]
    pub r#override: SceneOverride,
    #[serde(default)]
    pub negative: Vec<TagToken>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workflow: Option<SceneWorkflowState>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SceneFolder {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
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
    #[ts(optional)]
    pub workflow_params: Option<BTreeMap<String, Value>>,
    #[serde(default)]
    pub shared: CollectionShared,
    #[serde(default)]
    pub active_scene_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub scene_folders: Option<Vec<SceneFolder>>,
    #[serde(default)]
    pub scenes: Vec<PromptScene>,
    #[serde(default = "default_true")]
    pub lint_enabled: bool,
    #[serde(default)]
    pub default_scene_sections: Vec<String>,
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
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
    #[ts(optional)]
    pub style_lora: Option<ModelSlot>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PresetSummary {
    pub id: String,
    pub title: String,
    pub description: String,
    pub revision: String,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StoredCollection {
    pub collection: PromptCollection,
    pub revision: String,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StoredPreset {
    pub preset: PromptBasePreset,
    pub revision: String,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CollectionBundle {
    pub kind: String,
    pub schema_version: u32,
    pub presets: Vec<StoredPreset>,
    pub collections: Vec<PromptCollection>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ImportedItem {
    pub kind: String,
    pub source_id: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SkippedItem {
    pub kind: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ImportBundleResult {
    pub imported: Vec<ImportedItem>,
    pub skipped: Vec<SkippedItem>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ExportCollectionsPayload {
    #[serde(default)]
    pub preset_ids: Vec<String>,
    #[serde(default)]
    pub collection_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ImportCollectionsPayload {
    pub bundle: CollectionBundle,
    #[serde(default = "default_collisions")]
    pub collisions: String,
}
