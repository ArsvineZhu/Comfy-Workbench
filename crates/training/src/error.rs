use thiserror::Error;
use workbench_assets::AssetError;
use workbench_auth::AuthError;
use workbench_compute::ComputeError;
use workbench_platform::files::FileError;
use workbench_platform::jobs::JobError;
use workbench_platform::store::StoreError;

#[derive(Debug, Error)]
pub enum TrainingError {
    #[error("invalid argument: {0}")]
    InvalidInput(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("auth error: {0}")]
    Auth(#[from] AuthError),
    #[error("asset error: {0}")]
    Asset(#[from] AssetError),
    #[error("compute error: {0}")]
    Compute(#[from] ComputeError),
    #[error("job error: {0}")]
    Job(#[from] JobError),
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("file error: {0}")]
    File(#[from] FileError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("image error: {0}")]
    Image(#[from] image::ImageError),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("toml decode error: {0}")]
    TomlDe(#[from] toml::de::Error),
    #[error("toml encode error: {0}")]
    TomlSer(#[from] toml::ser::Error),
    #[error("cancelled")]
    Cancelled,
    #[error("{0}")]
    Internal(String),
}

impl TrainingError {
    pub fn is_cancelled(&self) -> bool {
        matches!(self, Self::Cancelled) || matches!(self, Self::Compute(err) if err.is_cancelled())
    }
}
