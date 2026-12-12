use std::collections::HashSet;

use chrono::Utc;
use uuid::Uuid;
use workbench_contracts::{
    AccessLevel, AgentAuditDecision, AgentAuditEntry, AgentProposal, AgentProposalPatch,
    AgentProposalStatus, DomainEvent, Principal, ResourceKind, ResourceRef, Sensitivity,
    TaggedEvent,
};
use workbench_platform::events::EventGrantChecker;
use workbench_platform::store::{Connection, OptionalExtension, StoreError, Transaction, params};

use crate::codec::{
    RawAuditRow, RawProposalRow, audit_decision_to_str, decode_audit, decode_proposal,
    proposal_status_to_str, resource_kind_to_str,
};
use crate::error::AuthError;
use crate::service::{AuthService, ensure_token_active_in};

#[derive(Debug, Clone)]
pub struct CreateProposalRequest {
    pub resource_kind: ResourceKind,
    pub resource_id: String,
    pub summary: String,
    pub patch: AgentProposalPatch,
}

#[derive(Debug, Clone)]
pub struct AuditRecordInput {
    pub token_id: String,
    pub transport: String,
    pub action: String,
    pub resource_kind: Option<ResourceKind>,
    pub resource_id: Option<String>,
    pub decision: AgentAuditDecision,
}

impl AuthService {
    pub fn create_proposal(
        &self,
        principal: &Principal,
        req: CreateProposalRequest,
    ) -> Result<AgentProposal, AuthError> {
        let _scope = self.check_access(
            principal,
            req.resource_kind,
            &req.resource_id,
            AccessLevel::Propose,
        )?;
        let token_id = principal.id().to_owned();
        let id = Uuid::new_v4().simple().to_string();
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let kind_str = resource_kind_to_str(req.resource_kind);
        let patch_json = serde_json::to_string(&req.patch)?;

        self.store().with_write(|tx| {
            tx.execute(
                "INSERT INTO agent_proposals (id, token_id, resource_kind, resource_id, summary, patch_json, status, created_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7)",
                params![
                    &id,
                    &token_id,
                    kind_str,
                    &req.resource_id,
                    &req.summary,
                    &patch_json,
                    &now_str
                ],
            )
            .map_err(StoreError::from)?;
            Ok::<_, AuthError>(())
        })?;

        let proposal = AgentProposal {
            id,
            token_id,
            resource_kind: req.resource_kind,
            resource_id: req.resource_id.clone(),
            summary: req.summary,
            patch: req.patch,
            status: AgentProposalStatus::Pending,
            created_at: now,
            resolved_at: None,
        };
        self.events().publish(
            Some(ResourceRef {
                kind: req.resource_kind,
                id: req.resource_id,
            }),
            Sensitivity::UserContent,
            DomainEvent::AgentProposalCreated {
                proposal: Box::new(proposal.clone()),
            },
        );
        Ok(proposal)
    }

