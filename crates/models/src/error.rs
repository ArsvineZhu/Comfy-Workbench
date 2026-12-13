use thiserror::Error;
use workbench_auth::AuthError;
use workbench_contracts::{ApiError, ErrorCode};
use workbench_platform::error::DiagnosticError;
use workbench_platform::jobs::JobError;
use workbench_platform::secrets::SecretError;
use workbench_platform::store::StoreError;
use workbench_platform::transfer::TransferError;

#[derive(Debug, Error)]
pub enum ModelError {
    #[error("auth error: {0}")]
    Auth(#[from] AuthError),
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("job error: {0}")]
    Job(#[from] JobError),
    #[error("transfer error: {0}")]
    Transfer(#[from] TransferError),
    #[error("secret store error: {0}")]
    Secret(#[from] SecretError),
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("model not found in manifest: {0}")]
    NotFound(String),
    #[error("missing required credential '{0}' for model download")]
    MissingSecret(&'static str),
    #[error("invalid model request: {0}")]
    InvalidRequest(String),
}

impl ModelError {
    #[must_use]
    pub fn to_diagnostic_error(&self) -> DiagnosticError {
        match self {
            Self::Auth(err) => err.to_diagnostic_error(),
            Self::NotFound(msg) => DiagnosticError::not_found(msg.clone()).with_context("models"),
            Self::InvalidRequest(msg) => {
                DiagnosticError::bad_request(msg.clone()).with_context("models")
            }
            Self::MissingSecret(key) => DiagnosticError::new(
                ErrorCode::Unauthorized,
                format!("Required credential '{key}' is not configured."),
                self.to_string(),
            )
            .with_context("models"),
            Self::Transfer(err) => DiagnosticError::from(err).with_context("models"),
            Self::Job(err) => DiagnosticError::from(err).with_context("models"),
            Self::Store(err) => DiagnosticError::from(err).with_context("models"),
            Self::Secret(err) => DiagnosticError::from(err).with_context("models"),
            Self::Io(_) | Self::Json(_) => DiagnosticError::internal("models", self.to_string()),
        }
    }

    #[must_use]
    pub fn to_api_error(&self) -> ApiError {
        self.to_diagnostic_error().to_api_error()
    }
}
