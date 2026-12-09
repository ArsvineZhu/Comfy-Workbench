use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};
use workbench_contracts::{
    AccessLevel, AgentAuditDecision, AgentAuditEntry, AgentCapability, AgentGrant, AgentProposal,
    AgentProposalPatch, AgentProposalStatus, AgentTokenSummary, MediaPolicy, ResourceKind,
};
use workbench_platform::store::StoreError;

use crate::error::AuthError;

pub(crate) fn sha256_hex(input: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input);
    hex::encode(hasher.finalize())
}

pub(crate) fn parse_timestamp(raw: &str) -> Result<DateTime<Utc>, AuthError> {
    DateTime::parse_from_rfc3339(raw)
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|err| {
            AuthError::Store(StoreError::InvalidData(format!(
                "invalid timestamp '{raw}': {err}"
            )))
        })
}

pub(crate) fn resource_kind_to_str(kind: ResourceKind) -> &'static str {
    match kind {
        ResourceKind::Collection => "collection",
        ResourceKind::Scene => "scene",
        ResourceKind::Run => "run",
        ResourceKind::Asset => "asset",
        ResourceKind::LoraProject => "loraProject",
    }
}

pub(crate) fn parse_resource_kind(raw: &str) -> Result<ResourceKind, AuthError> {
    match raw {
        "collection" => Ok(ResourceKind::Collection),
        "scene" => Ok(ResourceKind::Scene),
        "run" => Ok(ResourceKind::Run),
        "asset" => Ok(ResourceKind::Asset),
        "loraProject" => Ok(ResourceKind::LoraProject),
        other => Err(AuthError::Store(StoreError::InvalidData(format!(
            "unknown resource_kind '{other}'"
        )))),
    }
}

pub(crate) fn access_level_to_str(level: AccessLevel) -> &'static str {
    match level {
        AccessLevel::Read => "read",
        AccessLevel::Propose => "propose",
        AccessLevel::Run => "run",
    }
}

pub(crate) fn parse_access_level(raw: &str) -> Result<AccessLevel, AuthError> {
    match raw {
        "read" => Ok(AccessLevel::Read),
        "propose" => Ok(AccessLevel::Propose),
        "run" => Ok(AccessLevel::Run),
        other => Err(AuthError::Store(StoreError::InvalidData(format!(
            "unknown access_level '{other}'"
        )))),
    }
}

pub(crate) fn access_level_rank(level: AccessLevel) -> u8 {
    match level {
        AccessLevel::Read => 1,
        AccessLevel::Propose => 2,
        AccessLevel::Run => 3,
    }
}

pub(crate) fn media_policy_to_str(policy: MediaPolicy) -> &'static str {
    match policy {
        MediaPolicy::MetadataOnly => "metadataOnly",
        MediaPolicy::SafeImagesOnly => "safeImagesOnly",
        MediaPolicy::IncludeNsfw => "includeNsfw",
    }
}

pub(crate) fn parse_media_policy(raw: &str) -> Result<MediaPolicy, AuthError> {
    match raw {
        "metadataOnly" => Ok(MediaPolicy::MetadataOnly),
        "safeImagesOnly" => Ok(MediaPolicy::SafeImagesOnly),
        "includeNsfw" => Ok(MediaPolicy::IncludeNsfw),
        other => Err(AuthError::Store(StoreError::InvalidData(format!(
            "unknown media_policy '{other}'"
        )))),
    }
}

pub(crate) fn media_policy_rank(policy: MediaPolicy) -> u8 {
    match policy {
        MediaPolicy::MetadataOnly => 1,
        MediaPolicy::SafeImagesOnly => 2,
        MediaPolicy::IncludeNsfw => 3,
    }
}

pub(crate) fn proposal_status_to_str(status: AgentProposalStatus) -> &'static str {
    match status {
        AgentProposalStatus::Pending => "pending",
        AgentProposalStatus::Applied => "applied",
        AgentProposalStatus::Discarded => "discarded",
    }
}

pub(crate) fn parse_proposal_status(raw: &str) -> Result<AgentProposalStatus, AuthError> {
    match raw {
        "pending" => Ok(AgentProposalStatus::Pending),
        "applied" => Ok(AgentProposalStatus::Applied),
        "discarded" => Ok(AgentProposalStatus::Discarded),
        other => Err(AuthError::Store(StoreError::InvalidData(format!(
            "unknown proposal status '{other}'"
        )))),
    }
}

pub(crate) fn audit_decision_to_str(decision: AgentAuditDecision) -> &'static str {
    match decision {
        AgentAuditDecision::Allow => "allow",
        AgentAuditDecision::Deny => "deny",
        AgentAuditDecision::Redacted => "redacted",
    }
}

