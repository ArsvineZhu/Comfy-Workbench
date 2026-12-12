use chrono::{DateTime, Utc};
use uuid::Uuid;
use workbench_contracts::{
    AccessLevel, AgentCapability, AgentGrant, DomainEvent, GrantRequiredDetails, MediaPolicy,
    Principal, ResourceKind, ResourceRef, Sensitivity,
};
use workbench_platform::store::{
    Connection, OptionalExtension, StoreError, params, parse_rfc3339_utc,
};

use crate::codec::{
    RawGrantRow, access_level_rank, access_level_to_str, decode_grant, media_policy_rank,
    media_policy_to_str, parse_access_level, parse_media_policy, parse_resource_kind,
    resource_kind_to_str,
};
use crate::error::AuthError;
use crate::service::{AuthService, ensure_token_active_in};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectiveScope {
    pub principal_id: String,
    pub is_owner: bool,
    pub access_level: AccessLevel,
    pub media_policy: MediaPolicy,
}

impl EffectiveScope {
    pub fn owner() -> Self {
        Self {
            principal_id: "owner".to_owned(),
            is_owner: true,
            access_level: AccessLevel::Run,
            media_policy: MediaPolicy::IncludeNsfw,
        }
    }

    pub fn can_read_image_bytes(&self, is_nsfw: bool) -> bool {
        if self.is_owner {
            return true;
        }
        match self.media_policy {
            MediaPolicy::MetadataOnly => false,
            MediaPolicy::SafeImagesOnly => !is_nsfw,
            MediaPolicy::IncludeNsfw => true,
        }
    }

    pub fn allows_nsfw(&self) -> bool {
        self.is_owner || self.media_policy == MediaPolicy::IncludeNsfw
    }
}

#[derive(Debug, Clone)]
pub struct CreateGrantRequest {
    pub token_id: String,
    pub resource_kind: ResourceKind,
    pub resource_id: String,
    pub access_level: AccessLevel,
    pub media_policy: MediaPolicy,
    pub expires_at: Option<DateTime<Utc>>,
}

