use std::path::{Path, PathBuf};
use std::time::Duration;

use workbench_contracts::{ColabTunnelPayload, ColabUpPayload};
use workbench_platform::config::local::ColabHostOverrides;
use workbench_platform::config::manifest::ColabDefaults;
use workbench_platform::config::{ConfigRegistry, Manifest, expand_tilde};

use crate::colab_ops::resolve_colab_exe;
use crate::service::ComputeService;
use crate::ssh_tunnel::SshTunnelSpec;

pub fn default_local_comfy_host() -> String {
    ConfigRegistry::embedded()
        .ok()
        .and_then(|r| r.default_str("localComfyHost").map(str::to_owned))
        .unwrap_or_else(|| "127.0.0.1".to_owned())
}

pub(crate) fn default_local_comfy_port() -> u16 {
    ConfigRegistry::embedded()
        .ok()
        .and_then(|r| r.resolve_int("localComfyPort", None))
        .and_then(|p| u16::try_from(p).ok())
        .unwrap_or(8188)
}

#[derive(Debug, Clone)]
#[allow(clippy::struct_excessive_bools)]
pub struct ColabUpRequest {
    pub session: String,
    pub gpu: Option<String>,
    pub drive_root: String,
    pub remote_comfy_root: String,
    pub remote_nvme_models: String,
    pub local_port: u16,
    pub remote_port: u16,
    pub key_path: PathBuf,
    pub colab_exe: String,
    pub stage_profile: Option<String>,
    pub stage_include: Vec<String>,
    pub stage_drive_loras: bool,
    pub stage_source: Option<String>,
    pub ephemeral: bool,
    pub pin_commits: bool,
    pub ssh_connect_timeout: u64,
    pub ssh_startup_timeout: u64,
    pub mount_drive: bool,
    pub deploy_comfyui: bool,
    pub open_tunnel: bool,
    pub pre_approved: bool,
}

impl ColabUpRequest {
    pub fn new(session: impl Into<String>, key_path: impl Into<PathBuf>) -> Self {
        let port = default_local_comfy_port();
        Self {
            session: session.into(),
            gpu: Some("L4".to_owned()),
            drive_root: "/content/drive/MyDrive/ComfyUI_Cloud".to_owned(),
            remote_comfy_root: "/content/ComfyUI".to_owned(),
            remote_nvme_models: "/content/models_nvme".to_owned(),
            local_port: port,
            remote_port: port,
            key_path: key_path.into(),
            colab_exe: "colab".to_owned(),
            stage_profile: None,
            stage_include: Vec::new(),
            stage_drive_loras: true,
            stage_source: None,
            ephemeral: false,
            pin_commits: true,
            ssh_connect_timeout: 90,
            ssh_startup_timeout: 120,
            mount_drive: true,
            deploy_comfyui: true,
            open_tunnel: true,
            pre_approved: false,
        }
    }
}

#[derive(Debug, Clone)]
#[allow(clippy::struct_excessive_bools)]
pub struct ColabSyncRequest {
    pub session: String,
    pub ssh_key_path: Option<PathBuf>,
    pub workflows_only: bool,
    pub plugins_only: bool,
    pub restart: bool,
    pub pre_approved: bool,
}

#[derive(Debug, Clone)]
pub struct ColabFetchModelsRequest {
    pub session: Option<String>,
    pub verify: bool,
    pub pre_approved: bool,
}

impl ComputeService {
    fn colab_cfg(
        &self,
    ) -> (
        Option<&ColabHostOverrides>,
        Option<ColabDefaults>,
        Option<&Path>,
    ) {
        let overrides = self.context.as_ref().map(|c| &c.local_overrides.colab);
        let defaults = self
            .context
            .as_ref()
            .map(|c| c.manifest.colab_defaults.clone())
            .or_else(|| {
                Manifest::embedded_default()
                    .ok()
                    .map(|m| m.colab_defaults.clone())
            });
        let repo_root = self.context.as_ref().and_then(|c| c.repo_root.as_deref());
        (overrides, defaults, repo_root)
    }

    #[must_use]
    pub fn resolve_colab_session(&self, explicit: Option<String>) -> String {
        let (overrides, defaults, _) = self.colab_cfg();
        explicit
            .filter(|s| !s.trim().is_empty())
            .or_else(|| overrides.and_then(|o| o.session.clone()))
            .unwrap_or_else(|| defaults.map_or_else(|| "comfy-l4".to_owned(), |d| d.session))
    }

