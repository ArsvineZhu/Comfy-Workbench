use std::collections::BTreeSet;

use chrono::{DateTime, Utc};
use uuid::Uuid;
use workbench_contracts::{
    AccessLevel, AgentCapability, CollectionSummary, GrantRequiredDetails, Principal, ResourceKind,
};
use workbench_platform::store::{Connection, OptionalExtension, StudioStore, params};

use crate::documents::{PromptCollection, StoredCollection, validate_collection, validate_uuid};
use crate::error::WorkflowError;
use crate::prompt_compile::{
    CompiledScenePrompt, compile_collection_scene, redact_collection_for_agent,
};

#[derive(Debug, Clone)]
pub struct WorkflowDocumentStore {
    store: StudioStore,
}

pub(crate) fn check_agent_token_fresh(principal: &Principal) -> Result<(), WorkflowError> {
    if let Principal::Agent {
        expires_at: Some(exp),
        ..
    } = principal
        && *exp <= Utc::now()
    {
        return Err(WorkflowError::Forbidden(
            "agent token has expired".to_owned(),
        ));
    }
    Ok(())
}

fn access_rank(level: &str) -> u8 {
    match level {
        "read" => 1,
        "propose" => 2,
        "run" => 3,
        _ => 0,
    }
}

fn required_rank(level: AccessLevel) -> u8 {
    match level {
        AccessLevel::Read => 1,
        AccessLevel::Propose => 2,
        AccessLevel::Run => 3,
    }
}

fn verify_collection_access(
    conn: &Connection,
    principal: &Principal,
    collection_id: &str,
    required: AccessLevel,
) -> Result<(), WorkflowError> {
    check_agent_token_fresh(principal)?;
    let Principal::Agent { token_id, .. } = principal else {
        return Ok(());
    };

    let cap = match required {
        AccessLevel::Read => AgentCapability::SceneRead,
        AccessLevel::Propose | AccessLevel::Run => AgentCapability::SceneWrite,
    };
    if !principal.has_capability(cap) {
        return Err(WorkflowError::Forbidden(format!(
            "agent lacks required capability {cap:?}"
        )));
    }

    let now_iso = Utc::now().to_rfc3339();
    let mut stmt = conn
        .prepare(
            "SELECT access_level FROM agent_grants \
             WHERE token_id = ?1 AND resource_kind = 'collection' AND resource_id = ?2 \
               AND (expires_at IS NULL OR expires_at > ?3)",
        )
        .map_err(workbench_platform::store::StoreError::from)?;
    let rows = stmt
        .query_map(params![token_id, collection_id, now_iso], |row| {
            row.get::<_, String>(0)
        })
        .map_err(workbench_platform::store::StoreError::from)?;

    let mut max_rank = 0_u8;
    for row in rows {
        let level = row.map_err(workbench_platform::store::StoreError::from)?;
        max_rank = max_rank.max(access_rank(&level));
    }
    if max_rank >= required_rank(required) {
        return Ok(());
    }

    Err(WorkflowError::GrantRequired(Box::new(
        GrantRequiredDetails {
            resource_kind: ResourceKind::Collection,
            resource_id: collection_id.to_owned(),
            suggested_access: required,
        },
    )))
}

fn granted_collection_ids(
    conn: &Connection,
    token_id: &str,
) -> Result<BTreeSet<String>, WorkflowError> {
    let now_iso = Utc::now().to_rfc3339();
    let mut stmt = conn
        .prepare(
            "SELECT resource_id FROM agent_grants \
             WHERE token_id = ?1 AND resource_kind = 'collection' \
               AND (expires_at IS NULL OR expires_at > ?2)",
        )
        .map_err(workbench_platform::store::StoreError::from)?;
    let rows = stmt
        .query_map(params![token_id, now_iso], |row| row.get::<_, String>(0))
        .map_err(workbench_platform::store::StoreError::from)?;
    let mut ids = BTreeSet::new();
    for row in rows {
        ids.insert(row.map_err(workbench_platform::store::StoreError::from)?);
    }
    Ok(ids)
}

pub(crate) fn parse_utc(raw: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(raw).map_or_else(|_| Utc::now(), |dt| dt.with_timezone(&Utc))
}

impl WorkflowDocumentStore {
    #[must_use]
    pub fn new(store: StudioStore) -> Self {
        Self { store }
    }

    pub(crate) fn store(&self) -> &StudioStore {
        &self.store
    }

    pub fn list_collections(
        &self,
        principal: &Principal,
    ) -> Result<Vec<CollectionSummary>, WorkflowError> {
        check_agent_token_fresh(principal)?;
        if !principal.is_owner() && !principal.has_capability(AgentCapability::SceneRead) {
            return Err(WorkflowError::Forbidden(
                "agent lacks SceneRead capability".to_owned(),
            ));
        }

        self.store.with_read(|conn| {
            let allowed_ids = match principal {
                Principal::Owner => None,
                Principal::Agent { token_id, .. } => Some(granted_collection_ids(conn, token_id)?),
            };
            let mut stmt = conn
                .prepare(
                    "SELECT id, revision, payload_json, created_at, updated_at \
                     FROM studio_collections ORDER BY updated_at DESC, id",
                )
                .map_err(workbench_platform::store::StoreError::from)?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                    ))
                })
                .map_err(workbench_platform::store::StoreError::from)?;

            let mut summaries = Vec::new();
            for row in rows {
                let (id, revision, payload_json, created_raw, updated_raw) =
                    row.map_err(workbench_platform::store::StoreError::from)?;
                if let Some(allowed) = &allowed_ids
                    && !allowed.contains(&id)
                {
                    continue;
                }
                let parsed: PromptCollection = serde_json::from_str(&payload_json)?;
                let effective = if principal.is_owner() {
                    parsed
                } else {
                    redact_collection_for_agent(&parsed)
                };
                summaries.push(effective.to_summary(
                    revision,
                    parse_utc(&created_raw),
                    parse_utc(&updated_raw),
                ));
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
            verify_collection_access(conn, principal, &cid, AccessLevel::Read)?;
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
                .map_err(workbench_platform::store::StoreError::from)?;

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
                updated_at: parse_utc(&updated_raw),
            })
        })
    }

    pub fn put_collection(
        &self,
        principal: &Principal,
        collection: &PromptCollection,
        expected_revision: Option<&str>,
        create: bool,
    ) -> Result<StoredCollection, WorkflowError> {
        validate_collection(collection)?;
        let cid = validate_uuid(&collection.id, "collection.id")?;
        let now = Utc::now();
        let now_iso = now.to_rfc3339();
        let new_rev = Uuid::new_v4().to_string();
        let encoded = serde_json::to_string(collection)?;
        let active_scene_id = collection.active_scene_id.clone().unwrap_or_default();
        let scene_count = i64::try_from(collection.scenes.len()).unwrap_or(i64::MAX);
        let character_lora = collection.extract_character_lora();

        self.store.with_write(|tx| {
            verify_collection_access(tx, principal, &cid, AccessLevel::Propose)?;
            let existing = tx
                .query_row(
                    "SELECT revision, created_at FROM studio_collections WHERE id = ?1",
                    params![cid],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .optional()
                .map_err(workbench_platform::store::StoreError::from)?;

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
            .map_err(workbench_platform::store::StoreError::from)?;
            Ok(())
        })?;

        Ok(StoredCollection {
            collection: collection.clone(),
            revision: new_rev,
            updated_at: now,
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
                .map_err(workbench_platform::store::StoreError::from)?;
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
