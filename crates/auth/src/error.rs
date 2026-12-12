use thiserror::Error;
use workbench_contracts::{ApiError, ErrorCode, GrantRequiredDetails};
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
    pub fn to_api_error(&self) -> ApiError {
        match self {
            Self::GrantRequired(details) => ApiError::grant_required(
                details,
                format!(
                    "Explicit grant required for {:?} '{}'",
                    details.resource_kind, details.resource_id
                ),
            ),
            Self::InvalidToken
            | Self::ExpiredToken
            | Self::RevokedToken
            | Self::InvalidSignature
            | Self::ExpiredSignature => ApiError::new(ErrorCode::Unauthorized, self.to_string()),
            Self::Forbidden(msg) => ApiError::new(ErrorCode::Forbidden, msg.clone()),
            Self::NotFound(msg) => ApiError::new(ErrorCode::NotFound, msg.clone()),
            Self::InvalidState(msg) => ApiError::new(ErrorCode::Conflict, msg.clone()),
            Self::InvalidInput(msg) => ApiError::new(ErrorCode::BadRequest, msg.clone()),
            Self::Store(_) | Self::Json(_) | Self::Crypto(_) => {
                ApiError::new(ErrorCode::InternalError, self.to_string())
            }
        }
    }
}
