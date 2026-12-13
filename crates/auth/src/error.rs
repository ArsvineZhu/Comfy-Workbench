use thiserror::Error;
use workbench_contracts::{ApiError, ErrorCode, GrantRequiredDetails};
use workbench_platform::error::DiagnosticError;
use workbench_platform::store::StoreError;

#[derive(Debug, Error)]
pub enum AuthError {
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid bearer token")]
    InvalidToken,
    #[error("bearer token has expired")]
    ExpiredToken,
    #[error("bearer token has been revoked")]
    RevokedToken,
    #[error("resource grant required: {0:?}")]
    GrantRequired(GrantRequiredDetails),
    #[error("forbidden: {0}")]
    Forbidden(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("invalid transition: {0}")]
    InvalidState(String),
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("invalid media url signature")]
    InvalidSignature,
    #[error("signed media url has expired")]
    ExpiredSignature,
    #[error("crypto error: {0}")]
    Crypto(String),
}

impl AuthError {
    #[must_use]
    pub fn to_diagnostic_error(&self) -> DiagnosticError {
        match self {
            Self::GrantRequired(details) => DiagnosticError::grant_required(
                details.clone(),
                format!(
                    "Explicit grant required for {:?} '{}'",
                    details.resource_kind, details.resource_id
                ),
            )
            .with_context("auth"),
            Self::InvalidToken
            | Self::ExpiredToken
            | Self::RevokedToken
            | Self::InvalidSignature
            | Self::ExpiredSignature => {
                DiagnosticError::new(ErrorCode::Unauthorized, self.to_string(), self.to_string())
                    .with_context("auth")
            }
            Self::Forbidden(msg) => DiagnosticError::forbidden(msg.clone()).with_context("auth"),
            Self::NotFound(msg) => DiagnosticError::not_found(msg.clone()).with_context("auth"),
            Self::InvalidState(msg) => DiagnosticError::conflict(msg.clone()).with_context("auth"),
            Self::InvalidInput(msg) => {
                DiagnosticError::bad_request(msg.clone()).with_context("auth")
            }
            Self::Store(err) => DiagnosticError::from(err).with_context("auth"),
            Self::Json(_) | Self::Crypto(_) => DiagnosticError::internal("auth", self.to_string()),
        }
    }

    #[must_use]
    pub fn to_api_error(&self) -> ApiError {
        self.to_diagnostic_error().to_api_error()
    }
}
