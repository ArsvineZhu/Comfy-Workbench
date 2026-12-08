use thiserror::Error;
use workbench_auth::AuthError;
use workbench_contracts::{ApiError, ErrorCode};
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
    pub fn to_api_error(&self) -> ApiError {
        match self {
            Self::Auth(err) => err.to_api_error(),
            Self::NotFound(msg) => ApiError::new(ErrorCode::NotFound, msg.clone()),
            Self::InvalidRequest(msg) => ApiError::new(ErrorCode::BadRequest, msg.clone()),
            Self::MissingSecret(_) => ApiError::new(ErrorCode::Unauthorized, self.to_string()),
            Self::Transfer(TransferError::Cancelled) => {
                ApiError::new(ErrorCode::Cancelled, "Model download cancelled")
            }
            Self::Transfer(err) => {
                ApiError::new(ErrorCode::UpstreamError, err.to_string()).retryable(true)
            }
            Self::Job(_) | Self::Store(_) | Self::Secret(_) | Self::Io(_) | Self::Json(_) => {
                ApiError::new(ErrorCode::InternalError, self.to_string())
            }
        }
    }
}
