use rmcp::ErrorData;
use serde_json::{Map, Value};
use thiserror::Error;
use workbench_auth::AuthError;
use workbench_contracts::{ApiError, ApiErrorDetails, ErrorCode};
use workbench_platform::telemetry::current_trace_id;

#[derive(Debug, Error)]
pub enum McpError {
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("mcp service error: {0}")]
    Serve(String),
    #[error("auth error: {0}")]
    Auth(#[from] AuthError),
    #[error("{0}")]
    Internal(String),
}

/// Converts a canonical `ApiError` into a structured `rmcp::ErrorData`.
///
/// For `GRANT_REQUIRED`, both canonical `ApiError` fields (`code`, `message`,
/// `retryable`, `details`) and flattened top-level `resourceKind`, `resourceId`,
/// and `suggestedAccess` are included inside `data` so MCP clients can inspect
/// either shape deterministically.
pub(crate) fn api_error_to_mcp_error(err: &ApiError) -> ErrorData {
    let mut data_map = if let Ok(Value::Object(map)) = serde_json::to_value(err) {
        map
    } else {
        let mut fallback = Map::new();
        fallback.insert(
            "code".to_owned(),
            Value::String("INTERNAL_ERROR".to_owned()),
        );
        fallback.insert("message".to_owned(), Value::String(err.message.clone()));
        fallback.insert("retryable".to_owned(), Value::Bool(err.retryable));
        fallback
    };

    if !data_map.contains_key("traceId")
        && let Some(tid) = current_trace_id()
    {
        data_map.insert("traceId".to_owned(), Value::String(tid));
    }

    if err.code == ErrorCode::GrantRequired
        && let Some(ApiErrorDetails::GrantRequired(details)) = err.details.as_ref()
    {
        if let Ok(rk) = serde_json::to_value(details.resource_kind) {
            data_map.insert("resourceKind".to_owned(), rk);
        }
        data_map.insert(
            "resourceId".to_owned(),
            Value::String(details.resource_id.clone()),
        );
        if let Ok(access) = serde_json::to_value(details.suggested_access) {
            data_map.insert("suggestedAccess".to_owned(), access);
        }
    }

    let data = Some(Value::Object(data_map));
    match err.code {
        ErrorCode::GrantRequired
        | ErrorCode::Unauthorized
        | ErrorCode::Forbidden
        | ErrorCode::NotFound
        | ErrorCode::Conflict
        | ErrorCode::ValidationError
        | ErrorCode::BadRequest => ErrorData::invalid_params(err.message.clone(), data),
        ErrorCode::RateLimited
        | ErrorCode::UpstreamError
        | ErrorCode::Timeout
        | ErrorCode::Cancelled
        | ErrorCode::InternalError => ErrorData::internal_error(err.message.clone(), data),
    }
}
