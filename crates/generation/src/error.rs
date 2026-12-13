use thiserror::Error;
use workbench_assets::AssetError;
use workbench_auth::AuthError;
use workbench_contracts::{ApiError, ApiErrorDetails, ComfyNodeErrorDetail, ErrorCode};
use workbench_platform::error::DiagnosticError;
use workbench_platform::jobs::JobError;
use workbench_platform::network::NetworkError;
use workbench_platform::store::StoreError;
use workbench_workflows::WorkflowError;

#[derive(Debug, Error)]
pub enum GenerationError {
    #[error("auth error: {0}")]
    Auth(#[from] AuthError),
    #[error("asset error: {0}")]
    Asset(#[from] AssetError),
    #[error("workflow error: {0}")]
    Workflow(#[from] WorkflowError),
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("job error: {0}")]
    Job(#[from] JobError),
    #[error("network error: {0}")]
    Network(#[from] NetworkError),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid loopback ComfyUI url '{0}': {1}")]
    InvalidInstanceUrl(String, &'static str),
    #[error("ComfyUI offline or unreachable: {0}")]
    ComfyOffline(String),
    #[error("ComfyUI execution error: {0}")]
    ComfyExecution(String),
    #[error("ComfyUI validation error: {message}")]
    ComfyNodeErrors {
        message: String,
        node_errors: Vec<ComfyNodeErrorDetail>,
    },
    #[error("not found: {0}")]
    NotFound(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("invalid request: {0}")]
    InvalidRequest(String),
    #[error("generation cancelled")]
    Cancelled,
}

impl GenerationError {
    #[must_use]
    pub fn to_diagnostic_error(&self) -> DiagnosticError {
        match self {
            Self::Auth(err) => err.to_diagnostic_error(),
            Self::Asset(err) => err.to_diagnostic_error(),
            Self::Workflow(err) => err.to_diagnostic_error(),
            Self::NotFound(msg) => {
                DiagnosticError::not_found(msg.clone()).with_context("generation")
            }
            Self::Conflict(msg) => {
                DiagnosticError::conflict(msg.clone()).with_context("generation")
            }
            Self::InvalidInstanceUrl(_, _) | Self::InvalidRequest(_) => {
                DiagnosticError::bad_request(self.to_string()).with_context("generation")
            }
            Self::ComfyOffline(_) => DiagnosticError::upstream(
                "generation::comfy",
                "ComfyUI instance is offline or unreachable.",
                self.to_string(),
            ),
            Self::ComfyExecution(_) => DiagnosticError::upstream(
                "generation::comfy",
                "ComfyUI execution failed.",
                self.to_string(),
            )
            .with_retryable(false),
            Self::ComfyNodeErrors {
                message,
                node_errors,
            } => DiagnosticError::bad_request(message.clone())
                .with_context("generation::comfy")
                .with_details(ApiErrorDetails::ComfyNodeErrors {
                    node_errors: node_errors.clone(),
                }),
            Self::Cancelled => {
                DiagnosticError::cancelled("Generation cancelled").with_context("generation")
            }
            Self::Network(err) => DiagnosticError::from(err).with_context("generation"),
            Self::Store(err) => DiagnosticError::from(err).with_context("generation"),
            Self::Job(err) => DiagnosticError::from(err).with_context("generation"),
            Self::Json(_) | Self::Io(_) => {
                DiagnosticError::internal("generation", self.to_string())
            }
        }
    }

    #[must_use]
    pub fn to_api_error(&self) -> ApiError {
        let _ = ErrorCode::BadRequest;
        self.to_diagnostic_error().to_api_error()
    }
}

pub(crate) fn parse_comfy_node_errors(
    raw: Option<&serde_json::Value>,
) -> Vec<ComfyNodeErrorDetail> {
    let Some(obj) = raw.and_then(serde_json::Value::as_object) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (node_id, entry) in obj {
        let class_type = entry
            .get("class_type")
            .and_then(serde_json::Value::as_str)
            .map(ToOwned::to_owned);
        if let Some(errors) = entry.get("errors").and_then(serde_json::Value::as_array)
            && !errors.is_empty()
        {
            for err in errors {
                let message = err
                    .get("message")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("Node validation failed")
                    .to_owned();
                let details = err
                    .get("details")
                    .and_then(serde_json::Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                out.push(ComfyNodeErrorDetail {
                    node_id: node_id.clone(),
                    class_type: class_type.clone(),
                    message,
                    details,
                });
            }
        } else {
            out.push(ComfyNodeErrorDetail {
                node_id: node_id.clone(),
                class_type,
                message: entry.to_string(),
                details: None,
            });
        }
    }
    out
}
