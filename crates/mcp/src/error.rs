use rmcp::ErrorData;
use serde_json::{Map, Value};
use thiserror::Error;
use workbench_assets::AssetError;
use workbench_auth::AuthError;
use workbench_compute::ComputeError;
use workbench_contracts::{ApiError, ApiErrorDetails, ErrorCode};
use workbench_generation::GenerationError;
use workbench_models::ModelError;
use workbench_platform::jobs::JobError;
use workbench_training::TrainingError;
use workbench_vision::VisionError;
use workbench_workflows::WorkflowError;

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

pub(crate) fn api_error_from_auth(err: &AuthError) -> ApiError {
    err.to_api_error()
}

pub(crate) fn api_error_from_asset(err: &AssetError) -> ApiError {
    err.to_api_error()
}

pub(crate) fn api_error_from_model(err: &ModelError) -> ApiError {
    err.to_api_error()
}

pub(crate) fn api_error_from_generation(err: &GenerationError) -> ApiError {
    err.to_api_error()
}

pub(crate) fn api_error_from_compute(err: &ComputeError) -> ApiError {
    err.to_api_error()
}

pub(crate) fn api_error_from_workflow(err: &WorkflowError) -> ApiError {
    match err {
        WorkflowError::GrantRequired(details) => ApiError::grant_required(
            details,
            format!(
                "Explicit grant required for {:?} '{}'",
                details.resource_kind, details.resource_id
            ),
        ),
        WorkflowError::Forbidden(msg) => ApiError::new(ErrorCode::Forbidden, msg.clone()),
        WorkflowError::NotFound(msg) => ApiError::new(ErrorCode::NotFound, msg.clone()),
        WorkflowError::Conflict(msg) => ApiError::new(ErrorCode::Conflict, msg.clone()),
        WorkflowError::InvalidWorkflow(msg) | WorkflowError::Validation(msg) => {
            ApiError::new(ErrorCode::ValidationError, msg.clone())
        }
        WorkflowError::ModeError {
            code,
            field,
            message,
        } => ApiError::new(ErrorCode::ValidationError, message.clone()).with_details(
            ApiErrorDetails::WorkflowModeError {
                mode_error_code: code.clone(),
                field: (!field.is_empty()).then(|| field.clone()),
            },
        ),
        WorkflowError::Store(_) | WorkflowError::Io(_) | WorkflowError::Json(_) => {
            ApiError::new(ErrorCode::InternalError, err.to_string())
        }
    }
}

pub(crate) fn api_error_from_vision(err: &VisionError) -> ApiError {
    match err {
        VisionError::Auth(auth) => auth.to_api_error(),
        VisionError::Asset(asset) => asset.to_api_error(),
        VisionError::Model(model) => model.to_api_error(),
        VisionError::Compute(comp) => comp.to_api_error(),
        VisionError::NotFound(msg) => ApiError::new(ErrorCode::NotFound, msg.clone()),
        VisionError::InvalidInput(msg) | VisionError::ModelMissing(msg) => {
            ApiError::new(ErrorCode::BadRequest, msg.clone())
        }
        VisionError::Timeout(msg) => ApiError::new(ErrorCode::Timeout, msg.clone()).retryable(true),
        VisionError::Cancelled => ApiError::new(ErrorCode::Cancelled, "Vision operation cancelled"),
        VisionError::Job(job) => api_error_from_job(job),
        VisionError::Store(_)
        | VisionError::File(_)
        | VisionError::Rpc(_)
        | VisionError::Process(_)
        | VisionError::Io(_)
        | VisionError::Json(_)
        | VisionError::Internal(_) => ApiError::new(ErrorCode::InternalError, err.to_string()),
    }
}

pub(crate) fn api_error_from_training(err: &TrainingError) -> ApiError {
    match err {
        TrainingError::Auth(auth) => auth.to_api_error(),
        TrainingError::Asset(asset) => asset.to_api_error(),
        TrainingError::Compute(comp) => comp.to_api_error(),
        TrainingError::Job(job) => api_error_from_job(job),
        TrainingError::NotFound(msg) => ApiError::new(ErrorCode::NotFound, msg.clone()),
        TrainingError::Conflict(msg) => ApiError::new(ErrorCode::Conflict, msg.clone()),
        TrainingError::InvalidInput(msg) => ApiError::new(ErrorCode::BadRequest, msg.clone()),
        TrainingError::Cancelled => ApiError::new(ErrorCode::Cancelled, "Training cancelled"),
        TrainingError::Store(_)
        | TrainingError::File(_)
        | TrainingError::Io(_)
        | TrainingError::Image(_)
        | TrainingError::Json(_)
        | TrainingError::TomlDe(_)
        | TrainingError::TomlSer(_)
        | TrainingError::Internal(_) => ApiError::new(ErrorCode::InternalError, err.to_string()),
    }
}

pub(crate) fn api_error_from_job(err: &JobError) -> ApiError {
    match err {
        JobError::NotFound(msg) => ApiError::new(ErrorCode::NotFound, msg.clone()),
        JobError::InvalidPromptId { .. } => ApiError::new(ErrorCode::BadRequest, err.to_string()),
        JobError::InvalidTransition { .. } => ApiError::new(ErrorCode::Conflict, err.to_string()),
        JobError::Store(_) | JobError::Sqlite(_) | JobError::Json(_) | JobError::Poisoned => {
            ApiError::new(ErrorCode::InternalError, err.to_string())
        }
    }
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
