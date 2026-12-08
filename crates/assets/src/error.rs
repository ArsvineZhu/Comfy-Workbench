use thiserror::Error;
use workbench_auth::AuthError;
use workbench_contracts::{ApiError, ErrorCode, MediaPolicy};
use workbench_platform::files::FileError;
use workbench_platform::store::StoreError;

#[derive(Debug, Error)]
pub enum AssetError {
    #[error("auth error: {0}")]
    Auth(#[from] AuthError),
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("file error: {0}")]
    File(#[from] FileError),
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("image decode/encode error: {0}")]
    Image(String),
    #[error("unsupported image format")]
    UnsupportedFormat,
    #[error("asset not found: {0}")]
    NotFound(String),
    #[error("media bytes redacted for {sha256} under policy {policy:?} (is_nsfw={is_nsfw})")]
    MediaRedacted {
        sha256: String,
        policy: MediaPolicy,
        is_nsfw: bool,
    },
}

impl AssetError {
    pub fn to_api_error(&self) -> ApiError {
        match self {
            Self::Auth(err) => err.to_api_error(),
            Self::NotFound(msg) => ApiError::new(ErrorCode::NotFound, msg.clone()),
            Self::MediaRedacted { .. } => ApiError::new(ErrorCode::Forbidden, self.to_string()),
            Self::UnsupportedFormat | Self::Image(_) | Self::File(_) => {
                ApiError::new(ErrorCode::BadRequest, self.to_string())
            }
            Self::Store(_) | Self::Io(_) | Self::Json(_) => {
                ApiError::new(ErrorCode::InternalError, self.to_string())
            }
        }
    }
}
