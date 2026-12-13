use chrono::{DateTime, Utc};
use rand::TryRng;
use rand::rngs::SysRng;
use subtle::ConstantTimeEq;
use uuid::Uuid;
use workbench_contracts::{
    AgentCapability, AgentTokenSummary, DomainEvent, Principal, Sensitivity,
};
use workbench_platform::events::EventBus;
use workbench_platform::files::sha256_bytes;
use workbench_platform::store::{
    Connection, OptionalExtension, StoreError, StudioStore, params, parse_rfc3339_utc,
};

use crate::codec::{RawTokenRow, decode_token_summary};
use crate::error::AuthError;

type TokenVerifyRow = (String, String, String, Option<String>, Option<String>);

pub const TOKEN_PREFIX: &str = "cw_ag_";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MintedToken {
    pub token: String,
    pub summary: AgentTokenSummary,
}

#[derive(Clone)]
pub struct AuthService {
    store: StudioStore,
    events: EventBus,
}

impl AuthService {
    pub fn new(store: StudioStore, events: EventBus) -> Self {
        Self { store, events }
    }

    pub(crate) fn store(&self) -> &StudioStore {
        &self.store
    }

    pub(crate) fn events(&self) -> &EventBus {
        &self.events
    }

    pub fn mint_token(
        &self,
        name: &str,
        capabilities: Vec<AgentCapability>,
        expires_at: Option<DateTime<Utc>>,
    ) -> Result<MintedToken, AuthError> {
        let mut raw_secret = [0_u8; 32];
        SysRng
            .try_fill_bytes(&mut raw_secret)
            .map_err(|err| AuthError::Crypto(format!("os entropy failed: {err}")))?;
        let token = format!("{TOKEN_PREFIX}{}", hex::encode(raw_secret));
        let token_hash = sha256_bytes(token.as_bytes());
        let id = Uuid::new_v4().simple().to_string();
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let exp_str = expires_at.map(|dt| dt.to_rfc3339());
        let caps_json = serde_json::to_string(&capabilities)?;

        self.store.with_write(|tx| {
            tx.execute(
                "INSERT INTO agent_tokens (id, name, token_hash, capabilities_json, created_at, expires_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![&id, name, &token_hash, &caps_json, &now_str, exp_str],
            )
            .map_err(StoreError::from)?;
            Ok::<_, AuthError>(())
        })?;

        Ok(MintedToken {
            token,
            summary: AgentTokenSummary {
                id,
                name: name.to_owned(),
                capabilities,
                created_at: now,
                expires_at,
                revoked_at: None,
            },
        })
    }

    pub fn verify_token(&self, raw_token: &str) -> Result<Principal, AuthError> {
        let Some(hex_body) = raw_token.strip_prefix(TOKEN_PREFIX) else {
            return Err(AuthError::InvalidToken);
        };
        if hex_body.len() != 64 || !hex_body.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(AuthError::InvalidToken);
        }
        let candidate_hash = sha256_bytes(raw_token.as_bytes());
        let record: Option<TokenVerifyRow> = self.store.with_read(|conn| {
            conn.query_row(
                "SELECT id, token_hash, capabilities_json, expires_at, revoked_at \
                 FROM agent_tokens WHERE token_hash = ?1",
                params![&candidate_hash],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .optional()
            .map_err(StoreError::from)
        })?;

        let (token_id, stored_hash, caps_raw, expires_raw, revoked_raw) =
            record.ok_or(AuthError::InvalidToken)?;

        if !bool::from(stored_hash.as_bytes().ct_eq(candidate_hash.as_bytes())) {
            return Err(AuthError::InvalidToken);
        }
        if revoked_raw.is_some() {
            return Err(AuthError::RevokedToken);
        }
        let expires_at = expires_raw.as_deref().map(parse_rfc3339_utc).transpose()?;
        if expires_at.is_some_and(|exp| exp <= Utc::now()) {
            return Err(AuthError::ExpiredToken);
        }
        let capabilities: Vec<AgentCapability> = serde_json::from_str(&caps_raw)?;
        Ok(Principal::Agent {
            token_id,
            capabilities,
            expires_at,
        })
    }