impl AuthService {
    pub fn grant_resource(&self, req: CreateGrantRequest) -> Result<AgentGrant, AuthError> {
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let exp_str = req.expires_at.map(|dt| dt.to_rfc3339());
        let kind_str = resource_kind_to_str(req.resource_kind);
        let access_str = access_level_to_str(req.access_level);
        let media_str = media_policy_to_str(req.media_policy);

        let (grant_id, action) = self.store().with_write(|tx| {
            let token_exists: Option<String> = tx
                .query_row(
                    "SELECT id FROM agent_tokens WHERE id = ?1",
                    params![&req.token_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(StoreError::from)?;
            if token_exists.is_none() {
                return Err(AuthError::NotFound(format!(
                    "agent token '{}'",
                    req.token_id
                )));
            }

            let mut stmt = tx
                .prepare(
                    "SELECT id FROM agent_grants \
                     WHERE token_id = ?1 AND resource_kind = ?2 AND resource_id = ?3 \
                     ORDER BY created_at DESC, id DESC",
                )
                .map_err(StoreError::from)?;
            let existing_ids: Vec<String> = stmt
                .query_map(params![&req.token_id, kind_str, &req.resource_id], |row| {
                    row.get(0)
                })
                .map_err(StoreError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StoreError::from)?;
            drop(stmt);

            if let Some(keep_id) = existing_ids.into_iter().next() {
                tx.execute(
                    "UPDATE agent_grants \
                     SET access_level = ?1, media_policy = ?2, created_at = ?3, expires_at = ?4 \
                     WHERE id = ?5",
                    params![access_str, media_str, &now_str, exp_str, &keep_id],
                )
                .map_err(StoreError::from)?;
                tx.execute(
                    "DELETE FROM agent_grants \
                     WHERE token_id = ?1 AND resource_kind = ?2 AND resource_id = ?3 AND id != ?4",
                    params![&req.token_id, kind_str, &req.resource_id, &keep_id],
                )
                .map_err(StoreError::from)?;
                Ok::<_, AuthError>((keep_id, "updated".to_owned()))
            } else {
                let id = Uuid::new_v4().simple().to_string();
                tx.execute(
                    "INSERT INTO agent_grants (id, token_id, resource_kind, resource_id, access_level, media_policy, created_at, expires_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        &id,
                        &req.token_id,
                        kind_str,
                        &req.resource_id,
                        access_str,
                        media_str,
                        &now_str,
                        exp_str
                    ],
                )
                .map_err(StoreError::from)?;
                Ok((id, "granted".to_owned()))
            }
        })?;

        self.events().publish(
            Some(ResourceRef {
                kind: req.resource_kind,
                id: req.resource_id.clone(),
            }),
            Sensitivity::Public,
            DomainEvent::AgentGrantChanged {
                token_id: req.token_id.clone(),
                grant_id: Some(grant_id.clone()),
                action,
            },
        );

        Ok(AgentGrant {
            id: grant_id,
            token_id: req.token_id,
            resource_kind: req.resource_kind,
            resource_id: req.resource_id,
            access_level: req.access_level,
            media_policy: req.media_policy,
            created_at: now,
            expires_at: req.expires_at,
        })
    }

    pub fn revoke_grant(&self, grant_id: &str) -> Result<bool, AuthError> {
        let deleted: Option<(String, ResourceKind, String)> = self.store().with_write(|tx| {
            let existing: Option<(String, String, String)> = tx
                .query_row(
                    "SELECT token_id, resource_kind, resource_id FROM agent_grants WHERE id = ?1",
                    params![grant_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .map_err(StoreError::from)?;
            let Some((token_id, kind_raw, resource_id)) = existing else {
                return Ok::<_, AuthError>(None);
            };
            let kind = parse_resource_kind(&kind_raw)?;
            tx.execute("DELETE FROM agent_grants WHERE id = ?1", params![grant_id])
                .map_err(StoreError::from)?;
            Ok(Some((token_id, kind, resource_id)))
        })?;

        if let Some((token_id, kind, resource_id)) = deleted {
            self.events().publish(
                Some(ResourceRef {
                    kind,
                    id: resource_id,
                }),
                Sensitivity::Public,
                DomainEvent::AgentGrantChanged {
                    token_id,
                    grant_id: Some(grant_id.to_owned()),
                    action: "revoked".to_owned(),
                },
            );
            return Ok(true);
        }
        Ok(false)
    }

    pub fn list_grants(&self, token_id: Option<&str>) -> Result<Vec<AgentGrant>, AuthError> {
        self.store().with_read(|conn| {
            let rows: Vec<RawGrantRow> = if let Some(tid) = token_id {
                let mut stmt = conn
                    .prepare(
                        "SELECT id, token_id, resource_kind, resource_id, access_level, media_policy, created_at, expires_at \
                         FROM agent_grants WHERE token_id = ?1 ORDER BY created_at DESC, id DESC",
                    )
                    .map_err(StoreError::from)?;
                stmt.query_map(params![tid], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                    ))
                })
                .map_err(StoreError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StoreError::from)?
            } else {
                let mut stmt = conn
                    .prepare(
                        "SELECT id, token_id, resource_kind, resource_id, access_level, media_policy, created_at, expires_at \
                         FROM agent_grants ORDER BY created_at DESC, id DESC",
                    )
                    .map_err(StoreError::from)?;
                stmt.query_map([], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                    ))
                })
                .map_err(StoreError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StoreError::from)?
            };
            rows.into_iter().map(decode_grant).collect()
        })
    }

    pub fn check_access(
        &self,
        principal: &Principal,
        resource_kind: ResourceKind,
        resource_id: &str,
        required_access: AccessLevel,
    ) -> Result<EffectiveScope, AuthError> {
        if principal.is_owner() {
            return Ok(EffectiveScope::owner());
        }
        self.store().with_read(|conn| {
            Self::check_access_in(conn, principal, resource_kind, resource_id, required_access)
        })
    }

    /// Check principal capability, non-revoked token state, and resource grants inside an existing
    /// SQLite connection or transaction (single lock acquisition).
    pub fn check_access_in(
        conn: &Connection,
        principal: &Principal,
        resource_kind: ResourceKind,
        resource_id: &str,
        required_access: AccessLevel,
    ) -> Result<EffectiveScope, AuthError> {
        let Principal::Agent {
            token_id,
            capabilities,
            expires_at,
        } = principal
        else {
            return Ok(EffectiveScope::owner());
        };

        let now = Utc::now();
        if expires_at.is_some_and(|exp| exp <= now) {
            return Err(AuthError::ExpiredToken);
        }
        if !has_capability_for(capabilities, resource_kind, required_access) {
            return Err(AuthError::Forbidden(format!(
                "Agent token '{token_id}' lacks required capability for {resource_kind:?} ({required_access:?})"
            )));
        }

        ensure_token_active_in(conn, token_id, now)?;
        let grants = active_grants_in(conn, token_id, resource_kind, resource_id, now)?;
        best_scope_for_grants(token_id, &grants, required_access).ok_or_else(|| {
            AuthError::GrantRequired(GrantRequiredDetails {
                resource_kind,
                resource_id: resource_id.to_owned(),
                suggested_access: required_access,
            })
        })
    }

    /// Batch read-access evaluation for multiple resources of the same kind in a single
    /// SQLite read lock. Returns `EffectiveScope` for each resource the principal can read.
    pub fn check_read_batch(
        &self,
        principal: &Principal,
        resource_kind: ResourceKind,
        resource_ids: &[String],
    ) -> Result<std::collections::BTreeMap<String, EffectiveScope>, AuthError> {
        let mut out = std::collections::BTreeMap::new();
        if principal.is_owner() {
            let owner = EffectiveScope::owner();
            for id in resource_ids {
                out.insert(id.clone(), owner.clone());
            }
            return Ok(out);
        }
        let Principal::Agent {
            token_id,
            capabilities,
            expires_at,
        } = principal
        else {
            return Ok(out);
        };
        let now = Utc::now();
        if expires_at.is_some_and(|exp| exp <= now) {
            return Err(AuthError::ExpiredToken);
        }
        self.store().with_read(|conn| {
            ensure_token_active_in(conn, token_id, now)?;
            if resource_ids.is_empty()
                || !has_capability_for(capabilities, resource_kind, AccessLevel::Read)
            {
                return Ok(out);
            }
            for id in resource_ids {
                let grants = active_grants_in(conn, token_id, resource_kind, id, now)?;
                if let Some(scope) = best_scope_for_grants(token_id, &grants, AccessLevel::Read) {
                    out.insert(id.clone(), scope);
                }
            }
            Ok(out)
        })
    }

    pub fn granted_resource_ids(
        &self,
        principal: &Principal,
        resource_kind: ResourceKind,
    ) -> Result<Option<Vec<String>>, AuthError> {
        let Principal::Agent {
            token_id,
            expires_at,
            ..
        } = principal
        else {
            return Ok(None);
        };
        let now = Utc::now();
        if expires_at.is_some_and(|exp| exp <= now) {
            return Err(AuthError::ExpiredToken);
        }
        let kind_str = resource_kind_to_str(resource_kind);
        let ids = self.store().with_read(|conn| {
            ensure_token_active_in(conn, token_id, now)?;
            let mut stmt = conn
                .prepare(
                    "SELECT resource_id, expires_at FROM agent_grants \
                     WHERE token_id = ?1 AND resource_kind = ?2",
                )
                .map_err(StoreError::from)?;
            let rows = stmt
                .query_map(params![token_id, kind_str], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
                })
                .map_err(StoreError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StoreError::from)?;
            let mut out = Vec::new();
            for (rid, exp_raw) in rows {
                let expired = exp_raw
                    .as_deref()
                    .map(parse_rfc3339_utc)
                    .transpose()?
                    .is_some_and(|exp| exp <= now);
                if !expired && !out.contains(&rid) {
                    out.push(rid);
                }
            }
            Ok::<_, AuthError>(out)
        })?;
        Ok(Some(ids))
    }
}

