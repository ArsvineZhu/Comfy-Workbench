use thiserror::Error;
use workbench_assets::AssetError;
use workbench_auth::AuthError;
use workbench_compute::ComputeError;
use workbench_contracts::ApiError;
use workbench_models::ModelError;
use workbench_platform::error::DiagnosticError;
use workbench_platform::files::FileError;
use workbench_platform::jobs::JobError;
use workbench_platform::process::{ProcessError, RpcClientError};
use workbench_platform::store::StoreError;

#[derive(Debug, Error)]
pub enum VisionError {
    #[error("auth error: {0}")]
    Auth(#[from] AuthError),
    #[error("asset error: {0}")]
    Asset(#[from] AssetError),
    #[error("model error: {0}")]
    Model(#[from] ModelError),
    #[error("compute error: {0}")]
    Compute(#[from] ComputeError),
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("job error: {0}")]
    Job(#[from] JobError),
    #[error("file error: {0}")]
    File(#[from] FileError),
    #[error("worker rpc error: {0}")]
    Rpc(#[from] RpcClientError),
    #[error("worker process error: {0}")]
    Process(#[from] ProcessError),
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("required local vision model not installed: {0}")]
    ModelMissing(String),
    #[error("vision worker timed out: {0}")]
    Timeout(String),
    #[error("vision operation cancelled")]
    Cancelled,
    #[error("invalid argument: {0}")]
    InvalidInput(String),
    #[error("asset not found: {0}")]
    NotFound(String),
    #[error("{0}")]
    Internal(String),
}

impl VisionError {
    pub fn is_cancelled(&self) -> bool {
        matches!(self, Self::Cancelled)
            || matches!(self, Self::Compute(err) if err.is_cancelled())
            || matches!(self, Self::Rpc(err) if err.is_cancelled())
            || matches!(
                self,
                Self::Model(ModelError::Transfer(
                    workbench_platform::transfer::TransferError::Cancelled
                ))
            )
    }

    #[must_use]
    pub fn to_diagnostic_error(&self) -> DiagnosticError {
        match self {
            Self::Auth(e) => e.to_diagnostic_error(),
            Self::Asset(e) => e.to_diagnostic_error(),
            Self::Model(e) => e.to_diagnostic_error(),
            Self::Compute(e) => e.to_diagnostic_error(),
            Self::Job(e) => DiagnosticError::from(e).with_context("vision"),
            Self::NotFound(msg) | Self::ModelMissing(msg) => {
                DiagnosticError::not_found(msg.clone()).with_context("vision")
            }
            Self::InvalidInput(msg) => {
                DiagnosticError::bad_request(msg.clone()).with_context("vision")
            }
            Self::File(e) => DiagnosticError::from(e).with_context("vision"),
            Self::Timeout(msg) => {
                DiagnosticError::timeout("vision", "Vision worker timed out.", msg.clone())
            }
            Self::Cancelled => {
                DiagnosticError::cancelled("Vision job cancelled").with_context("vision")
            }
            Self::Rpc(e) => DiagnosticError::from(e).with_context("vision"),
            Self::Store(e) => DiagnosticError::from(e).with_context("vision"),
            Self::Process(e) => DiagnosticError::from(e).with_context("vision"),
            Self::Io(_) | Self::Json(_) | Self::Internal(_) => {
                DiagnosticError::internal("vision", self.to_string())
            }
        }
    }

    #[must_use]
    pub fn to_api_error(&self) -> ApiError {
        self.to_diagnostic_error().to_api_error()
    }
}