    pub fn list_tokens(&self) -> Result<Vec<AgentTokenSummary>, AuthError> {
        self.store.with_read(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, name, capabilities_json, created_at, expires_at, revoked_at \
                     FROM agent_tokens ORDER BY created_at DESC, id DESC",
                )
                .map_err(StoreError::from)?;
            let rows: Vec<RawTokenRow> = stmt
                .query_map([], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                })
                .map_err(StoreError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StoreError::from)?;
            rows.into_iter().map(decode_token_summary).collect()
        })
    }

    pub fn revoke_token(&self, token_id: &str) -> Result<bool, AuthError> {
        let now_str = Utc::now().to_rfc3339();
        let changed = self.store.with_write(|tx| {
            let updated = tx
                .execute(
                    "UPDATE agent_tokens SET revoked_at = COALESCE(revoked_at, ?1) WHERE id = ?2 AND revoked_at IS NULL",
                    params![&now_str, token_id],
                )
                .map_err(StoreError::from)?;
            Ok::<_, AuthError>(updated > 0)
        })?;
        if changed {
            self.events.publish(
                None,
                Sensitivity::Public,
                DomainEvent::AgentGrantChanged {
                    token_id: token_id.to_owned(),
                    grant_id: None,
                    action: "token_revoked".to_owned(),
                },
            );
        }
        Ok(changed)
    }

    pub fn revoke_all_tokens(&self) -> Result<usize, AuthError> {
        let now_str = Utc::now().to_rfc3339();
        let revoked_ids: Vec<String> = self.store.with_write(|tx| {
            let mut stmt = tx
                .prepare("SELECT id FROM agent_tokens WHERE revoked_at IS NULL")
                .map_err(StoreError::from)?;
            let ids = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(StoreError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StoreError::from)?;
            tx.execute(
                "UPDATE agent_tokens SET revoked_at = ?1 WHERE revoked_at IS NULL",
                params![&now_str],
            )
            .map_err(StoreError::from)?;
            Ok::<_, AuthError>(ids)
        })?;
        for token_id in &revoked_ids {
            self.events.publish(
                None,
                Sensitivity::Public,
                DomainEvent::AgentGrantChanged {
                    token_id: token_id.clone(),
                    grant_id: None,
                    action: "token_revoked".to_owned(),
                },
            );
        }
        Ok(revoked_ids.len())
    }

    pub fn purge_revoked_tokens(&self) -> Result<usize, AuthError> {
        self.store.with_write(|tx| {
            let deleted = tx
                .execute("DELETE FROM agent_tokens WHERE revoked_at IS NOT NULL", [])
                .map_err(StoreError::from)?;
            Ok::<_, AuthError>(deleted)
        })
    }

    /// Verifies that an Agent principal's token has neither expired nor been revoked in SQLite.
    pub fn ensure_principal_active(&self, principal: &Principal) -> Result<(), AuthError> {
        let Principal::Agent {
            token_id,
            expires_at,
            ..
        } = principal
        else {
            return Ok(());
        };
        let now = Utc::now();
        if expires_at.is_some_and(|exp| exp <= now) {
            return Err(AuthError::ExpiredToken);
        }
        self.store
            .with_read(|conn| ensure_token_active_in(conn, token_id, now))
    }

    pub fn require_owner(principal: &Principal) -> Result<(), AuthError> {
        if principal.is_owner() {
            Ok(())
        } else {
            Err(AuthError::Forbidden(
                "Owner privileges are required for this operation".to_owned(),
            ))
        }
    }

    pub fn require_meta_read(principal: &Principal) -> Result<(), AuthError> {
        if principal.is_owner() || principal.has_capability(AgentCapability::MetaRead) {
            Ok(())
        } else {
            Err(AuthError::Forbidden(format!(
                "Agent '{}' lacks MetaRead capability",
                principal.id()
            )))
        }
    }

    pub fn require_capability(
        principal: &Principal,
        capability: AgentCapability,
        message: &str,
    ) -> Result<(), AuthError> {
        if principal.is_owner() || principal.has_capability(capability) {
            Ok(())
        } else {
            Err(AuthError::Forbidden(message.to_owned()))
        }
    }
}

pub(crate) fn ensure_token_active_in(
    conn: &Connection,
    token_id: &str,
    now: DateTime<Utc>,
) -> Result<(), AuthError> {
    let row: Option<(Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT expires_at, revoked_at FROM agent_tokens WHERE id = ?1",
            params![token_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(StoreError::from)?;
    let (expires_raw, revoked_raw) = row.ok_or(AuthError::InvalidToken)?;
    if revoked_raw.is_some() {
        return Err(AuthError::RevokedToken);
    }
    if expires_raw
        .as_deref()
        .map(parse_rfc3339_utc)
        .transpose()?
        .is_some_and(|exp| exp <= now)
    {
        return Err(AuthError::ExpiredToken);
    }
    Ok(())
}