fn best_scope_for_grants(
    token_id: &str,
    grants: &[(AccessLevel, MediaPolicy)],
    required_access: AccessLevel,
) -> Option<EffectiveScope> {
    let mut best_access: Option<AccessLevel> = None;
    let mut best_media = MediaPolicy::MetadataOnly;
    for &(access, media) in grants {
        if best_access.is_none_or(|cur| access_level_rank(access) > access_level_rank(cur)) {
            best_access = Some(access);
        }
        if media_policy_rank(media) > media_policy_rank(best_media) {
            best_media = media;
        }
    }
    best_access
        .filter(|&level| access_level_rank(level) >= access_level_rank(required_access))
        .map(|level| EffectiveScope {
            principal_id: token_id.to_owned(),
            is_owner: false,
            access_level: level,
            media_policy: best_media,
        })
}

fn active_grants_in(
    conn: &Connection,
    token_id: &str,
    resource_kind: ResourceKind,
    resource_id: &str,
    now: DateTime<Utc>,
) -> Result<Vec<(AccessLevel, MediaPolicy)>, AuthError> {
    let kind_str = resource_kind_to_str(resource_kind);
    let mut stmt = conn
        .prepare(
            "SELECT access_level, media_policy, expires_at FROM agent_grants \
             WHERE token_id = ?1 AND resource_kind = ?2 AND resource_id = ?3",
        )
        .map_err(StoreError::from)?;
    let rows = stmt
        .query_map(params![token_id, kind_str, resource_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(StoreError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;
    let mut active = Vec::new();
    for (acc_raw, media_raw, exp_raw) in rows {
        let expired = exp_raw
            .as_deref()
            .map(parse_rfc3339_utc)
            .transpose()?
            .is_some_and(|exp| exp <= now);
        if !expired {
            active.push((
                parse_access_level(&acc_raw)?,
                parse_media_policy(&media_raw)?,
            ));
        }
    }
    Ok(active)
}

fn has_capability_for(
    capabilities: &[AgentCapability],
    kind: ResourceKind,
    access: AccessLevel,
) -> bool {
    let has = |cap: AgentCapability| capabilities.contains(&cap);
    match (kind, access) {
        (ResourceKind::Collection | ResourceKind::Scene, AccessLevel::Read) => {
            has(AgentCapability::SceneRead)
                || has(AgentCapability::ScenePropose)
                || has(AgentCapability::SceneWrite)
        }
        (ResourceKind::Collection | ResourceKind::Scene, AccessLevel::Propose) => {
            has(AgentCapability::ScenePropose) || has(AgentCapability::SceneWrite)
        }
        (ResourceKind::Collection | ResourceKind::Scene | ResourceKind::Run, AccessLevel::Run) => {
            has(AgentCapability::RunSubmit)
        }
        (ResourceKind::Run, AccessLevel::Read) => {
            has(AgentCapability::RunRead) || has(AgentCapability::RunSubmit)
        }
        (ResourceKind::Run, AccessLevel::Propose) => has(AgentCapability::RunSubmit),
        (ResourceKind::Asset, _) => has(AgentCapability::AssetRead),
        (ResourceKind::LoraProject, AccessLevel::Read) => {
            has(AgentCapability::LoraRead) || has(AgentCapability::LoraWrite)
        }
        (ResourceKind::LoraProject, AccessLevel::Propose | AccessLevel::Run) => {
            has(AgentCapability::LoraWrite)
        }
    }
}
