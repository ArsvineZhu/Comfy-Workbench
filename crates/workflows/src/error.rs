use thiserror::Error;
use workbench_contracts::GrantRequiredDetails;

#[derive(Debug, Error)]
pub enum WorkflowError {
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
    #[error("grant required for {0:?}")]
    GrantRequired(Box<GrantRequiredDetails>),
    #[error("store error: {0}")]
    Store(#[from] workbench_platform::store::StoreError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

impl WorkflowError {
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
