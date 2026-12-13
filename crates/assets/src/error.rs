use thiserror::Error;
use workbench_auth::AuthError;
use workbench_contracts::{ApiError, MediaPolicy};
use workbench_platform::error::DiagnosticError;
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
    #[error("invalid media path: {0}")]
    InvalidMediaPath(String),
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
    #[must_use]
    pub fn to_diagnostic_error(&self) -> DiagnosticError {
        match self {
            Self::Auth(err) => err.to_diagnostic_error(),
            Self::NotFound(msg) => DiagnosticError::not_found(msg.clone()).with_context("assets"),
            Self::MediaRedacted { .. } => {
                DiagnosticError::forbidden("Media asset is redacted under active media policy.")
                    .with_context("assets")
            }
            Self::UnsupportedFormat | Self::Image(_) => {
                DiagnosticError::bad_request("Invalid or unsupported image format.")
                    .with_context("assets")
            }
            Self::InvalidMediaPath(_) => {
                DiagnosticError::bad_request("Invalid media path.").with_context("assets")
            }
            Self::File(err) => DiagnosticError::from(err).with_context("assets"),
            Self::Store(err) => DiagnosticError::from(err).with_context("assets"),
            Self::Io(_) | Self::Json(_) => DiagnosticError::internal("assets", self.to_string()),
        }
    }

    #[must_use]
    pub fn to_api_error(&self) -> ApiError {
        self.to_diagnostic_error().to_api_error()
    }
}
