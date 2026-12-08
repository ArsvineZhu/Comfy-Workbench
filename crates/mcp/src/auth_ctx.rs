use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use rmcp::ErrorData;
use rmcp::model::CallToolResult;
use rmcp::service::{RequestContext, RoleServer};
use serde::Serialize;
use serde_json::{Value, json};
use workbench_auth::AuditRecordInput;
use workbench_contracts::{
    AccessLevel, AgentAuditDecision, AgentCapability, ApiError, ErrorCode, JobId, JobSnapshot,
    Principal, ResourceKind, ResourceRef,
};
use workbench_core::AppServices;
use workbench_platform::files::validate_safe_slug;
use workbench_platform::store::{OptionalExtension, StoreError, params};

use crate::error::api_error_to_mcp_error;

/// Resolves the authenticated `Principal` for an MCP tool invocation.
///
/// - In stdio (or direct test) mode, `fixed_principal` is returned directly.
/// - In Streamable HTTP (`/mcp`) mode, `http::request::Parts` injected by
///   `StreamableHttpService` is inspected for the `Principal` placed into
///   `Request::extensions()` by the HTTP auth middleware.
pub(crate) fn resolve_principal(
    fixed_principal: Option<&Principal>,
    ctx: &RequestContext<RoleServer>,
) -> Result<Principal, ErrorData> {
    if let Some(principal) = fixed_principal {
        return Ok(principal.clone());
    }
    let Some(parts) = ctx.extensions.get::<http::request::Parts>() else {
        return Err(api_error_to_mcp_error(&ApiError::new(
            ErrorCode::Unauthorized,
            "Missing HTTP request context for MCP authentication",
        )));
    };
    let Some(principal) = parts.extensions.get::<Principal>() else {
        return Err(api_error_to_mcp_error(&ApiError::new(
            ErrorCode::Unauthorized,
            "Unauthenticated MCP HTTP request: Principal missing from request extensions",
        )));
    };
    Ok(principal.clone())
}

pub(crate) fn require_meta_read(principal: &Principal) -> Result<(), ApiError> {
    if principal.is_owner() || principal.has_capability(AgentCapability::MetaRead) {
        return Ok(());
    }
    Err(ApiError::new(
        ErrorCode::Forbidden,
        format!("Agent '{}' lacks MetaRead capability", principal.id()),
    ))
}

pub(crate) fn record_tool_audit(
    services: &AppServices,
    principal: &Principal,
    action: &str,
    resource_kind: Option<ResourceKind>,
    resource_id: Option<&str>,
    decision: AgentAuditDecision,
) {
    let _ = services.auth.record_audit(AuditRecordInput {
        token_id: principal.id().to_owned(),
        transport: "mcp".to_owned(),
        action: action.to_owned(),
        resource_kind,
        resource_id: resource_id.map(str::to_owned),
        decision,
    });
}

pub(crate) fn audit_and_map_err(
    services: &AppServices,
    principal: &Principal,
    action: &str,
    resource_kind: Option<ResourceKind>,
    resource_id: Option<&str>,
    err: &ApiError,
) -> ErrorData {
    record_tool_audit(
        services,
        principal,
        action,
        resource_kind,
        resource_id,
        AgentAuditDecision::Deny,
    );
    api_error_to_mcp_error(err)
}

pub(crate) fn ok_structured<T: Serialize>(
    services: &AppServices,
    principal: &Principal,
    action: &str,
    resource_kind: Option<ResourceKind>,
    resource_id: Option<&str>,
    redacted: bool,
    payload: &T,
) -> Result<CallToolResult, ErrorData> {
    let value = serde_json::to_value(payload).map_err(|err| {
        let api_err = ApiError::new(
            ErrorCode::InternalError,
            format!("Failed to serialize tool output: {err}"),
        );
        audit_and_map_err(
            services,
            principal,
            action,
            resource_kind,
            resource_id,
            &api_err,
        )
    })?;
    let object_value = match value {
        Value::Object(_) => value,
        other => json!({ "data": other }),
    };
    let decision = if redacted {
        AgentAuditDecision::Redacted
    } else {
        AgentAuditDecision::Allow
    };
    record_tool_audit(
        services,
        principal,
        action,
        resource_kind,
        resource_id,
        decision,
    );
    Ok(CallToolResult::structured(object_value))
}

