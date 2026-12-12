//! Composition root assembling platform infrastructure and domain services into `AppServices`.

mod builders;
mod compute_ops;
mod intelligence;
pub mod job_access;
pub mod jobs_dispatch;
mod jobs_vision;
mod lifecycle;
pub mod settings;
pub mod studio_media;
mod studio_media_helpers;
mod workflow_catalog;

use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use thiserror::Error;
use tokio_util::sync::CancellationToken;
use workbench_assets::AssetService;
use workbench_auth::{AuthError, AuthService, MediaUrlSigner};
use workbench_compute::{ColabProvider, ComputeService, SshTunnelManager};
use workbench_contracts::{ApiError, ErrorCode};
use workbench_dictionary::{DictionaryError, DictionaryIndex};
use workbench_generation::GenerationService;
use workbench_models::ModelService;
use workbench_platform::config::{Manifest, local::LocalConfigError, manifest::ManifestError};
use workbench_platform::events::EventBus;
use workbench_platform::jobs::JobScheduler;
use workbench_platform::network::{NetworkError, NetworkHub};
use workbench_platform::secrets::SecretStore;
use workbench_platform::store::{StoreError, StudioStore};
use workbench_platform::transfer::TransferEngine;
use workbench_training::{ColabTrainingRunner, TrainingService};
use workbench_vision::{NsfwScanQueue, VisionService, VisionWorkerPool};
use workbench_workflows::WorkflowDocumentStore;

pub use job_access::{require_meta_read, require_owner};
pub use jobs_dispatch::JobDispatcher;
pub use settings::SettingsService;
pub use studio_media::ListStudioMediaParams;
pub use workbench_platform::config::{
    LocalOverrides, find_repo_root, read_runtime_file, resolve_data_dir,
};

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("auth error: {0}")]
    Auth(#[from] AuthError),
    #[error("network error: {0}")]
    Network(#[from] NetworkError),
    #[error("manifest error: {0}")]
    Manifest(#[from] ManifestError),
    #[error("local config error: {0}")]
    LocalConfig(#[from] LocalConfigError),
    #[error("dictionary error: {0}")]
    Dictionary(#[from] DictionaryError),
    #[error("validation error: {0}")]
    Validation(String),
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Internal(String),
}

impl CoreError {
    pub fn to_api_error(&self) -> ApiError {
        match self {
            Self::Auth(err) => err.to_api_error(),
            Self::Validation(msg) => ApiError::new(ErrorCode::ValidationError, msg.clone()),
            Self::Network(err) => ApiError::new(ErrorCode::UpstreamError, err.to_string())
                .retryable(err.is_retryable()),
            Self::Store(_)
            | Self::Manifest(_)
            | Self::LocalConfig(_)
            | Self::Dictionary(_)
            | Self::Io(_)
            | Self::Internal(_) => ApiError::new(ErrorCode::InternalError, self.to_string()),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct CoreBootstrapConfig {
    pub data_dir: PathBuf,
    pub repo_root: Option<PathBuf>,
    pub manifest_path: Option<PathBuf>,
    pub local_config_path: Option<PathBuf>,
    pub python_executable: Option<PathBuf>,
    pub in_memory_db: bool,
    pub ephemeral_secrets: bool,
}

#[derive(Clone)]
pub struct AppServices {
    pub data_dir: PathBuf,
    pub repo_root: Option<PathBuf>,
    pub manifest: Manifest,
    pub local_overrides: LocalOverrides,
    pub store: StudioStore,
    pub secrets: Arc<dyn SecretStore>,
    pub network: NetworkHub,
    pub transfer: TransferEngine,
    pub events: EventBus,
    pub jobs: JobScheduler,
    pub auth: AuthService,
    pub signer: MediaUrlSigner,
    pub shutdown_token: CancellationToken,
    pub dictionary: Arc<RwLock<DictionaryIndex>>,
    pub assets: AssetService,
    pub models: ModelService,
    pub workflows: WorkflowDocumentStore,
    pub generation: GenerationService,
    pub compute: ComputeService,
    pub vision: VisionService,
    pub nsfw_queue: NsfwScanQueue,
    pub training: TrainingService,
    pub training_runner: ColabTrainingRunner,
    pub settings: SettingsService,
    pub dispatcher: JobDispatcher,
    pub(crate) vision_pool: Arc<VisionWorkerPool>,
    pub(crate) colab_provider: ColabProvider,
    pub(crate) tunnel_manager: SshTunnelManager,
}
