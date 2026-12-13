use thiserror::Error;
use workbench_auth::AuthError;
use workbench_contracts::{ApiError, ApiErrorDetails};
use workbench_platform::error::DiagnosticError;

#[derive(Debug, Error)]
pub enum WorkflowError {
    #[error("auth error: {0}")]
    Auth(#[from] AuthError),
    #[error("invalid workflow: {0}")]
    InvalidWorkflow(String),
    #[error("workflow mode error ({code}) at {field}: {message}")]
    ModeError {
        code: String,
        field: String,
        message: String,
    },
    #[error("validation error: {0}")]
    Validation(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("forbidden: {0}")]
    Forbidden(String),
    #[error("store error: {0}")]
    Store(#[from] workbench_platform::store::StoreError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("internal workflow error: {0}")]
    Internal(String),
}

impl WorkflowError {
    #[must_use]
    pub fn to_diagnostic_error(&self) -> DiagnosticError {
        match self {
            Self::Auth(err) => err.to_diagnostic_error(),
            Self::Forbidden(msg) => {
                DiagnosticError::forbidden(msg.clone()).with_context("workflows")
            }
            Self::NotFound(msg) => {
                DiagnosticError::not_found(msg.clone()).with_context("workflows")
            }
            Self::Conflict(msg) => DiagnosticError::conflict(msg.clone()).with_context("workflows"),
            Self::Validation(msg) | Self::InvalidWorkflow(msg) => {
                DiagnosticError::validation(msg.clone()).with_context("workflows")
            }
            Self::ModeError {
                code,
                field,
                message,
            } => DiagnosticError::validation(message.clone())
                .with_context("workflows::modes")
                .with_details(ApiErrorDetails::WorkflowModeError {
                    mode_error_code: code.clone(),
                    field: (!field.is_empty()).then_some(field.clone()),
                }),
            Self::Store(err) => DiagnosticError::from(err).with_context("workflows"),
            Self::Io(_) | Self::Json(_) | Self::Internal(_) => {
                DiagnosticError::internal("workflows", self.to_string())
            }
        }
    }

    #[must_use]
    pub fn to_api_error(&self) -> ApiError {
        self.to_diagnostic_error().to_api_error()
    }

    pub fn mode_invalid(field: impl Into<String>, message: impl Into<String>) -> Self {
        Self::ModeError {
            code: "WORKFLOW_MODE_INVALID".to_owned(),
            field: field.into(),
            message: message.into(),
        }
    }

    pub fn mode_input_missing(field: impl Into<String>, message: impl Into<String>) -> Self {
        Self::ModeError {
            code: "WORKFLOW_MODE_INPUT_MISSING".to_owned(),
            field: field.into(),
            message: message.into(),
        }
    }
}
