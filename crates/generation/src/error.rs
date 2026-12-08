use thiserror::Error;
use workbench_assets::AssetError;
use workbench_auth::AuthError;
use workbench_contracts::{ApiError, ErrorCode};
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
    #[error("invalid loopback ComfyUI url '{0}': {1}")]
    InvalidInstanceUrl(String, &'static str),
    #[error("ComfyUI offline or unreachable: {0}")]
    ComfyOffline(String),
    #[error("ComfyUI execution error: {0}")]
    ComfyExecution(String),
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
    pub fn to_api_error(&self) -> ApiError {
        match self {
            Self::Auth(err) => err.to_api_error(),
            Self::Asset(err) => err.to_api_error(),
            Self::NotFound(msg) => ApiError::new(ErrorCode::NotFound, msg.clone()),
            Self::Conflict(msg) => ApiError::new(ErrorCode::Conflict, msg.clone()),
            Self::InvalidInstanceUrl(_, _) | Self::InvalidRequest(_) | Self::Workflow(_) => {
                ApiError::new(ErrorCode::BadRequest, self.to_string())
            }
            Self::ComfyOffline(msg) => {
                ApiError::new(ErrorCode::UpstreamError, msg.clone()).retryable(true)
            }
            Self::ComfyExecution(msg) => ApiError::new(ErrorCode::UpstreamError, msg.clone()),
            Self::Cancelled => ApiError::new(ErrorCode::Cancelled, "Generation cancelled"),
            Self::Network(err) => ApiError::new(ErrorCode::UpstreamError, err.to_string())
                .retryable(err.is_retryable()),
            Self::Store(_) | Self::Job(_) | Self::Json(_) => {
                ApiError::new(ErrorCode::InternalError, self.to_string())
            }
        }
    }
}