pub(crate) fn lookup_job_resource_ref(
    services: &AppServices,
    job_id: &JobId,
) -> Option<ResourceRef> {
    let row: Option<(Option<String>, Option<String>)> = services
        .store
        .with_read(|conn| {
            conn.query_row(
                "SELECT resource_kind, resource_id FROM jobs WHERE id = ?1",
                params![job_id.as_str()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(StoreError::from)
        })
        .ok()
        .flatten();
    let (Some(kind_raw), Some(id)) = row? else {
        return None;
    };
    let kind = match kind_raw.as_str() {
        "collection" => ResourceKind::Collection,
        "scene" => ResourceKind::Scene,
        "run" => ResourceKind::Run,
        "asset" => ResourceKind::Asset,
        "loraProject" => ResourceKind::LoraProject,
        _ => return None,
    };
    Some(ResourceRef { kind, id })
}

/// Redacts sensitive job payload/result/prompt fields for Agents lacking a grant
/// on the job's underlying resource (or for jobs owned by another principal).
pub(crate) fn sanitize_job_for_principal(
    services: &AppServices,
    principal: &Principal,
    mut job: JobSnapshot,
) -> (JobSnapshot, bool) {
    if principal.is_owner() {
        return (job, false);
    }
    let res_ref = lookup_job_resource_ref(services, &job.id);
    let has_access = match res_ref.as_ref() {
        Some(res) => services
            .auth
            .check_access(principal, res.kind, &res.id, AccessLevel::Read)
            .is_ok(),
        None => job.origin_principal_id == principal.id(),
    };
    if has_access {
        return (job, false);
    }
    job.result = None;
    job.pending_prompt = None;
    job.error = job.error.map(|_| "[redacted]".to_owned());
    (job, true)
}

/// Discovers canonical workflow JSON files under `<repo_root>/workflows` without
/// ever exposing host filesystem paths.
pub(crate) fn discover_workflow_files(services: &AppServices) -> BTreeMap<String, PathBuf> {
    let mut found = BTreeMap::new();
    let Some(repo_root) = services.repo_root.as_ref() else {
        return found;
    };
    let workflows_dir = repo_root.join("workflows");
    if !workflows_dir.is_dir() {
        return found;
    }

    for rel in &services.manifest.sync.workflows {
        let path = repo_root.join(rel);
        if path.is_file()
            && let Some(name) = path.file_name().and_then(|s| s.to_str())
        {
            found.insert(name.to_owned(), path);
        }
    }

    if let Ok(entries) = fs::read_dir(&workflows_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file()
                && path.extension().is_some_and(|ext| ext == "json")
                && let Some(name) = path.file_name().and_then(|s| s.to_str())
            {
                found.entry(name.to_owned()).or_insert(path);
            }
        }
    }
    found
}

pub(crate) fn load_workflow_json(
    services: &AppServices,
    name: &str,
) -> Result<(String, Value), ApiError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(ApiError::new(
            ErrorCode::BadRequest,
            "workflow name must not be empty",
        ));
    }
    let stem = trimmed.strip_suffix(".json").unwrap_or(trimmed);
    let _ = validate_safe_slug(stem).map_err(|err| {
        ApiError::new(
            ErrorCode::BadRequest,
            format!("invalid workflow name '{trimmed}': {err}"),
        )
    })?;

    let files = discover_workflow_files(services);
    let canonical = if std::path::Path::new(trimmed)
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
    {
        trimmed.to_owned()
    } else {
        format!("{trimmed}.json")
    };
    let path = files
        .get(&canonical)
        .or_else(|| files.get(trimmed))
        .ok_or_else(|| ApiError::new(ErrorCode::NotFound, format!("workflow '{trimmed}'")))?;

    let raw = fs::read_to_string(path).map_err(|err| {
        ApiError::new(
            ErrorCode::InternalError,
            format!("failed to read workflow '{canonical}': {err}"),
        )
    })?;
    let parsed: Value = serde_json::from_str(&raw).map_err(|err| {
        ApiError::new(
            ErrorCode::InternalError,
            format!("invalid workflow JSON '{canonical}': {err}"),
        )
    })?;
    Ok((canonical, parsed))
}
