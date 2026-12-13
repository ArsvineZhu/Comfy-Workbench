use rmcp::ErrorData;
use rmcp::model::CallToolResult;
use rmcp::service::{RequestContext, RoleServer};
use serde::Serialize;
use serde_json::{Value, json};
use workbench_auth::AuditRecordInput;
use workbench_contracts::{AgentAuditDecision, ApiError, ErrorCode, Principal, ResourceKind};
use workbench_core::AppServices;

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
        let api_err = workbench_platform::error::DiagnosticError::internal(
            "mcp_serialize",
            format!("Failed to serialize tool output: {err}"),
        )
        .to_api_error();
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

impl crate::server::WorkbenchMcpServer {
    pub(crate) fn ok_res<T: Serialize>(
        &self,
        principal: &Principal,
        action: &str,
        kind: Option<ResourceKind>,
        id: Option<&str>,
        redacted: bool,
        payload: &T,
    ) -> Result<CallToolResult, ErrorData> {
        ok_structured(
            &self.services,
            principal,
            action,
            kind,
            id,
            redacted,
            payload,
        )
    }

    pub(crate) fn ok_meta<T: Serialize>(
        &self,
        principal: &Principal,
        action: &str,
        payload: &T,
    ) -> Result<CallToolResult, ErrorData> {
        self.ok_res(principal, action, None, None, false, payload)
    }

    pub(crate) fn err_res(
        &self,
        principal: &Principal,
        action: &str,
        kind: Option<ResourceKind>,
        id: Option<&str>,
        err: &ApiError,
    ) -> ErrorData {
        audit_and_map_err(&self.services, principal, action, kind, id, err)
    }

    pub(crate) fn err_meta(
        &self,
        principal: &Principal,
        action: &str,
        err: &ApiError,
    ) -> ErrorData {
        self.err_res(principal, action, None, None, err)
    }
}