    pub fn get_token_name(&self, token_id: &str) -> Result<Option<String>, AuthError> {
        let name = self.store().with_read(|conn| {
            conn.query_row(
                "SELECT name FROM agent_tokens WHERE id = ?1",
                params![token_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(StoreError::from)
        })?;
        Ok(name)
    }

    pub fn create_proposals_batch(
        &self,
        principal: &Principal,
        reqs: Vec<CreateProposalRequest>,
    ) -> Result<Vec<AgentProposal>, AuthError> {
        const MAX_BATCH_PROPOSALS: usize = 500;
        if reqs.is_empty() {
            return Err(AuthError::InvalidInput(
                "proposals must not be empty".to_owned(),
            ));
        }
        if reqs.len() > MAX_BATCH_PROPOSALS {
            return Err(AuthError::InvalidInput(format!(
                "proposals exceeds max batch size of {MAX_BATCH_PROPOSALS}"
            )));
        }
        for req in &reqs {
            let _ = self.check_access(
                principal,
                req.resource_kind,
                &req.resource_id,
                AccessLevel::Propose,
            )?;
        }

        let token_id = principal.id().to_owned();
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let mut prepared = Vec::with_capacity(reqs.len());
        for req in reqs {
            let id = Uuid::new_v4().simple().to_string();
            let patch_json = serde_json::to_string(&req.patch)?;
            let proposal = AgentProposal {
                id,
                token_id: token_id.clone(),
                resource_kind: req.resource_kind,
                resource_id: req.resource_id,
                summary: req.summary,
                patch: req.patch,
                status: AgentProposalStatus::Pending,
                created_at: now,
                resolved_at: None,
            };
            prepared.push((proposal, patch_json));
        }

        self.store().with_write(|tx| {
            for (prop, patch_json) in &prepared {
                let kind_str = resource_kind_to_str(prop.resource_kind);
                tx.execute(
                    "INSERT INTO agent_proposals (id, token_id, resource_kind, resource_id, summary, patch_json, status, created_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7)",
                    params![
                        &prop.id,
                        &prop.token_id,
                        kind_str,
                        &prop.resource_id,
                        &prop.summary,
                        patch_json,
                        &now_str
                    ],
                )
                .map_err(StoreError::from)?;
            }
            Ok::<_, AuthError>(())
        })?;

        let mut out = Vec::with_capacity(prepared.len());
        for (prop, _) in prepared {
            self.events().publish(
                Some(ResourceRef {
                    kind: prop.resource_kind,
                    id: prop.resource_id.clone(),
                }),
                Sensitivity::UserContent,
                DomainEvent::AgentProposalCreated {
                    proposal: Box::new(prop.clone()),
                },
            );
            out.push(prop);
        }
        Ok(out)
    }

    pub fn discard_proposals_batch(
        &self,
        proposal_ids: &[String],
    ) -> Result<Vec<String>, AuthError> {
        let mut seen = HashSet::new();
        let mut clean_ids = Vec::with_capacity(proposal_ids.len());
        for raw in proposal_ids {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_owned()) {
                clean_ids.push(trimmed.to_owned());
            }
        }
        if clean_ids.is_empty() {
            return Err(AuthError::InvalidInput(
                "proposalIds must not be empty".to_owned(),
            ));
        }
        self.store().with_write(|tx| {
            let mut resolved = Vec::with_capacity(clean_ids.len());
            for id in &clean_ids {
                let prop = Self::resolve_proposal_tx(tx, id, AgentProposalStatus::Discarded)?;
                resolved.push(prop.id);
            }
            Ok(resolved)
        })
    }

    pub fn get_proposal(&self, proposal_id: &str) -> Result<Option<AgentProposal>, AuthError> {
        self.store().with_read(|conn| {
            let raw: Option<RawProposalRow> = conn
                .query_row(
                    "SELECT id, token_id, resource_kind, resource_id, summary, patch_json, status, created_at, resolved_at \
                     FROM agent_proposals WHERE id = ?1",
                    params![proposal_id],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                            row.get(5)?,
                            row.get(6)?,
                            row.get(7)?,
                            row.get(8)?,
                        ))
                    },
                )
                .optional()
                .map_err(StoreError::from)?;
            raw.map(decode_proposal).transpose()
        })
    }

    pub fn list_proposals_for(
        &self,
        principal: &Principal,
        status: Option<AgentProposalStatus>,
    ) -> Result<Vec<AgentProposal>, AuthError> {
        let Principal::Agent {
            token_id,
            expires_at,
            ..
        } = principal
        else {
            return self.list_proposals(status);
        };
        let now = Utc::now();
        if expires_at.is_some_and(|exp| exp <= now) {
            return Err(AuthError::ExpiredToken);
        }
        self.store().with_read(|conn| {
            ensure_token_active_in(conn, token_id, now)?;
            let all = list_proposals_in(conn, status)?;
            let mut visible = Vec::with_capacity(all.len());
            for prop in all {
                if prop.token_id == principal.id() {
                    visible.push(prop);
                    continue;
                }
                match Self::check_access_in(
                    conn,
                    principal,
                    prop.resource_kind,
                    &prop.resource_id,
                    AccessLevel::Read,
                ) {
                    Ok(_) => visible.push(prop),
                    Err(AuthError::Forbidden(_) | AuthError::GrantRequired(_)) => {}
                    Err(err) => return Err(err),
                }
            }
            Ok(visible)
        })
    }

    pub fn list_proposals(
        &self,
        status: Option<AgentProposalStatus>,
    ) -> Result<Vec<AgentProposal>, AuthError> {
        self.store()
            .with_read(|conn| list_proposals_in(conn, status))
    }

    /// Resolve a pending proposal inside an existing SQLite write transaction so domain
    /// mutations and proposal status transitions commit atomically.
    pub fn resolve_proposal_tx(
        tx: &Transaction<'_>,
        proposal_id: &str,
        decision: AgentProposalStatus,
    ) -> Result<AgentProposal, AuthError> {
        if !matches!(
            decision,
            AgentProposalStatus::Applied | AgentProposalStatus::Discarded
        ) {
            return Err(AuthError::InvalidState(
                "proposal resolution must be Applied or Discarded".to_owned(),
            ));
        }
        let now_str = Utc::now().to_rfc3339();
        let next_status = proposal_status_to_str(decision);
        let current_status: Option<String> = tx
            .query_row(
                "SELECT status FROM agent_proposals WHERE id = ?1",
                params![proposal_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(StoreError::from)?;
        let status_raw = current_status
            .ok_or_else(|| AuthError::NotFound(format!("proposal '{proposal_id}'")))?;
        if status_raw != "pending" {
            return Err(AuthError::InvalidState(format!(
                "proposal '{proposal_id}' already resolved as '{status_raw}'"
            )));
        }
        tx.execute(
            "UPDATE agent_proposals SET status = ?1, resolved_at = ?2 WHERE id = ?3",
            params![next_status, &now_str, proposal_id],
        )
        .map_err(StoreError::from)?;
        let raw: RawProposalRow = tx
            .query_row(
                "SELECT id, token_id, resource_kind, resource_id, summary, patch_json, status, created_at, resolved_at \
                 FROM agent_proposals WHERE id = ?1",
                params![proposal_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                        row.get(8)?,
                    ))
                },
            )
            .map_err(StoreError::from)?;
        decode_proposal(raw)
    }

    pub fn resolve_proposal(
        &self,
        proposal_id: &str,
        decision: AgentProposalStatus,
    ) -> Result<AgentProposal, AuthError> {
        self.store()
            .with_write(|tx| Self::resolve_proposal_tx(tx, proposal_id, decision))
    }

    pub fn record_audit(&self, input: AuditRecordInput) -> Result<AgentAuditEntry, AuthError> {
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let kind_str = input.resource_kind.map(resource_kind_to_str);
        let decision_str = audit_decision_to_str(input.decision);
        let id = self.store().with_write(|tx| {
            tx.execute(
                "INSERT INTO agent_audit_log (token_id, transport, action, resource_kind, resource_id, decision, created_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    &input.token_id,
                    &input.transport,
                    &input.action,
                    kind_str,
                    input.resource_id.as_deref(),
                    decision_str,
                    &now_str
                ],
            )
            .map_err(StoreError::from)?;
            Ok::<_, AuthError>(tx.last_insert_rowid())
        })?;
        Ok(AgentAuditEntry {
            id,
            token_id: input.token_id,
            transport: input.transport,
            action: input.action,
            resource_kind: input.resource_kind,
            resource_id: input.resource_id,
            decision: input.decision,
            created_at: now,
        })
    }

    pub fn list_audit_entries(&self, limit: usize) -> Result<Vec<AgentAuditEntry>, AuthError> {
        let cap = i64::try_from(limit.clamp(1, 500)).unwrap_or(100);
        self.store().with_read(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, token_id, transport, action, resource_kind, resource_id, decision, created_at \
                     FROM agent_audit_log ORDER BY id DESC LIMIT ?1",
                )
                .map_err(StoreError::from)?;
            let rows: Vec<RawAuditRow> = stmt
                .query_map(params![cap], |row| {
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
                .map_err(StoreError::from)?;
            rows.into_iter().map(decode_audit).collect()
        })
    }

    pub fn clear_audit_entries(&self) -> Result<usize, AuthError> {
        self.store().with_write(|tx| {
            let deleted = tx
                .execute("DELETE FROM agent_audit_log", [])
                .map_err(StoreError::from)?;
            Ok::<_, AuthError>(deleted)
        })
    }
}

