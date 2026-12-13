use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use thiserror::Error;

const EMBEDDED_MANIFEST_TOML: &str = include_str!("../../../../manifest.toml");
static EMBEDDED_MANIFEST_CACHE: OnceLock<Result<Manifest, String>> = OnceLock::new();

#[derive(Debug, Error)]
pub enum ManifestError {
    #[error("failed to read manifest at {path}: {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("failed to parse manifest TOML: {0}")]
    Parse(#[from] toml::de::Error),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoConfig {
    pub github: String,
    pub release_tag: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeConfig {
    pub python_version: String,
    pub torch_packages: Vec<String>,
    #[serde(default)]
    pub cuda_minimum_drivers: BTreeMap<String, BTreeMap<String, String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VisionModelSpec {
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub path: String,
    pub url: String,
    #[serde(default)]
    pub size_bytes: Option<u64>,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub license: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalDefaults {
    pub mode: String,
    pub runtime_dir: String,
    pub backend: String,
    pub listen: String,
    pub port: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ComfyUiPin {
    pub repo: String,
    pub commit: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomNodeSpec {
    pub name: String,
    pub repo: String,
    pub commit: String,
    #[serde(default)]
    pub recursive: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalCustomNodesConfig {
    #[serde(default)]
    pub bundled: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DependenciesConfig {
    #[serde(default)]
    pub node_pip_deps: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BundledNodeSyncSpec {
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    pub dirs: Vec<String>,
    #[serde(default)]
    pub exclude_globs: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncConfig {
    #[serde(default)]
    pub workflows: Vec<String>,
    #[serde(default)]
    pub bundled_nodes: BTreeMap<String, BundledNodeSyncSpec>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct VerifyConfig {
    #[serde(default)]
    pub required_nodes: Vec<String>,
    #[serde(default)]
    pub workflows: Vec<String>,
    #[serde(default)]
    pub required_models: BTreeMap<String, Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ColabDefaults {
    pub gpu: String,
    pub session: String,
    pub local_port: u16,
    pub remote_port: u16,
    pub drive_root: String,
    pub remote_comfy_root: String,
    pub remote_nvme_models: String,
    pub ssh_key_path: String,
    pub ssh_connect_timeout: u64,
    pub ssh_startup_timeout: u64,
    pub stage_profile: String,
    pub stage_source: String,
    pub ephemeral_output: bool,
    pub pin_commits: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelProfileSpec {
    #[serde(default)]
    pub groups: Vec<String>,
    #[serde(default)]
    pub include: Vec<String>,
    #[serde(default)]
    pub exclude: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelSpec {
    pub id: String,
    pub dest: String,
    pub save_as: String,
    pub source: String,
    #[serde(default = "default_model_group")]
    pub group: String,
    #[serde(default)]
    pub stage_tier: Option<String>,
    pub bytes: u64,
    pub sha256: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub release_asset: String,
}

fn default_model_group() -> String {
    "core".to_owned()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Manifest {
    pub repo: RepoConfig,
    pub runtime: RuntimeConfig,
    #[serde(default)]
    pub vision_models: BTreeMap<String, VisionModelSpec>,
    pub local_defaults: LocalDefaults,
    pub comfyui: ComfyUiPin,
    #[serde(default)]
    pub custom_nodes: Vec<CustomNodeSpec>,
    #[serde(default)]
    pub local_custom_nodes: LocalCustomNodesConfig,
    #[serde(default)]
    pub dependencies: DependenciesConfig,
    #[serde(default)]
    pub sync: SyncConfig,
    #[serde(default)]
    pub verify: VerifyConfig,
    pub colab_defaults: ColabDefaults,
    #[serde(default)]
    pub profiles: BTreeMap<String, ModelProfileSpec>,
    #[serde(default)]
    pub models: Vec<ModelSpec>,
}

impl Manifest {
    pub fn from_file(path: impl AsRef<Path>) -> Result<Self, ManifestError> {
        let path_ref = path.as_ref();
        let raw = fs::read_to_string(path_ref).map_err(|source| ManifestError::Io {
            path: path_ref.display().to_string(),
            source,
        })?;
        Self::from_str_toml(&raw)
    }

    pub fn from_str_toml(raw: &str) -> Result<Self, ManifestError> {
        let mut parsed: Self = toml::from_str(raw)?;
        for (id, spec) in &mut parsed.vision_models {
            if spec.id.is_empty() {
                spec.id.clone_from(id);
            }
            if let Some(sha) = &mut spec.sha256 {
                *sha = sha.to_ascii_lowercase();
            }
        }
        for model in &mut parsed.models {
            model.sha256 = model.sha256.to_ascii_lowercase();
        }
        Ok(parsed)
    }

    /// Returns a clone of the workspace-embedded `manifest.toml` (parsed once and cached).
    pub fn embedded_default() -> Result<Self, ManifestError> {
        let cached = EMBEDDED_MANIFEST_CACHE
            .get_or_init(|| Self::from_str_toml(EMBEDDED_MANIFEST_TOML).map_err(|e| e.to_string()));
        match cached {
            Ok(manifest) => Ok(manifest.clone()),
            Err(_) => Self::from_str_toml(EMBEDDED_MANIFEST_TOML),
        }
    }

    /// Returns all vision models declared in `[vision_models.*]` in `manifest.toml`.
    pub fn all_vision_models(&self) -> BTreeMap<String, VisionModelSpec> {
        self.vision_models.clone()
    }
}
