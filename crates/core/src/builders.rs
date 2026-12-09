use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use workbench_auth::{AuthService, MediaUrlSigner};
use workbench_compute::{
    ColabProvider, ColabRuntimeContext, ColabWorkerConfig, ComputeService, ExternalComfyProvider,
    LocalComfyConfig, LocalProvider, SshTunnelManager,
};
use workbench_dictionary::{
    DictionaryIndex, DictionarySnapshot, SNAPSHOT_FORMAT_VERSION, load_custom_tags,
    load_snapshot_file,
};
use workbench_models::ModelService;
use workbench_platform::config::{LocalOverrides, Manifest, find_repo_root, resolve_data_dir};
use workbench_platform::events::EventBus;
use workbench_platform::jobs::JobScheduler;
use workbench_platform::network::NetworkHub;
use workbench_platform::process::{ProcessOwnership, ProcessSupervisor, SpawnConfig};
use workbench_platform::secrets::{KeyringSecretStore, MemorySecretStore, SecretStore};
use workbench_platform::store::StudioStore;
use workbench_platform::transfer::TransferEngine;
use workbench_vision::{VisionWorkerConfig, VisionWorkerPool};

use crate::{CoreBootstrapConfig, CoreError};

const EMBEDDED_MANIFEST_TOML: &str = include_str!("../../../manifest.toml");
const EVENT_BUS_CAPACITY: usize = 512;

pub(crate) struct BootstrapEnv {
    pub data_dir: PathBuf,
    pub repo_root: Option<PathBuf>,
    pub manifest: Manifest,
    pub local_overrides: LocalOverrides,
}

pub(crate) struct PlatformInfra {
    pub store: StudioStore,
    pub secrets: Arc<dyn SecretStore>,
    pub network: NetworkHub,
    pub transfer: TransferEngine,
    pub process: ProcessSupervisor,
    pub events: EventBus,
    pub jobs: JobScheduler,
    pub auth: AuthService,
    pub signer: MediaUrlSigner,
}

pub(crate) fn resolve_bootstrap_env(
    config: &CoreBootstrapConfig,
) -> Result<BootstrapEnv, CoreError> {
    let repo_root = resolve_repo_root(config);
    let manifest = load_manifest(config, repo_root.as_deref())?;
    let (local_overrides, local_toml_path) = load_local_overrides(config, repo_root.as_deref())?;
    let data_dir = resolve_effective_data_dir(
        config,
        &local_overrides,
        local_toml_path.as_deref(),
        repo_root.as_deref(),
    );
    if !data_dir.as_os_str().is_empty() {
        fs::create_dir_all(&data_dir)?;
    }
    Ok(BootstrapEnv {
        data_dir,
        repo_root,
        manifest,
        local_overrides,
    })
}

pub(crate) fn build_platform_infra(
    env: &BootstrapEnv,
    in_memory_db: bool,
    ephemeral_secrets: bool,
) -> Result<PlatformInfra, CoreError> {
    let store = if in_memory_db {
        StudioStore::open_in_memory()?
    } else {
        StudioStore::open(env.data_dir.join("studio.sqlite3"))?
    };
    let secrets: Arc<dyn SecretStore> = if in_memory_db || ephemeral_secrets {
        Arc::new(MemorySecretStore::new())
    } else {
        Arc::new(KeyringSecretStore::default_workbench())
    };
    let network = NetworkHub::new()?;
    let transfer = TransferEngine::new(network.clone());
    let process = ProcessSupervisor::new();
    let events = EventBus::new(EVENT_BUS_CAPACITY);
    let jobs = JobScheduler::new(store.clone(), events.clone());
    let auth = AuthService::new(store.clone(), events.clone());
    let signer = MediaUrlSigner::new_random()?;
    Ok(PlatformInfra {
        store,
        secrets,
        network,
        transfer,
        process,
        events,
        jobs,
        auth,
        signer,
    })
}