fn list_proposals_in(
    conn: &Connection,
    status: Option<AgentProposalStatus>,
) -> Result<Vec<AgentProposal>, AuthError> {
    let rows: Vec<RawProposalRow> = if let Some(filter) = status {
        let status_str = proposal_status_to_str(filter);
        let mut stmt = conn
            .prepare(
                "SELECT id, token_id, resource_kind, resource_id, summary, patch_json, status, created_at, resolved_at \
                 FROM agent_proposals WHERE status = ?1 ORDER BY created_at DESC, id DESC",
            )
            .map_err(StoreError::from)?;
        stmt.query_map(params![status_str], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                row.get(6)?,
                row.get(7)?,
                row.get(8)?,
            ))
        })
        .map_err(StoreError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT id, token_id, resource_kind, resource_id, summary, patch_json, status, created_at, resolved_at \
                 FROM agent_proposals ORDER BY created_at DESC, id DESC",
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
                row.get(8)?,
            ))
        })
        .map_err(StoreError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?
    };
    rows.into_iter().map(decode_proposal).collect()
}

/// Bridges `AuthService` into `EventBus::subscribe_for` so unauthorized and NSFW events are
/// dropped before serialization.
#[derive(Clone)]
pub struct AuthGrantChecker {
    auth: AuthService,
}

impl AuthGrantChecker {
    pub fn new(auth: AuthService) -> Self {
        Self { auth }
    }
}

impl EventGrantChecker for AuthGrantChecker {
    fn can_receive(&self, principal: &Principal, event: &TaggedEvent) -> bool {
        if principal.is_owner() {
            return true;
        }
        let Some(rref) = &event.resource_ref else {
            return event.sensitivity == Sensitivity::Public;
        };
        let Ok(scope) = self
            .auth
            .check_access(principal, rref.kind, &rref.id, AccessLevel::Read)
        else {
            return false;
        };
        match event.sensitivity {
            Sensitivity::Public | Sensitivity::UserContent => true,
            Sensitivity::SensitiveMedia => scope.allows_nsfw(),
        }
    }
}