pub(crate) fn parse_audit_decision(raw: &str) -> Result<AgentAuditDecision, AuthError> {
    match raw {
        "allow" => Ok(AgentAuditDecision::Allow),
        "deny" => Ok(AgentAuditDecision::Deny),
        "redacted" => Ok(AgentAuditDecision::Redacted),
        other => Err(AuthError::Store(StoreError::InvalidData(format!(
            "unknown audit decision '{other}'"
        )))),
    }
}

pub(crate) type RawTokenRow = (
    String,
    String,
    String,
    String,
    Option<String>,
    Option<String>,
);

pub(crate) type RawGrantRow = (
    String,
    String,
    String,
    String,
    String,
    String,
    String,
    Option<String>,
);

pub(crate) type RawProposalRow = (
    String,
    String,
    String,
    String,
    String,
    String,
    String,
    String,
    Option<String>,
);

pub(crate) type RawAuditRow = (
    i64,
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    String,
    String,
);

pub(crate) fn decode_token_summary(raw: RawTokenRow) -> Result<AgentTokenSummary, AuthError> {
    let (id, name, caps_raw, created_raw, expires_raw, revoked_raw) = raw;
    let capabilities: Vec<AgentCapability> = serde_json::from_str(&caps_raw)?;
    Ok(AgentTokenSummary {
        id,
        name,
        capabilities,
        created_at: parse_timestamp(&created_raw)?,
        expires_at: expires_raw.as_deref().map(parse_timestamp).transpose()?,
        revoked_at: revoked_raw.as_deref().map(parse_timestamp).transpose()?,
    })
}

pub(crate) fn decode_grant(raw: RawGrantRow) -> Result<AgentGrant, AuthError> {
    let (id, token_id, kind_raw, resource_id, access_raw, media_raw, created_raw, expires_raw) =
        raw;
    Ok(AgentGrant {
        id,
        token_id,
        resource_kind: parse_resource_kind(&kind_raw)?,
        resource_id,
        access_level: parse_access_level(&access_raw)?,
        media_policy: parse_media_policy(&media_raw)?,
        created_at: parse_timestamp(&created_raw)?,
        expires_at: expires_raw.as_deref().map(parse_timestamp).transpose()?,
    })
}

pub(crate) fn decode_proposal(raw: RawProposalRow) -> Result<AgentProposal, AuthError> {
    let (
        id,
        token_id,
        kind_raw,
        resource_id,
        summary,
        patch_raw,
        status_raw,
        created_raw,
        resolved_raw,
    ) = raw;
    let patch = decode_proposal_patch(&id, &patch_raw);
    Ok(AgentProposal {
        id,
        token_id,
        resource_kind: parse_resource_kind(&kind_raw)?,
        resource_id,
        summary,
        patch,
        status: parse_proposal_status(&status_raw)?,
        created_at: parse_timestamp(&created_raw)?,
        resolved_at: resolved_raw.as_deref().map(parse_timestamp).transpose()?,
    })
}

fn decode_proposal_patch(proposal_id: &str, raw: &str) -> AgentProposalPatch {
    if let Ok(parsed) = serde_json::from_str::<AgentProposalPatch>(raw) {
        return parsed;
    }
    if let Ok(mut obj) = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(raw) {
        obj.entry("op".to_owned())
            .or_insert_with(|| serde_json::Value::String("patchScene".to_owned()));
        if let Ok(migrated) =
            serde_json::from_value::<AgentProposalPatch>(serde_json::Value::Object(obj))
        {
            return migrated;
        }
    }
    workbench_platform::warn_legacy_json(
        "agent_proposals",
        "patch_json",
        proposal_id,
        "legacy untagged patch fallback",
    );
    AgentProposalPatch::PatchScene {
        scene_id: None,
        collection_title: None,
        title: None,
        section_title: None,
        sections: None,
        positive: None,
        add_tokens: None,
        remove_tokens: None,
        negative: None,
        add_negative: None,
    }
}

pub(crate) fn decode_audit(raw: RawAuditRow) -> Result<AgentAuditEntry, AuthError> {
    let (id, token_id, transport, action, kind_raw, resource_id, decision_raw, created_raw) = raw;
    Ok(AgentAuditEntry {
        id,
        token_id,
        transport,
        action,
        resource_kind: kind_raw.as_deref().map(parse_resource_kind).transpose()?,
        resource_id,
        decision: parse_audit_decision(&decision_raw)?,
        created_at: parse_timestamp(&created_raw)?,
    })
}
