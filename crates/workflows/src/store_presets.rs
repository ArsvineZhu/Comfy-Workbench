use chrono::Utc;
use uuid::Uuid;
use workbench_contracts::{AgentCapability, Principal};
use workbench_platform::store::{OptionalExtension, params, parse_rfc3339_utc};

use crate::documents::{
    PresetSummary, PromptBasePreset, StoredPreset, validate_preset, validate_uuid,
};
use crate::error::WorkflowError;
use crate::prompt_compile::redact_preset_for_agent;
use crate::store::WorkflowDocumentStore;

impl WorkflowDocumentStore {
    pub fn list_presets(&self, principal: &Principal) -> Result<Vec<PresetSummary>, WorkflowError> {
        self.auth().ensure_principal_active(principal)?;
        if !principal.is_owner()
            && !principal.has_capability(AgentCapability::MetaRead)
            && !principal.has_capability(AgentCapability::SceneRead)
            && !principal.has_capability(AgentCapability::ScenePropose)
            && !principal.has_capability(AgentCapability::SceneWrite)
        {
            return Err(WorkflowError::Forbidden(
                "agent lacks MetaRead or SceneRead capability".to_owned(),
            ));
        }

        self.store().with_read(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, revision, payload_json, updated_at \
                     FROM studio_presets ORDER BY updated_at DESC, id",
                )
                .map_err(workbench_platform::store::StoreError::from)?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                })
                .map_err(workbench_platform::store::StoreError::from)?;

            let mut out = Vec::new();
            for row in rows {
                let (id, revision, payload_json, updated_raw) =
                    row.map_err(workbench_platform::store::StoreError::from)?;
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
        self.auth().ensure_principal_active(principal)?;
        if !principal.is_owner()
            && !principal.has_capability(AgentCapability::MetaRead)
            && !principal.has_capability(AgentCapability::SceneRead)
            && !principal.has_capability(AgentCapability::ScenePropose)
            && !principal.has_capability(AgentCapability::SceneWrite)
        {
            return Err(WorkflowError::Forbidden(
                "agent lacks MetaRead or SceneRead capability".to_owned(),
            ));
        }
        let pid = validate_uuid(preset_id, "presetId")?;

        self.store().with_read(|conn| {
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
                .map_err(workbench_platform::store::StoreError::from)?;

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
        if !principal.is_owner() {
            return Err(WorkflowError::Forbidden(
                "only Owner may create or modify base presets".to_owned(),
            ));
        }
        validate_preset(preset)?;
        let pid = validate_uuid(&preset.id, "preset.id")?;
        let now = Utc::now();
        let now_iso = now.to_rfc3339();
        let new_rev = Uuid::new_v4().to_string();
        let encoded = serde_json::to_string(preset)?;

        self.store().with_write(|tx| {
            let existing = tx
                .query_row(
                    "SELECT revision, created_at FROM studio_presets WHERE id = ?1",
                    params![pid],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .optional()
                .map_err(workbench_platform::store::StoreError::from)?;

            if create && existing.is_some() {
                return Err(WorkflowError::Conflict(format!(
                    "preset '{pid}' already exists"
                )));
            }
            if !create
                && let Some(expected) = expected_revision
                && existing
                    .as_ref()
                    .is_none_or(|(rev, _)| rev.as_str() != expected)
            {
                return Err(WorkflowError::Conflict(format!(
                    "revision mismatch for preset '{pid}'"
                )));
            }

            let created_at = existing.map_or_else(|| now_iso.clone(), |(_, c)| c);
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
            .map_err(workbench_platform::store::StoreError::from)?;
            Ok(())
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
        if !principal.is_owner() {
            return Err(WorkflowError::Forbidden(
                "only Owner may delete base presets".to_owned(),
            ));
        }
        let pid = validate_uuid(preset_id, "presetId")?;
        self.store().with_write(|tx| {
            tx.execute("DELETE FROM studio_presets WHERE id = ?1", params![pid])
                .map_err(workbench_platform::store::StoreError::from)?;
            Ok(())
        })
    }
}
