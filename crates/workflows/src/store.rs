use std::collections::{BTreeMap, HashSet};

use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde::de::IgnoredAny;
use uuid::Uuid;
use workbench_auth::AuthService;
use workbench_contracts::{
    AccessLevel, AgentCapability, CollectionSceneSummary, CollectionSummary, Principal,
    ResourceKind,
};
pub use workbench_contracts::{ImportBundleResult, ImportedItem, SkippedItem};
use workbench_platform::store::{
    OptionalExtension, StoreError, StudioStore, Transaction, params, parse_rfc3339_utc,
};

use crate::documents::{
    CollectionBundle, PresetSummary, PromptBasePreset, PromptCollection, StoredCollection,
    StoredPreset, validate_collection, validate_preset, validate_uuid,
};
use crate::error::WorkflowError;
use crate::prompt_compile::{
    CompiledScenePrompt, compile_collection_scene, redact_collection_for_agent,
    redact_preset_for_agent,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportCollisionStrategy {
    Copy,
    Skip,
}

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

    pub fn list_collections(
        &self,
        principal: &Principal,
    ) -> Result<Vec<CollectionSummary>, WorkflowError> {
        ensure_scene_read(principal, false)?;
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

        let created_at = check_revision_conflict(
            "collection",
            &cid,
            existing,
            expected_revision,
            create,
            &now_iso,
        )?;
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

    pub fn list_presets(&self, principal: &Principal) -> Result<Vec<PresetSummary>, WorkflowError> {
        self.auth.ensure_principal_active(principal)?;
        ensure_scene_read(principal, true)?;

        self.store.with_read(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, revision, payload_json, updated_at \
                     FROM studio_presets ORDER BY updated_at DESC, id",
                )
                .map_err(StoreError::from)?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                })
                .map_err(StoreError::from)?;

            let mut out = Vec::new();
            for row in rows {
                let (id, revision, payload_json, updated_raw) = row.map_err(StoreError::from)?;
                let preset: PromptBasePreset = serde_json::from_str(&payload_json)?;
                out.push(PresetSummary {
                    id,
                    title: preset.title,
                    description: preset.description,
                    revision,
                    updated_at: parse_rfc3339_utc(&updated_raw)?,
                });
            }
            Ok(out)
        })
    }

    pub fn get_preset(
        &self,
        principal: &Principal,
        preset_id: &str,
    ) -> Result<StoredPreset, WorkflowError> {
        self.auth.ensure_principal_active(principal)?;
        ensure_scene_read(principal, true)?;
        let pid = validate_uuid(preset_id, "presetId")?;

        self.store.with_read(|conn| {
            let row = conn
                .query_row(
                    "SELECT revision, payload_json, updated_at FROM studio_presets WHERE id = ?1",
                    params![pid],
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
                return Err(WorkflowError::NotFound(format!("preset '{pid}'")));
            };
            let parsed: PromptBasePreset = serde_json::from_str(&payload_json)?;
            let preset = if principal.is_owner() {
                parsed
            } else {
                redact_preset_for_agent(&parsed)
            };
            Ok(StoredPreset {
                preset,
                revision,
                updated_at: parse_rfc3339_utc(&updated_raw)?,
            })
        })
    }

    pub fn put_preset(
        &self,
        principal: &Principal,
        preset: &PromptBasePreset,
        expected_revision: Option<&str>,
        create: bool,
    ) -> Result<StoredPreset, WorkflowError> {
        AuthService::require_owner(principal)?;
        validate_preset(preset)?;
        let pid = validate_uuid(&preset.id, "preset.id")?;
        let now = Utc::now();
        let now_iso = now.to_rfc3339();
        let new_rev = Uuid::new_v4().to_string();
        let encoded = serde_json::to_string(preset)?;

        self.store.with_write(|tx| {
            let existing = tx
                .query_row(
                    "SELECT revision, created_at FROM studio_presets WHERE id = ?1",
                    params![pid],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .optional()
                .map_err(StoreError::from)?;

            let created_at = check_revision_conflict(
                "preset",
                &pid,
                existing,
                expected_revision,
                create,
                &now_iso,
            )?;
            tx.execute(
                "INSERT INTO studio_presets \
                 (id, name, kind, revision, payload_json, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
                 ON CONFLICT(id) DO UPDATE SET \
                   name = excluded.name, \
                   kind = excluded.kind, \
                   revision = excluded.revision, \
                   payload_json = excluded.payload_json, \
                   updated_at = excluded.updated_at",
                params![
                    pid,
                    preset.title,
                    preset.kind,
                    new_rev,
                    encoded,
                    created_at,
                    now_iso,
                ],
            )
            .map_err(StoreError::from)?;
            Ok::<(), WorkflowError>(())
        })?;

        Ok(StoredPreset {
            preset: preset.clone(),
            revision: new_rev,
            updated_at: now,
        })
    }

    pub fn delete_preset(
        &self,
        principal: &Principal,
        preset_id: &str,
    ) -> Result<(), WorkflowError> {
        AuthService::require_owner(principal)?;
        let pid = validate_uuid(preset_id, "presetId")?;
        self.store.with_write(|tx| {
            tx.execute("DELETE FROM studio_presets WHERE id = ?1", params![pid])
                .map_err(StoreError::from)?;
            Ok(())
        })
    }

    pub fn export_bundle(
        &self,
        principal: &Principal,
        preset_ids: &[String],
        collection_ids: &[String],
    ) -> Result<CollectionBundle, WorkflowError> {
        let mut presets = Vec::with_capacity(preset_ids.len());
        for pid in preset_ids {
            presets.push(self.get_preset(principal, pid)?);
        }
        let mut collections = Vec::with_capacity(collection_ids.len());
        for cid in collection_ids {
            collections.push(self.get_collection(principal, cid)?.collection);
        }
        Ok(CollectionBundle {
            kind: "prompt-ide.bundle".to_owned(),
            schema_version: 2,
            presets,
            collections,
        })
    }

    pub fn import_bundle(
        &self,
        principal: &Principal,
        bundle: &CollectionBundle,
        collisions: ImportCollisionStrategy,
    ) -> Result<ImportBundleResult, WorkflowError> {
        AuthService::require_owner(principal)?;
        validate_bundle_header_and_ids(bundle)?;

        let mut imported = Vec::new();
        let mut skipped = Vec::new();
        let mut preset_map: BTreeMap<String, String> = BTreeMap::new();

        for stored in &bundle.presets {
            let src_id = stored.preset.id.clone();
            if let Some(new_id) = import_with_collision(
                "preset",
                &src_id,
                collisions,
                &mut imported,
                &mut skipped,
                |id_override| {
                    let mut copy = stored.preset.clone();
                    if let Some(next) = id_override {
                        copy.id = next;
                    }
                    self.put_preset(principal, &copy, None, true)
                        .map(|s| s.preset.id)
                },
            )? {
                preset_map.insert(src_id, new_id);
            }
        }

        for col in &bundle.collections {
            let src_id = col.id.clone();
            let mut base = col.clone();
            if let Some(base_id) = &base.base_preset_id
                && let Some(mapped) = preset_map.get(base_id)
            {
                base.base_preset_id = Some(mapped.clone());
            }
            let _ = import_with_collision(
                "collection",
                &src_id,
                collisions,
                &mut imported,
                &mut skipped,
                |id_override| {
                    let mut copy = base.clone();
                    if let Some(next) = id_override {
                        copy.id = next;
                    }
                    self.put_collection(principal, &copy, None, true)
                        .map(|s| s.collection.id)
                },
            )?;
        }

        Ok(ImportBundleResult { imported, skipped })
    }
}

