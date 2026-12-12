mod helpers;

use clap::Subcommand;
use workbench_contracts::{
    AgentAuditEntry, AgentGrant, AgentProposal, AgentProposalStatus, AgentTokenSummary,
    ApplyProposalResponse, AuthWhoamiResponse, BatchResolveProposalsPayload,
    BatchResolveProposalsResponse, CreateGrantPayload, MintTokenRequest, MintTokenResponse,
    Principal, PurgeCountResponse, ResourceKind, RevokeAllTokensResponse, RevokeResourceResponse,
};

use crate::client::DaemonClient;
use crate::error::CliError;
use crate::output::print_value;

pub use helpers::print_guide;
use helpers::{parse_access_level, parse_capability, parse_media_policy, parse_resource_kind};

#[derive(Debug, Subcommand)]
pub enum AgentCmd {
    /// Inspect caller identity, granted resources, pending proposals, and endpoints
    Whoami,
    /// Print concise CLI/HTTP/MCP guide for scoped Agents
    Guide,
    /// Mint a new scoped agent bearer token (`cw_ag_...`)
    TokenCreate {
        name: String,
        #[arg(long = "cap", value_delimiter = ',')]
        capabilities: Vec<String>,
        #[arg(long)]
        expires_at: Option<String>,
    },
    /// List minted agent tokens (hashes only, never raw secrets)
    TokenList,
    /// Revoke one agent token by ID
    TokenRevoke { token_id: String },
    /// Immediately revoke all active agent tokens
    TokenRevokeAll,
    /// Permanently remove revoked agent tokens from token history (Owner only)
    TokenPurgeRevoked,
    /// Grant an agent token scoped access to a single resource
    Grant {
        #[arg(long)]
        token_id: String,
        #[arg(long)]
        kind: String,
        #[arg(long)]
        resource_id: String,
        #[arg(long, default_value = "read")]
        access: String,
        #[arg(long, default_value = "metadataOnly")]
        media_policy: String,
        #[arg(long)]
        expires_at: Option<String>,
    },
    /// List active resource grants
    Grants {
        #[arg(long)]
        token_id: Option<String>,
    },
    /// Revoke a resource grant by ID
    GrantRevoke { grant_id: String },
    /// List staged agent proposals
    Proposals {
        #[arg(long)]
        status: Option<String>,
    },
    /// Apply a staged agent proposal
    ProposalApply { proposal_id: String },
    /// Discard a staged agent proposal
    ProposalDiscard { proposal_id: String },
    /// Batch-apply pending proposals by ID or for a whole LoRA project (Owner only)
    ProposalsApply {
        #[arg(long)]
        project: Option<String>,
        proposal_ids: Vec<String>,
    },
    /// Batch-discard pending proposals by ID or for a whole LoRA project (Owner only)
    ProposalsDiscard {
        #[arg(long)]
        project: Option<String>,
        proposal_ids: Vec<String>,
    },
    /// Show recent agent access audit log entries
    Audit {
        #[arg(long, default_value_t = 50)]
        limit: usize,
    },
    /// Clear agent access audit log history (Owner only)
    AuditClear,
}

pub async fn run_agent(
    client: &DaemonClient,
    cmd: AgentCmd,
    as_json: bool,
) -> Result<(), CliError> {
    match cmd {
        AgentCmd::Whoami => whoami(client, as_json).await,
        AgentCmd::Guide => print_guide(as_json),
        AgentCmd::TokenCreate {
            name,
            capabilities,
            expires_at,
        } => create_token(client, name, capabilities, expires_at, as_json).await,
        AgentCmd::TokenList => list_tokens(client, as_json).await,
        AgentCmd::TokenRevoke { token_id } => {
            let res: RevokeResourceResponse = client
                .delete_json(&format!("/api/auth/tokens/{token_id}"))
                .await?;
            print_value(&res, as_json, |_| format!("Revoked token {token_id}."))
        }
        AgentCmd::TokenRevokeAll => {
            let res: RevokeAllTokensResponse = client
                .post_json::<(), RevokeAllTokensResponse>("/api/auth/tokens/revoke-all", None)
                .await?;
            print_value(&res, as_json, |r| {
                format!("Revoked {} agent token(s).", r.revoked)
            })
        }
        AgentCmd::TokenPurgeRevoked => {
            let res: PurgeCountResponse = client.delete_json("/api/auth/tokens/revoked").await?;
            print_value(&res, as_json, |r| {
                format!("Purged {} revoked agent token(s).", r.deleted)
            })
        }
        AgentCmd::Grant {
            token_id,
            kind,
            resource_id,
            access,
            media_policy,
            expires_at,
        } => {
            create_grant(
                client,
                &token_id,
                &kind,
                &resource_id,
                &access,
                &media_policy,
                expires_at,
                as_json,
            )
            .await
        }
        AgentCmd::Grants { token_id } => list_grants(client, token_id, as_json).await,
        AgentCmd::GrantRevoke { grant_id } => {
            let res: RevokeResourceResponse = client
                .delete_json(&format!("/api/auth/grants/{grant_id}"))
                .await?;
            print_value(&res, as_json, |_| format!("Revoked grant {grant_id}."))
        }
        AgentCmd::Proposals { status } => list_proposals(client, status, as_json).await,
        AgentCmd::ProposalApply { proposal_id } => {
            apply_proposal(client, &proposal_id, as_json).await
        }
        AgentCmd::ProposalDiscard { proposal_id } => {
            discard_proposal(client, &proposal_id, as_json).await
        }
        AgentCmd::ProposalsApply {
            project,
            proposal_ids,
        } => resolve_proposals_batch(client, project.as_deref(), proposal_ids, true, as_json).await,
        AgentCmd::ProposalsDiscard {
            project,
            proposal_ids,
        } => {
            resolve_proposals_batch(client, project.as_deref(), proposal_ids, false, as_json).await
        }
        AgentCmd::Audit { limit } => list_audit(client, limit, as_json).await,
        AgentCmd::AuditClear => {
            let res: PurgeCountResponse = client.delete_json("/api/auth/audit").await?;
            print_value(&res, as_json, |r| {
                format!("Cleared {} audit entry(ies).", r.deleted)
            })
        }
    }
}

