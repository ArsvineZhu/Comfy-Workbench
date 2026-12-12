use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::config::manifest::ModelProfileSpec;

#[derive(Debug, Error)]
pub enum LocalConfigError {
    #[error("failed to read local config at {path}: {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("failed to parse local config TOML: {0}")]
    Parse(#[from] toml::de::Error),
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalHostConfig {
    pub mode: Option<String>,
    pub comfy_root: Option<String>,
    pub python_exe: Option<String>,
    pub models_root: Option<String>,
    pub runtime_dir: Option<String>,
    pub venv_dir: Option<String>,
    pub backend: Option<String>,
    pub listen: Option<String>,
    pub port: Option<u16>,
}

/// Non-secret mirror overrides only (`hf_token` is intentionally not loaded here;
/// sensitive tokens live exclusively in `SecretStore`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelsMirrorConfig {
    pub hf_endpoint: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ColabHostOverrides {
    pub gpu: Option<String>,
    pub session: Option<String>,
    pub local_port: Option<u16>,
    pub remote_port: Option<u16>,
    pub drive_root: Option<String>,
    pub remote_comfy_root: Option<String>,
    pub remote_nvme_models: Option<String>,
    pub staging_root: Option<String>,
    pub stage_profile: Option<String>,
    pub stage_source: Option<String>,
    pub ssh_key_path: Option<String>,
    pub ssh_connect_timeout: Option<u64>,
    pub ssh_startup_timeout: Option<u64>,
    pub ephemeral_output: Option<bool>,
    pub pin_commits: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StudioHostConfig {
    pub data_dir: Option<String>,
}

/// Non-secret host topology parsed from `local.toml`.
/// Any legacy `[github].token` or `[models].hf_token` fields are silently ignored.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalOverrides {
    #[serde(default)]
    pub local: LocalHostConfig,
    #[serde(default)]
    pub models: ModelsMirrorConfig,
    #[serde(default)]
    pub colab: ColabHostOverrides,
    #[serde(default)]
    pub studio: StudioHostConfig,
    #[serde(default)]
    pub profiles: BTreeMap<String, ModelProfileSpec>,
}

impl LocalOverrides {
    pub fn from_file(path: impl AsRef<Path>) -> Result<Self, LocalConfigError> {
        let path_ref = path.as_ref();
        let raw = fs::read_to_string(path_ref).map_err(|source| LocalConfigError::Io {
            path: path_ref.display().to_string(),
            source,
        })?;
        Self::from_str_toml(&raw)
    }

    pub fn from_str_toml(raw: &str) -> Result<Self, LocalConfigError> {
        Ok(toml::from_str(raw)?)
    }
}

pub fn find_repo_root(start: Option<&Path>) -> Option<PathBuf> {
    let env_home = env::var("COMFY_WORKBENCH_HOME").ok();
    let cwd = env::current_dir().ok();
    let exe = env::current_exe().ok();
    find_repo_root_with(start, env_home.as_deref(), cwd.as_deref(), exe.as_deref())
}

/// Resolve the workbench repository or portable home containing `manifest.toml`.
pub fn find_repo_root_with(
    start: Option<&Path>,
    env_home: Option<&str>,
    cwd: Option<&Path>,
    exe: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(raw_home) = env_home {
        let trimmed = raw_home.trim();
        if !trimmed.is_empty() {
            let candidate = expand_tilde(trimmed);
            if candidate.join("manifest.toml").is_file() {
                return Some(candidate);
            }
        }
    }
    if let Some(anchor) = start {
        return find_manifest_ancestor(anchor);
    }
    if let Some(exe_dir) = exe.and_then(Path::parent)
        && exe_dir.join("manifest.toml").is_file()
        && !exe_dir.join("Cargo.toml").is_file()
    {
        return Some(exe_dir.to_path_buf());
    }
    if let Some(dir) = cwd
        && let Some(found) = find_manifest_ancestor(dir)
    {
        return Some(found);
    }
    exe.and_then(Path::parent).and_then(find_manifest_ancestor)
}

fn find_manifest_ancestor(anchor: &Path) -> Option<PathBuf> {
    anchor
        .ancestors()
        .find(|dir| dir.join("manifest.toml").is_file())
        .map(Path::to_path_buf)
}

/// Resolve `data_dir` with strict precedence:
/// `--data-dir` > `COMFY_STUDIO_DATA_DIR` > `local.toml [studio].data_dir` > repo/platform default.
pub fn resolve_data_dir(
    cli_data_dir: Option<&Path>,
    env_data_dir: Option<&str>,
    local_overrides: Option<(&LocalOverrides, &Path)>,
    repo_root: Option<&Path>,
) -> PathBuf {
    if let Some(cli_dir) = cli_data_dir {
        return normalize_path(cli_dir);
    }
    if let Some(raw_env) = env_data_dir {
        let trimmed = raw_env.trim();
        if !trimmed.is_empty() {
            return normalize_path(&expand_tilde(trimmed));
        }
    }
    if let Some((overrides, local_toml_path)) = local_overrides
        && let Some(raw_dir) = overrides.studio.data_dir.as_deref()
    {
        let trimmed = raw_dir.trim();
        if !trimmed.is_empty() {
            let expanded = expand_tilde(trimmed);
            let joined = if expanded.is_absolute() {
                expanded
            } else {
                let base = local_toml_path.parent().unwrap_or_else(|| Path::new("."));
                base.join(expanded)
            };
            return normalize_path(&joined);
        }
    }
    if let Some(root) = repo_root {
        return normalize_path(&root.join("studio_data"));
    }
    platform_default_data_dir()
}

fn platform_default_data_dir() -> PathBuf {
    #[cfg(windows)]
    if let Some(local_app_data) = env::var_os("LOCALAPPDATA") {
        return PathBuf::from(local_app_data)
            .join("Comfy Workbench")
            .join("studio_data");
    }
    #[cfg(target_os = "macos")]
    if let Some(home) = home_dir() {
        return home
            .join("Library")
            .join("Application Support")
            .join("Comfy Workbench")
            .join("studio_data");
    }
    if let Some(xdg) = env::var_os("XDG_DATA_HOME") {
        return PathBuf::from(xdg)
            .join("comfy-workbench")
            .join("studio_data");
    }
    if let Some(home) = home_dir() {
        return home
            .join(".local")
            .join("share")
            .join("comfy-workbench")
            .join("studio_data");
    }
    PathBuf::from("studio_data")
}

fn home_dir() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

pub fn expand_tilde(raw: &str) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\"))
        && let Some(home) = home_dir()
    {
        return home.join(rest);
    }
    if raw == "~"
        && let Some(home) = home_dir()
    {
        return home;
    }
    PathBuf::from(raw)
}

fn normalize_path(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else if let Ok(cwd) = env::current_dir() {
        cwd.join(path)
    } else {
        path.to_path_buf()
    }
}