    #[must_use]
    pub fn resolve_ssh_key_path(&self, data_dir: &Path) -> PathBuf {
        let (overrides, defaults, _) = self.colab_cfg();
        overrides
            .and_then(|o| o.ssh_key_path.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                defaults
                    .map(|d| d.ssh_key_path.trim().to_owned())
                    .filter(|s| !s.is_empty())
            })
            .map_or_else(|| data_dir.join("colab_ssh_key"), |raw| expand_tilde(&raw))
    }

    fn resolve_explicit_key(&self, data_dir: &Path, raw: Option<&str>) -> PathBuf {
        raw.map(str::trim)
            .filter(|s| !s.is_empty())
            .map_or_else(|| self.resolve_ssh_key_path(data_dir), expand_tilde)
    }

    #[must_use]
    pub fn build_colab_up_request(&self, data_dir: &Path, body: ColabUpPayload) -> ColabUpRequest {
        let (overrides, defaults, repo_root) = self.colab_cfg();
        let d_ref = defaults.as_ref();
        let session = self.resolve_colab_session(body.session.clone());
        let key_path = self.resolve_explicit_key(data_dir, body.key_path.as_deref());

        let mut req = ColabUpRequest::new(session, key_path);
        macro_rules! set_if_some {
            ($target:expr, $val:expr) => {
                if let Some(v) = $val {
                    $target = v;
                }
            };
        }
        req.gpu = body
            .gpu
            .or_else(|| overrides.and_then(|o| o.gpu.clone()))
            .or_else(|| d_ref.map(|d| d.gpu.clone()));
        set_if_some!(
            req.drive_root,
            body.drive_root
                .or_else(|| overrides.and_then(|o| o.drive_root.clone()))
                .or_else(|| d_ref.map(|d| d.drive_root.clone()))
        );
        set_if_some!(
            req.remote_comfy_root,
            overrides
                .and_then(|o| o.remote_comfy_root.clone())
                .or_else(|| d_ref.map(|d| d.remote_comfy_root.clone()))
        );
        set_if_some!(
            req.remote_nvme_models,
            overrides
                .and_then(|o| o.remote_nvme_models.clone())
                .or_else(|| d_ref.map(|d| d.remote_nvme_models.clone()))
        );
        set_if_some!(
            req.local_port,
            body.port
                .or(body.local_port)
                .or_else(|| overrides.and_then(|o| o.local_port))
                .or_else(|| d_ref.map(|d| d.local_port))
        );
        set_if_some!(
            req.remote_port,
            body.remote_port
                .or_else(|| overrides.and_then(|o| o.remote_port))
                .or_else(|| d_ref.map(|d| d.remote_port))
        );
        req.colab_exe = body
            .colab_exe
            .unwrap_or_else(|| resolve_colab_exe(repo_root, "colab"));
        req.stage_profile = body
            .stage_profile
            .or(body.profile)
            .or_else(|| overrides.and_then(|o| o.stage_profile.clone()))
            .or_else(|| d_ref.map(|d| d.stage_profile.clone()));
        req.stage_include = body.stage_include;
        req.stage_drive_loras = body
            .stage_drive_loras
            .unwrap_or_else(|| req.stage_profile.as_deref() != Some("none"));
        req.stage_source = body
            .stage_source
            .or_else(|| overrides.and_then(|o| o.stage_source.clone()))
            .or_else(|| d_ref.map(|d| d.stage_source.clone()));
        set_if_some!(
            req.ephemeral,
            body.ephemeral
                .or_else(|| overrides.and_then(|o| o.ephemeral_output))
                .or_else(|| d_ref.map(|d| d.ephemeral_output))
        );
        set_if_some!(
            req.pin_commits,
            overrides
                .and_then(|o| o.pin_commits)
                .or_else(|| d_ref.map(|d| d.pin_commits))
        );
        set_if_some!(
            req.ssh_connect_timeout,
            overrides
                .and_then(|o| o.ssh_connect_timeout)
                .or_else(|| d_ref.map(|d| d.ssh_connect_timeout))
        );
        set_if_some!(
            req.ssh_startup_timeout,
            overrides
                .and_then(|o| o.ssh_startup_timeout)
                .or_else(|| d_ref.map(|d| d.ssh_startup_timeout))
        );
        set_if_some!(req.mount_drive, body.mount_drive);
        set_if_some!(req.deploy_comfyui, body.deploy_comfyui);
        set_if_some!(req.open_tunnel, body.open_tunnel);
        req.pre_approved = body.pre_approved;
        req
    }

    #[must_use]
    pub fn build_colab_tunnel_spec(
        &self,
        data_dir: &Path,
        body: ColabTunnelPayload,
    ) -> SshTunnelSpec {
        let (overrides, defaults, repo_root) = self.colab_cfg();
        let d_ref = defaults.as_ref();
        let session = self.resolve_colab_session(body.session);
        let key_path = self.resolve_explicit_key(data_dir, body.key_path.as_deref());
        let local_port = body
            .local_port
            .or_else(|| overrides.and_then(|o| o.local_port))
            .or_else(|| d_ref.map(|d| d.local_port))
            .unwrap_or_else(default_local_comfy_port);
        let mut spec = SshTunnelSpec::new(session, key_path, local_port);
        if let Some(rp) = body
            .remote_port
            .or_else(|| overrides.and_then(|o| o.remote_port))
            .or_else(|| d_ref.map(|d| d.remote_port))
        {
            spec.remote_port = rp;
        }
        spec.colab_exe = body
            .colab_exe
            .unwrap_or_else(|| resolve_colab_exe(repo_root, "colab"));
        if let Some(ct) = overrides
            .and_then(|o| o.ssh_connect_timeout)
            .or_else(|| d_ref.map(|d| d.ssh_connect_timeout))
        {
            spec.connect_timeout_secs = ct;
        }
        if let Some(st) = overrides
            .and_then(|o| o.ssh_startup_timeout)
            .or_else(|| d_ref.map(|d| d.ssh_startup_timeout))
        {
            spec.startup_timeout = Duration::from_secs(st);
        }
        spec
    }
}
