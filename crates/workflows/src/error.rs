use thiserror::Error;
use workbench_auth::AuthError;
use workbench_contracts::{ApiError, ApiErrorDetails, ErrorCode};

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
}

impl WorkflowError {
    #[must_use]
    pub fn to_api_error(&self) -> ApiError {
        match self {
            Self::Auth(err) => err.to_api_error(),
            Self::Forbidden(msg) => ApiError::new(ErrorCode::Forbidden, msg.clone()),
            Self::NotFound(msg) => ApiError::new(ErrorCode::NotFound, msg.clone()),
            Self::Conflict(msg) => ApiError::new(ErrorCode::Conflict, msg.clone()),
            Self::Validation(msg) | Self::InvalidWorkflow(msg) => {
                ApiError::new(ErrorCode::ValidationError, msg.clone())
            }
            Self::ModeError {
                code,
                field,
                message,
            } => ApiError::new(ErrorCode::ValidationError, message.clone()).with_details(
                ApiErrorDetails::WorkflowModeError {
                    mode_error_code: code.clone(),
                    field: (!field.is_empty()).then_some(field.clone()),
                },
            ),
            Self::Store(_) | Self::Io(_) | Self::Json(_) => {
                ApiError::new(ErrorCode::InternalError, self.to_string())
            }
        }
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