pub(crate) fn build_model_service(env: &BootstrapEnv, infra: &PlatformInfra) -> ModelService {
    let models_root = env
        .local_overrides
        .local
        .models_root
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map_or_else(|| env.data_dir.join("models"), PathBuf::from);
    let vision_models_root = env.data_dir.join("vision_models");
    let mut external_roots = Vec::new();
    if let Some(comfy_root) = env
        .local_overrides
        .local
        .comfy_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let comfy_models = PathBuf::from(comfy_root).join("models");
        if comfy_models != models_root {
            external_roots.push(comfy_models);
        }
    }
    let service = ModelService::new(
        env.manifest.clone(),
        models_root,
        vision_models_root,
        infra.store.clone(),
        infra.jobs.clone(),
        infra.transfer.clone(),
        Arc::clone(&infra.secrets),
    )
    .with_hf_endpoint(env.local_overrides.models.hf_endpoint.clone());
    if external_roots.is_empty() {
        service
    } else {
        service.with_external_roots(external_roots)
    }
}

pub(crate) fn build_compute_stack(
    env: &BootstrapEnv,
    infra: &PlatformInfra,
    comfy_python: &Path,
    worker_python: &Path,
) -> (ComputeService, ColabProvider, SshTunnelManager) {
    let local_provider = build_local_provider(
        &env.manifest,
        &env.local_overrides,
        comfy_python,
        infra.network.clone(),
    );
    let tunnel_manager = std::env::var("COMFY_WORKBENCH_SSH_EXE")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .map_or_else(SshTunnelManager::default, SshTunnelManager::new);
    let colab_provider = build_colab_provider(
        worker_python,
        env.repo_root.as_deref(),
        infra.network.clone(),
        tunnel_manager.clone(),
    );
    let external_provider = ExternalComfyProvider::new(Vec::new(), infra.network.clone());
    let compute = ComputeService::new(
        infra.store.clone(),
        infra.events.clone(),
        infra.jobs.clone(),
        local_provider,
        colab_provider.clone(),
        external_provider,
        tunnel_manager.clone(),
    )
    .with_runtime_context(ColabRuntimeContext {
        manifest: env.manifest.clone(),
        local_overrides: env.local_overrides.clone(),
        repo_root: env.repo_root.clone(),
        secrets: Arc::clone(&infra.secrets),
    });
    (compute, colab_provider, tunnel_manager)
}

fn configured_local_python(overrides: &LocalOverrides) -> Option<PathBuf> {
    overrides
        .local
        .python_exe
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

fn find_bundled_or_venv_python(repo_root: Option<&Path>) -> Option<PathBuf> {
    let root = repo_root?;
    let candidates = if cfg!(windows) {
        [
            root.join("runtime").join("python").join("python.exe"),
            root.join(".venv").join("Scripts").join("python.exe"),
            root.join("python")
                .join(".venv")
                .join("Scripts")
                .join("python.exe"),
        ]
    } else {
        [
            root.join("runtime")
                .join("python")
                .join("bin")
                .join("python"),
            root.join(".venv").join("bin").join("python"),
            root.join("python").join(".venv").join("bin").join("python"),
        ]
    };
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .map(shorten_windows_junction)
}

/// Resolve Python interpreter for local ComfyUI (`local.python_exe` takes precedence over repo venv).
pub(crate) fn resolve_comfy_python_exe(
    config: &CoreBootstrapConfig,
    overrides: &LocalOverrides,
    repo_root: Option<&Path>,
) -> PathBuf {
    let env_python = std::env::var("COMFY_WORKBENCH_PYTHON").ok();
    resolve_comfy_python_exe_with(config, overrides, repo_root, env_python.as_deref())
}

pub(crate) fn resolve_comfy_python_exe_with(
    config: &CoreBootstrapConfig,
    overrides: &LocalOverrides,
    repo_root: Option<&Path>,
    env_python: Option<&str>,
) -> PathBuf {
    if let Some(exe) = &config.python_executable {
        return exe.clone();
    }
    if let Some(raw) = env_python.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(raw);
    }
    configured_local_python(overrides)
        .or_else(|| find_bundled_or_venv_python(repo_root))
        .unwrap_or_else(|| PathBuf::from("python"))
}