async fn create_token(
    client: &DaemonClient,
    name: String,
    capabilities: Vec<String>,
    expires_at: Option<String>,
    as_json: bool,
) -> Result<(), CliError> {
    let parsed_caps = capabilities
        .iter()
        .map(|raw| parse_capability(raw))
        .collect::<Result<Vec<_>, _>>()?;
    let body = MintTokenRequest {
        name,
        capabilities: parsed_caps,
        expires_at: expires_at
            .as_deref()
            .map(|raw| {
                chrono::DateTime::parse_from_rfc3339(raw)
                    .map(|dt| dt.with_timezone(&chrono::Utc))
                    .map_err(|err| CliError::Usage(format!("invalid --expires-at: {err}")))
            })
            .transpose()?,
    };
    let res: MintTokenResponse = client.post_json("/api/auth/tokens", Some(&body)).await?;
    print_value(&res, as_json, |r| {
        format!(
            "Minted token {} (name={}): {}",
            r.summary.id, r.summary.name, r.token
        )
    })
}

async fn list_tokens(client: &DaemonClient, as_json: bool) -> Result<(), CliError> {
    let tokens: Vec<AgentTokenSummary> = client.get_json("/api/auth/tokens", &[]).await?;
    print_value(&tokens, as_json, |list| {
        if list.is_empty() {
            return "No agent tokens.".to_owned();
        }
        list.iter()
            .map(|t| {
                format!(
                    "{} name={} caps={:?} revoked={}",
                    t.id,
                    t.name,
                    t.capabilities,
                    t.revoked_at.is_some()
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    })
}

#[allow(clippy::too_many_arguments)]
async fn create_grant(
    client: &DaemonClient,
    token_id: &str,
    kind: &str,
    resource_id: &str,
    access: &str,
    media_policy: &str,
    expires_at: Option<String>,
    as_json: bool,
) -> Result<(), CliError> {
    let parsed_expires = expires_at
        .as_deref()
        .map(|raw| {
            chrono::DateTime::parse_from_rfc3339(raw)
                .map(|dt| dt.with_timezone(&chrono::Utc))
                .map_err(|err| CliError::Usage(format!("invalid --expires-at: {err}")))
        })
        .transpose()?;
    let body = CreateGrantPayload {
        token_id: token_id.to_owned(),
        resource_kind: parse_resource_kind(kind)?,
        resource_id: resource_id.to_owned(),
        access_level: parse_access_level(access)?,
        media_policy: parse_media_policy(media_policy)?,
        expires_at: parsed_expires,
    };
    let grant: AgentGrant = client.post_json("/api/auth/grants", Some(&body)).await?;
    print_value(&grant, as_json, |g| {
        format!(
            "Granted {} -> {:?}:{} ({:?}, {:?})",
            g.id, g.resource_kind, g.resource_id, g.access_level, g.media_policy
        )
    })
}

async fn list_grants(
    client: &DaemonClient,
    token_id: Option<String>,
    as_json: bool,
) -> Result<(), CliError> {
    let query = token_id.map(|t| vec![("tokenId", t)]).unwrap_or_default();
    let grants: Vec<AgentGrant> = client.get_json("/api/auth/grants", &query).await?;
    print_value(&grants, as_json, |list| {
        if list.is_empty() {
            return "No grants found.".to_owned();
        }
        list.iter()
            .map(|g| {
                format!(
                    "{} token={} {:?}:{} access={:?} media={:?}",
                    g.id,
                    g.token_id,
                    g.resource_kind,
                    g.resource_id,
                    g.access_level,
                    g.media_policy
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    })
}

async fn list_proposals(
    client: &DaemonClient,
    status: Option<String>,
    as_json: bool,
) -> Result<(), CliError> {
    let query = status.map(|s| vec![("status", s)]).unwrap_or_default();
    let items: Vec<AgentProposal> = client.get_json("/api/auth/proposals", &query).await?;
    print_value(&items, as_json, |list| {
        if list.is_empty() {
            return "No proposals found.".to_owned();
        }
        list.iter()
            .map(|p| {
                format!(
                    "{} [{:?}] {:?}:{} {}",
                    p.id, p.status, p.resource_kind, p.resource_id, p.summary
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    })
}

async fn apply_proposal(
    client: &DaemonClient,
    proposal_id: &str,
    as_json: bool,
) -> Result<(), CliError> {
    let resp: ApplyProposalResponse = client
        .post_json::<(), ApplyProposalResponse>(
            &format!("/api/auth/proposals/{proposal_id}/apply"),
            None,
        )
        .await?;
    print_value(&resp, as_json, |item| {
        format!(
            "Applied proposal {} ({:?})",
            item.proposal.id, item.proposal.status
        )
    })
}

async fn discard_proposal(
    client: &DaemonClient,
    proposal_id: &str,
    as_json: bool,
) -> Result<(), CliError> {
    let p: AgentProposal = client
        .post_json::<(), AgentProposal>(&format!("/api/auth/proposals/{proposal_id}/discard"), None)
        .await?;
    print_value(&p, as_json, |item| {
        format!("Discarded proposal {} ({:?})", item.id, item.status)
    })
}

async fn list_audit(client: &DaemonClient, limit: usize, as_json: bool) -> Result<(), CliError> {
    let entries: Vec<AgentAuditEntry> = client
        .get_json("/api/auth/audit", &[("limit", limit.to_string())])
        .await?;
    print_value(&entries, as_json, |list| {
        list.iter()
            .map(|e| {
                format!(
                    "#{} {} [{}] {:?} {} ({:?}:{:?})",
                    e.id,
                    e.created_at,
                    e.transport,
                    e.decision,
                    e.action,
                    e.resource_kind,
                    e.resource_id
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    })
}

async fn whoami(client: &DaemonClient, as_json: bool) -> Result<(), CliError> {
    let info: AuthWhoamiResponse = client.get_json("/api/auth/whoami", &[]).await?;
    print_value(&info, as_json, |w| {
        let mut lines = match &w.principal {
            Principal::Owner => vec![format!(
                "Principal: owner (pendingProposals={})",
                w.pending_proposal_count
            )],
            Principal::Agent {
                token_id,
                capabilities,
                ..
            } => vec![format!(
                "Principal: agent {} (name={}, caps={:?}, pendingProposals={})",
                token_id,
                w.token_name.as_deref().unwrap_or("-"),
                capabilities,
                w.pending_proposal_count
            )],
        };
        if w.grants.is_empty() {
            lines.push("Grants: none".to_owned());
        } else {
            for g in &w.grants {
                lines.push(format!(
                    "  grant {}: {:?}:{} access={:?} media={:?}",
                    g.id, g.resource_kind, g.resource_id, g.access_level, g.media_policy
                ));
            }
        }
        lines.join("\n")
    })
}

async fn resolve_proposals_batch(
    client: &DaemonClient,
    project: Option<&str>,
    mut proposal_ids: Vec<String>,
    apply: bool,
    as_json: bool,
) -> Result<(), CliError> {
    if let Some(proj_name) = project {
        let pending: Vec<AgentProposal> = client
            .get_json("/api/auth/proposals", &[("status", "pending".to_owned())])
            .await?;
        for prop in pending {
            if prop.resource_kind == ResourceKind::LoraProject
                && prop.resource_id == proj_name
                && prop.status == AgentProposalStatus::Pending
            {
                proposal_ids.push(prop.id);
            }
        }
    }
    if proposal_ids.is_empty() {
        return Err(CliError::Usage(
            "no matching proposal IDs found (pass IDs or --project <name>)".to_owned(),
        ));
    }
    let path = if apply {
        "/api/auth/proposals/batch-apply"
    } else {
        "/api/auth/proposals/batch-discard"
    };
    let resp: BatchResolveProposalsResponse = client
        .post_json(path, Some(&BatchResolveProposalsPayload { proposal_ids }))
        .await?;
    print_value(&resp, as_json, |r| {
        format!(
            "{} {} proposal(s).",
            if apply { "Applied" } else { "Discarded" },
            r.resolved_count
        )
    })
}