fn ensure_scene_read(principal: &Principal, allow_meta_read: bool) -> Result<(), WorkflowError> {
    if principal.is_owner()
        || (allow_meta_read && principal.has_capability(AgentCapability::MetaRead))
        || principal.has_capability(AgentCapability::SceneRead)
        || principal.has_capability(AgentCapability::ScenePropose)
        || principal.has_capability(AgentCapability::SceneWrite)
    {
        return Ok(());
    }
    Err(WorkflowError::Forbidden(if allow_meta_read {
        "agent lacks MetaRead or SceneRead capability".to_owned()
    } else {
        "agent lacks SceneRead capability".to_owned()
    }))
}

fn check_revision_conflict(
    kind: &str,
    id: &str,
    existing: Option<(String, String)>,
    expected_revision: Option<&str>,
    create: bool,
    now_iso: &str,
) -> Result<String, WorkflowError> {
    if create && existing.is_some() {
        return Err(WorkflowError::Conflict(format!(
            "{kind} '{id}' already exists"
        )));
    }
    if !create
        && let Some(expected) = expected_revision
        && existing
            .as_ref()
            .is_none_or(|(rev, _)| rev.as_str() != expected)
    {
        return Err(WorkflowError::Conflict(format!(
            "revision mismatch for {kind} '{id}'"
        )));
    }
    Ok(existing.map_or_else(|| now_iso.to_owned(), |(_, c)| c))
}

fn import_with_collision(
    kind: &str,
    src_id: &str,
    collisions: ImportCollisionStrategy,
    imported: &mut Vec<ImportedItem>,
    skipped: &mut Vec<SkippedItem>,
    mut put_fn: impl FnMut(Option<String>) -> Result<String, WorkflowError>,
) -> Result<Option<String>, WorkflowError> {
    match put_fn(None) {
        Ok(id) => {
            imported.push(ImportedItem {
                kind: kind.to_owned(),
                source_id: src_id.to_owned(),
                id: id.clone(),
            });
            Ok(Some(id))
        }
        Err(WorkflowError::Conflict(_)) => match collisions {
            ImportCollisionStrategy::Skip => {
                skipped.push(SkippedItem {
                    kind: kind.to_owned(),
                    id: src_id.to_owned(),
                });
                Ok(None)
            }
            ImportCollisionStrategy::Copy => {
                let next_id = Uuid::new_v4().to_string();
                let id = put_fn(Some(next_id))?;
                imported.push(ImportedItem {
                    kind: kind.to_owned(),
                    source_id: src_id.to_owned(),
                    id: id.clone(),
                });
                Ok(Some(id))
            }
        },
        Err(err) => Err(err),
    }
}

fn validate_bundle_header_and_ids(bundle: &CollectionBundle) -> Result<(), WorkflowError> {
    if bundle.kind != "prompt-ide.bundle" || bundle.schema_version != 2 {
        return Err(WorkflowError::Validation(
            "bundle must have kind='prompt-ide.bundle' and schemaVersion=2".to_owned(),
        ));
    }
    let mut seen_presets = HashSet::new();
    for stored in &bundle.presets {
        let pid = validate_uuid(&stored.preset.id, "preset.id")?;
        if !seen_presets.insert(pid) {
            return Err(WorkflowError::Validation(
                "duplicate preset id in bundle".to_owned(),
            ));
        }
    }
    let mut seen_cols = HashSet::new();
    for col in &bundle.collections {
        let cid = validate_uuid(&col.id, "collection.id")?;
        if !seen_cols.insert(cid) {
            return Err(WorkflowError::Validation(
                "duplicate collection id in bundle".to_owned(),
            ));
        }
    }
    Ok(())
}