/// Resolve Python interpreter for Workbench workers (`vision_worker`, `cv_worker`, `colab_worker`),
/// preferring the workbench's bundled/repo `.venv` ahead of ComfyUI's `[local].python_exe`.
pub(crate) fn resolve_worker_python_exe(
    config: &CoreBootstrapConfig,
    overrides: &LocalOverrides,
    repo_root: Option<&Path>,
) -> PathBuf {
    let env_python = std::env::var("COMFY_WORKBENCH_PYTHON").ok();
    resolve_worker_python_exe_with(config, overrides, repo_root, env_python.as_deref())
}

pub(crate) fn resolve_worker_python_exe_with(
    config: &CoreBootstrapConfig,
    overrides: &LocalOverrides,
    repo_root: Option<&Path>,
    env_python: Option<&str>,
) -> PathBuf {
    if let Some(exe) = &config.python_executable {
        return exe.clone();
    }
    if let Some(raw) = env_python.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(raw);
    }
    find_bundled_or_venv_python(repo_root)
        .or_else(|| configured_local_python(overrides))
        .unwrap_or_else(|| PathBuf::from("python"))
}

fn shorten_windows_junction(candidate: PathBuf) -> PathBuf {
    #[cfg(windows)]
    if let (Some(parent), Some(name)) = (candidate.parent(), candidate.file_name())
        && let Ok(canon_parent) = fs::canonicalize(parent)
    {
        let raw = canon_parent.to_string_lossy();
        let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
        let cleaned = PathBuf::from(stripped).join(name);
        if cleaned.as_os_str().len() <= candidate.as_os_str().len() {
            return cleaned;
        }
    }
    candidate
}

fn merge_python_path(repo_root: Option<&Path>) -> Option<PathBuf> {
    let mut entries = std::env::var_os("PYTHONPATH")
        .map(|raw| std::env::split_paths(&raw).collect::<Vec<_>>())
        .unwrap_or_default();
    if let Some(root) = repo_root {
        let py_dir = root.join("python");
        if py_dir.is_dir() {
            let short = shorten_windows_junction(py_dir);
            if !entries.contains(&short) {
                entries.push(short);
            }
        }
    }
    if entries.is_empty() {
        return None;
    }
    std::env::join_paths(entries).ok().map(PathBuf::from)
}

pub(crate) fn build_vision_pool(python_exe: &Path, repo_root: Option<&Path>) -> VisionWorkerPool {
    let mut cfg = VisionWorkerConfig::new(python_exe);
    cfg.python_path = merge_python_path(repo_root);
    if let Some(root) = repo_root {
        cfg.cwd = Some(root.to_path_buf());
    }
    VisionWorkerPool::new(cfg)
}

pub(crate) fn load_single_dictionary(
    repo_root: Option<&Path>,
    data_dir: &Path,
) -> Result<DictionaryIndex, CoreError> {
    let snapshot = load_dictionary_snapshot(repo_root)?;
    let tags_dir = data_dir.join("tags");
    let overlay = if tags_dir.is_dir() {
        Some(load_custom_tags(&tags_dir)?)
    } else {
        None
    };
    Ok(DictionaryIndex::from_snapshot_with_overlay(
        snapshot,
        overlay.as_ref(),
    ))
}

fn resolve_repo_root(config: &CoreBootstrapConfig) -> Option<PathBuf> {
    if config.repo_root.is_some() {
        return config.repo_root.clone();
    }
    if config.in_memory_db {
        return None;
    }
    find_repo_root(None)
}

