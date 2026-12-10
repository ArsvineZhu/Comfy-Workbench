use std::collections::HashSet;

use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde::de::IgnoredAny;
use uuid::Uuid;
use workbench_auth::AuthService;
use workbench_contracts::{
    AccessLevel, AgentCapability, CollectionSceneSummary, CollectionSummary, Principal,
    ResourceKind,
};
use workbench_platform::store::{
    OptionalExtension, StoreError, StudioStore, Transaction, params, parse_rfc3339_utc,
};

use crate::documents::{PromptCollection, StoredCollection, validate_collection, validate_uuid};
use crate::error::WorkflowError;
use crate::prompt_compile::{
    CompiledScenePrompt, compile_collection_scene, redact_collection_for_agent,
};

#[derive(Clone)]
pub struct WorkflowDocumentStore {
    store: StudioStore,
    auth: AuthService,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCollectionScenesProjection {
    #[serde(default)]
    scenes: Vec<RawSceneSummary>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSceneSummary {
    id: String,
    title: String,
    #[serde(default)]
    folder_id: Option<String>,
    #[serde(default)]
    workflow: Option<RawSceneWorkflow>,
    #[serde(default)]
    sections: Vec<RawSceneSection>,
    #[serde(default)]
    r#override: RawSceneOverride,
    #[serde(default)]
    negative: Vec<IgnoredAny>,
    #[serde(default)]
    updated_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSceneWorkflow {
    #[serde(default)]
    workflow_name: Option<String>,
}

#[derive(Deserialize)]
struct RawSceneSection {
    #[serde(default)]
    tokens: Vec<IgnoredAny>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSceneOverride {
    #[serde(default)]
    wardrobe_tokens: Vec<IgnoredAny>,
}

fn project_scenes(payload_json: &str) -> Result<Vec<CollectionSceneSummary>, WorkflowError> {
    let proj: RawCollectionScenesProjection = serde_json::from_str(payload_json)?;
    Ok(proj
        .scenes
        .into_iter()
        .map(|scene| {
            let tag_count = scene
                .sections
                .iter()
                .map(|sec| sec.tokens.len())
                .sum::<usize>()
                + scene.r#override.wardrobe_tokens.len()
                + scene.negative.len();
            CollectionSceneSummary {
                id: scene.id,
                title: scene.title,
                folder_id: scene.folder_id,
                workflow_name: scene.workflow.and_then(|wf| wf.workflow_name),
                tag_count: u32::try_from(tag_count).unwrap_or(u32::MAX),
                updated_at: DateTime::parse_from_rfc3339(&scene.updated_at)
                    .ok()
                    .map(|dt| dt.with_timezone(&Utc)),
            }
        })
        .collect())
}

impl WorkflowDocumentStore {
    #[must_use]
    pub fn new(store: StudioStore, auth: AuthService) -> Self {
        Self { store, auth }
    }

    pub(crate) fn store(&self) -> &StudioStore {
        &self.store
    }

    pub(crate) fn auth(&self) -> &AuthService {
        &self.auth
    }

    pub fn list_collections(
        &self,
        principal: &Principal,
    ) -> Result<Vec<CollectionSummary>, WorkflowError> {
        if !principal.is_owner()
            && !principal.has_capability(AgentCapability::SceneRead)
            && !principal.has_capability(AgentCapability::ScenePropose)
            && !principal.has_capability(AgentCapability::SceneWrite)
        {
            return Err(WorkflowError::Forbidden(
                "agent lacks SceneRead capability".to_owned(),
            ));
        }
        let allowed_ids: Option<HashSet<String>> = self
            .auth
            .granted_resource_ids(principal, ResourceKind::Collection)?
            .map(|ids| ids.into_iter().collect());

        self.store.with_read(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, title, active_scene_id, workflow_name, scene_count, character_lora, \
                     revision, payload_json, created_at, updated_at \
                     FROM studio_collections ORDER BY updated_at DESC, id",
                )
                .map_err(StoreError::from)?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, Option<String>>(5)?,
                        row.get::<_, String>(6)?,
                        row.get::<_, String>(7)?,
                        row.get::<_, String>(8)?,
                        row.get::<_, String>(9)?,
                    ))
                })
                .map_err(StoreError::from)?;

            let mut summaries = Vec::new();
            for row in rows {
                let (
                    id,
                    title,
                    active_scene_id,
                    workflow_name,
                    scene_count,
                    character_lora,
                    revision,
                    payload_json,
                    created_raw,
                    updated_raw,
                ) = row.map_err(StoreError::from)?;
                if let Some(allowed) = &allowed_ids
                    && !allowed.contains(&id)
                {
                    continue;
                }
                let created_at = parse_rfc3339_utc(&created_raw)?;
                let updated_at = parse_rfc3339_utc(&updated_raw)?;
                if principal.is_owner() {
                    let scenes = project_scenes(&payload_json)?;
                    summaries.push(CollectionSummary {
                        id,
                        title,
                        active_scene_id,
                        workflow_name,
                        scene_count: u32::try_from(scene_count.max(0)).unwrap_or(u32::MAX),
                        character_lora,
                        revision,
                        created_at,
                        updated_at,
                        scenes,
                    });
                } else {
                    let parsed: PromptCollection = serde_json::from_str(&payload_json)?;
                    let effective = redact_collection_for_agent(&parsed);
                    summaries.push(effective.to_summary(revision, created_at, updated_at));
                }
            }
            Ok(summaries)
        })
    }

    pub fn get_collection(
        &self,
        principal: &Principal,
        collection_id: &str,
    ) -> Result<StoredCollection, WorkflowError> {
        let cid = validate_uuid(collection_id, "collectionId")?;
        self.store.with_read(|conn| {
            AuthService::check_access_in(
                conn,
                principal,
                ResourceKind::Collection,
                &cid,
                AccessLevel::Read,
            )?;
            let row = conn
                .query_row(
                    "SELECT revision, payload_json, updated_at FROM studio_collections WHERE id = ?1",
                    params![cid],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                        ))
                    },
                )
                .optional()
                .map_err(StoreError::from)?;

            let Some((revision, payload_json, updated_raw)) = row else {
                return Err(WorkflowError::NotFound(format!("collection '{cid}'")));
            };
            let parsed: PromptCollection = serde_json::from_str(&payload_json)?;
            let collection = if principal.is_owner() {
                parsed
            } else {
                redact_collection_for_agent(&parsed)
            };
            Ok(StoredCollection {
                collection,
                revision,
                updated_at: parse_rfc3339_utc(&updated_raw)?,
            })
        })
    }

    pub(crate) fn put_collection_tx(
        tx: &Transaction<'_>,
        principal: &Principal,
        collection: &PromptCollection,
        expected_revision: Option<&str>,
        create: bool,
    ) -> Result<StoredCollection, WorkflowError> {
        validate_collection(collection)?;
        let cid = validate_uuid(&collection.id, "collection.id")?;
        AuthService::check_access_in(
            tx,
            principal,
            ResourceKind::Collection,
            &cid,
            AccessLevel::Propose,
        )?;
        let now = Utc::now();
        let now_iso = now.to_rfc3339();
        let new_rev = Uuid::new_v4().to_string();
        let encoded = serde_json::to_string(collection)?;
        let active_scene_id = collection.active_scene_id.clone().unwrap_or_default();
        let scene_count = i64::try_from(collection.scenes.len()).unwrap_or(i64::MAX);
        let character_lora = collection.extract_character_lora();

        let existing = tx
            .query_row(
                "SELECT revision, created_at FROM studio_collections WHERE id = ?1",
                params![cid],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(StoreError::from)?;

        if create && existing.is_some() {
            return Err(WorkflowError::Conflict(format!(
                "collection '{cid}' already exists"
            )));
        }
        if !create
            && let Some(expected) = expected_revision
            && existing
                .as_ref()
                .is_none_or(|(rev, _)| rev.as_str() != expected)
        {
            return Err(WorkflowError::Conflict(format!(
                "revision mismatch for collection '{cid}'"
            )));
        }

        let created_at = existing.map_or_else(|| now_iso.clone(), |(_, c)| c);
        tx.execute(
            "INSERT INTO studio_collections \
             (id, title, active_scene_id, workflow_name, scene_count, character_lora, \
              schema_version, revision, payload_json, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11) \
             ON CONFLICT(id) DO UPDATE SET \
               title = excluded.title, \
               active_scene_id = excluded.active_scene_id, \
               workflow_name = excluded.workflow_name, \
               scene_count = excluded.scene_count, \
               character_lora = excluded.character_lora, \
               schema_version = excluded.schema_version, \
               revision = excluded.revision, \
               payload_json = excluded.payload_json, \
               updated_at = excluded.updated_at",
            params![
                cid,
                collection.title,
                active_scene_id,
                collection.workflow_name,
                scene_count,
                character_lora,
                i64::from(collection.schema_version),
                new_rev,
                encoded,
                created_at,
                now_iso,
            ],
        )
        .map_err(StoreError::from)?;

        Ok(StoredCollection {
            collection: collection.clone(),
            revision: new_rev,
            updated_at: now,
        })
    }

    pub fn put_collection(
        &self,
        principal: &Principal,
        collection: &PromptCollection,
        expected_revision: Option<&str>,
        create: bool,
    ) -> Result<StoredCollection, WorkflowError> {
        self.store.with_write(|tx| {
            Self::put_collection_tx(tx, principal, collection, expected_revision, create)
        })
    }

    pub fn delete_collection(
        &self,
        principal: &Principal,
        collection_id: &str,
    ) -> Result<(), WorkflowError> {
        let cid = validate_uuid(collection_id, "collectionId")?;
        self.store.with_write(|tx| {
            if !principal.is_owner() {
                return Err(WorkflowError::Forbidden(
                    "only Owner may delete collections".to_owned(),
                ));
            }
            tx.execute("DELETE FROM studio_collections WHERE id = ?1", params![cid])
                .map_err(StoreError::from)?;
            Ok(())
        })
    }

    pub fn compile_scene_prompt(
        &self,
        principal: &Principal,
        collection_id: &str,
        scene_id: Option<&str>,
    ) -> Result<CompiledScenePrompt, WorkflowError> {
        let stored = self.get_collection(principal, collection_id)?;
        let preset = match &stored.collection.base_preset_id {
            Some(pid) => self.get_preset(principal, pid).ok().map(|sp| sp.preset),
            None => None,
        };
        Ok(compile_collection_scene(
            &stored.collection,
            preset.as_ref(),
            scene_id,
            principal,
        ))
    }
}