fn load_manifest(
    config: &CoreBootstrapConfig,
    repo_root: Option<&Path>,
) -> Result<Manifest, CoreError> {
    if let Some(path) = &config.manifest_path {
        return Ok(Manifest::from_file(path)?);
    }
    if let Some(root) = repo_root {
        let candidate = root.join("manifest.toml");
        if candidate.is_file() {
            return Ok(Manifest::from_file(candidate)?);
        }
    }
    Ok(Manifest::from_str_toml(EMBEDDED_MANIFEST_TOML)?)
}

fn load_local_overrides(
    config: &CoreBootstrapConfig,
    repo_root: Option<&Path>,
) -> Result<(LocalOverrides, Option<PathBuf>), CoreError> {
    if let Some(path) = &config.local_config_path {
        return Ok((LocalOverrides::from_file(path)?, Some(path.clone())));
    }
    if !config.in_memory_db
        && let Some(root) = repo_root
    {
        let candidate = root.join("local.toml");
        if candidate.is_file() {
            return Ok((LocalOverrides::from_file(&candidate)?, Some(candidate)));
        }
    }
    Ok((LocalOverrides::default(), None))
}

fn resolve_effective_data_dir(
    config: &CoreBootstrapConfig,
    local_overrides: &LocalOverrides,
    local_toml_path: Option<&Path>,
    repo_root: Option<&Path>,
) -> PathBuf {
    if !config.data_dir.as_os_str().is_empty() {
        return config.data_dir.clone();
    }
    let env_dir = std::env::var("COMFY_STUDIO_DATA_DIR").ok();
    let local_pair = local_toml_path.map(|path| (local_overrides, path));
    resolve_data_dir(None, env_dir.as_deref(), local_pair, repo_root)
}

fn build_local_provider(
    manifest: &Manifest,
    overrides: &LocalOverrides,
    python_exe: &Path,
    network: NetworkHub,
) -> LocalProvider {
    let raw_listen = overrides
        .local
        .listen
        .as_deref()
        .unwrap_or(&manifest.local_defaults.listen);
    let host = if raw_listen == "0.0.0.0" || raw_listen.trim().is_empty() {
        "127.0.0.1".to_owned()
    } else {
        raw_listen.to_owned()
    };
    let port = overrides.local.port.unwrap_or(manifest.local_defaults.port);

    let launch_config = overrides
        .local
        .comfy_root
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(|root| {
            SpawnConfig::new(python_exe)
                .args([
                    "main.py".to_owned(),
                    "--listen".to_owned(),
                    host.clone(),
                    "--port".to_owned(),
                    port.to_string(),
                ])
                .cwd(PathBuf::from(root))
                .ownership(ProcessOwnership::Managed)
        });

    LocalProvider::new(
        LocalComfyConfig {
            host,
            port,
            name: "Local ComfyUI".to_owned(),
            launch_config,
        },
        network,
    )
}

fn build_colab_provider(
    python_exe: &Path,
    repo_root: Option<&Path>,
    network: NetworkHub,
    tunnel: SshTunnelManager,
) -> ColabProvider {
    let mut worker_cfg = ColabWorkerConfig::python_module(python_exe);
    if let Some(py_path) = merge_python_path(repo_root) {
        worker_cfg.env.insert(
            "PYTHONPATH".to_owned(),
            py_path.to_string_lossy().into_owned(),
        );
    }
    if let Some(root) = repo_root {
        worker_cfg.cwd = Some(root.to_path_buf());
    }
    ColabProvider::new(worker_cfg, network, tunnel)
}

fn load_dictionary_snapshot(repo_root: Option<&Path>) -> Result<DictionarySnapshot, CoreError> {
    if let Some(root) = repo_root {
        let snapshot_path = root.join("data/tags/dictionary.wbdict.zst");
        if snapshot_path.is_file() {
            return Ok(load_snapshot_file(&snapshot_path)?);
        }
    }
    Ok(DictionarySnapshot {
        version: SNAPSHOT_FORMAT_VERSION,
        revision: "empty".to_owned(),
        sources: Vec::new(),
        entries: Vec::new(),
    })
}

#[cfg(test)]
#[path = "builders_tests.rs"]
mod tests;
