use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::Duration;

use tokio_util::sync::CancellationToken;
use workbench_compute::{ColabUpRequest, SshTunnelSpec, resolve_colab_exe};
use workbench_contracts::{
    ApiError, ColabTrainPayload, ColabTunnelPayload, ColabUpPayload, ComputePreflightResponse,
    CreateSshKeyResponse, ErrorCode, PreflightGoogleAuthStatus, PreflightPathStatus, Principal,
};
use workbench_platform::config::expand_tilde;
use workbench_training::ColabTrainRequest;

use crate::AppServices;
use crate::job_access::require_owner;

static INSTALLED_FONTS_CACHE: OnceLock<Vec<String>> = OnceLock::new();

impl AppServices {
    pub fn resolve_colab_session(&self, explicit: Option<String>) -> String {
        explicit
            .filter(|s| !s.trim().is_empty())
            .or_else(|| self.local_overrides.colab.session.clone())
            .unwrap_or_else(|| self.manifest.colab_defaults.session.clone())
    }

    pub fn resolve_ssh_key_path(&self) -> PathBuf {
        self.local_overrides
            .colab
            .ssh_key_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                let def = self.manifest.colab_defaults.ssh_key_path.trim();
                (!def.is_empty()).then_some(def)
            })
            .map_or_else(|| self.data_dir.join("colab_ssh_key"), expand_tilde)
    }

    pub fn build_colab_up_request(&self, body: ColabUpPayload) -> ColabUpRequest {
        let defaults = &self.manifest.colab_defaults;
        let overrides = &self.local_overrides.colab;

        let session = body
            .session
            .or_else(|| overrides.session.clone())
            .unwrap_or_else(|| defaults.session.clone());
        let key_path = body
            .key_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map_or_else(|| self.resolve_ssh_key_path(), expand_tilde);

        let mut req = ColabUpRequest::new(session, key_path);
        req.gpu = body
            .gpu
            .or_else(|| overrides.gpu.clone())
            .or_else(|| Some(defaults.gpu.clone()));
        req.drive_root = body
            .drive_root
            .or_else(|| overrides.drive_root.clone())
            .unwrap_or_else(|| defaults.drive_root.clone());
        req.remote_comfy_root = overrides
            .remote_comfy_root
            .clone()
            .unwrap_or_else(|| defaults.remote_comfy_root.clone());
        req.remote_nvme_models = overrides
            .remote_nvme_models
            .clone()
            .unwrap_or_else(|| defaults.remote_nvme_models.clone());
        req.local_port = body
            .port
            .or(body.local_port)
            .or(overrides.local_port)
            .unwrap_or(defaults.local_port);
        req.remote_port = body
            .remote_port
            .or(overrides.remote_port)
            .unwrap_or(defaults.remote_port);
        req.colab_exe = body
            .colab_exe
            .unwrap_or_else(|| resolve_colab_exe(self.repo_root.as_deref(), "colab"));
        req.stage_profile = body
            .stage_profile
            .or(body.profile)
            .or_else(|| overrides.stage_profile.clone())
            .or_else(|| Some(defaults.stage_profile.clone()));
        req.stage_include = body.stage_include;
        req.stage_drive_loras = body
            .stage_drive_loras
            .unwrap_or_else(|| req.stage_profile.as_deref() != Some("none"));
        req.stage_source = body
            .stage_source
            .or_else(|| overrides.stage_source.clone())
            .or_else(|| Some(defaults.stage_source.clone()));
        req.ephemeral = body
            .ephemeral
            .or(overrides.ephemeral_output)
            .unwrap_or(defaults.ephemeral_output);
        req.pin_commits = overrides.pin_commits.unwrap_or(defaults.pin_commits);
        req.ssh_connect_timeout = overrides
            .ssh_connect_timeout
            .unwrap_or(defaults.ssh_connect_timeout);
        req.ssh_startup_timeout = overrides
            .ssh_startup_timeout
            .unwrap_or(defaults.ssh_startup_timeout);
        if let Some(mount) = body.mount_drive {
            req.mount_drive = mount;
        }
        if let Some(deploy) = body.deploy_comfyui {
            req.deploy_comfyui = deploy;
        }
        if let Some(open) = body.open_tunnel {
            req.open_tunnel = open;
        }
        req.pre_approved = body.pre_approved;
        req
    }

    pub fn build_colab_tunnel_spec(&self, body: ColabTunnelPayload) -> SshTunnelSpec {
        let defaults = &self.manifest.colab_defaults;
        let overrides = &self.local_overrides.colab;
        let session = body
            .session
            .or_else(|| overrides.session.clone())
            .unwrap_or_else(|| defaults.session.clone());
        let key_path = body
            .key_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map_or_else(|| self.resolve_ssh_key_path(), expand_tilde);
        let local_port = body
            .local_port
            .or(overrides.local_port)
            .unwrap_or(defaults.local_port);
        let mut spec = SshTunnelSpec::new(session, key_path, local_port);
        spec.remote_port = body
            .remote_port
            .or(overrides.remote_port)
            .unwrap_or(defaults.remote_port);
        spec.colab_exe = body
            .colab_exe
            .unwrap_or_else(|| resolve_colab_exe(self.repo_root.as_deref(), "colab"));
        spec.connect_timeout_secs = overrides
            .ssh_connect_timeout
            .unwrap_or(defaults.ssh_connect_timeout);
        spec.startup_timeout = Duration::from_secs(
            overrides
                .ssh_startup_timeout
                .unwrap_or(defaults.ssh_startup_timeout),
        );
        spec
    }

    pub fn resolve_colab_drive_root(&self, explicit: Option<String>) -> String {
        explicit
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                self.local_overrides
                    .colab
                    .drive_root
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            })
            .unwrap_or_else(|| self.manifest.colab_defaults.drive_root.clone())
    }

    pub fn build_colab_train_request(
        &self,
        name: String,
        body: ColabTrainPayload,
    ) -> ColabTrainRequest {
        let gpu = body
            .gpu
            .or_else(|| self.local_overrides.colab.gpu.clone())
            .unwrap_or_else(|| self.manifest.colab_defaults.gpu.clone());
        let drive_root = self.resolve_colab_drive_root(body.drive_root);
        let lora_root = body
            .lora_root
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| workbench_training::remote_scripts::default_lora_root(&drive_root));
        ColabTrainRequest {
            project_name: name,
            session: body.session,
            gpu,
            preset: body.preset,
            resume: body.resume,
            target_steps: body.target_steps,
            auto_deploy: body.auto_deploy,
            drive_root: Some(drive_root),
            lora_root: Some(lora_root),
            allow_untagged: body.allow_untagged,
            checkpoint_name: body.checkpoint_name,
        }
    }

    pub async fn build_compute_preflight(&self, principal: &Principal) -> ComputePreflightResponse {
        let uv_path = find_executable_on_path("uv");
        let worker_ready = self
            .repo_root
            .as_ref()
            .is_some_and(|root| root.join("python/workbench_worker").is_dir());

        let ssh_path = std::env::var("COMFY_WORKBENCH_SSH_EXE")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .filter(|p| p.is_file())
            .or_else(|| find_executable_on_path("ssh"));
        let key_path = self.resolve_ssh_key_path();
        let key_ready = key_path.is_file();

        let hf_configured = self.secrets.has("hf_token").unwrap_or(false);
        let auth_state = tokio::time::timeout(
            Duration::from_secs(10),
            self.compute
                .colab_auth_status(principal, CancellationToken::new()),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
        let google_authenticated = auth_state.authenticated;
        let google_detail = if google_authenticated {
            auth_state
                .account
                .unwrap_or_else(|| "configured".to_owned())
        } else {
            auth_state
                .error
                .unwrap_or_else(|| "not_signed_in".to_owned())
        };
        let manifest_ready = !self.manifest.models.is_empty();

        let expose_path = |opt: Option<PathBuf>| -> String {
            if principal.is_owner() {
                opt.map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default()
            } else {
                String::new()
            }
        };

        ComputePreflightResponse {
            uv_ready: uv_path.is_some(),
            worker_ready,
            ssh_client: PreflightPathStatus {
                ready: ssh_path.is_some(),
                path: expose_path(ssh_path),
            },
            ssh_key: PreflightPathStatus {
                ready: key_ready,
                path: if principal.is_owner() {
                    key_path.to_string_lossy().into_owned()
                } else {
                    String::new()
                },
            },
            google_auth: PreflightGoogleAuthStatus {
                authenticated: google_authenticated,
                detail: google_detail,
            },
            hf_token_configured: hf_configured,
            manifest_ready,
        }
    }

    pub async fn create_ssh_key(
        &self,
        principal: &Principal,
    ) -> Result<CreateSshKeyResponse, ApiError> {
        require_owner(principal)?;
        let key_path = self.resolve_ssh_key_path();
        tokio::task::spawn_blocking(move || create_ssh_key_blocking(&key_path))
            .await
            .map_err(|err| ApiError::new(ErrorCode::InternalError, err.to_string()))?
    }

    pub async fn installed_fonts_async() -> Result<Vec<String>, ApiError> {
        if let Some(cached) = INSTALLED_FONTS_CACHE.get() {
            return Ok(cached.clone());
        }
        tokio::task::spawn_blocking(|| {
            INSTALLED_FONTS_CACHE
                .get_or_init(enumerate_installed_fonts)
                .clone()
        })
        .await
        .map_err(|err| ApiError::new(ErrorCode::InternalError, err.to_string()))
    }
}

fn create_ssh_key_blocking(key_path: &Path) -> Result<CreateSshKeyResponse, ApiError> {
    if key_path.is_file() {
        return Ok(CreateSshKeyResponse {
            ok: true,
            ready: true,
            created: false,
            path: key_path.to_string_lossy().into_owned(),
        });
    }
    if let Some(parent) = key_path.parent() {
        std::fs::create_dir_all(parent).map_err(|err| {
            ApiError::new(
                ErrorCode::BadRequest,
                format!("Failed to create SSH key directory: {err}"),
            )
        })?;
    }

    let mut cmd = Command::new("ssh-keygen");
    cmd.args(["-t", "ed25519", "-N", "", "-q", "-f"])
        .arg(key_path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }

    let output = cmd.output().map_err(|err| {
        ApiError::new(
            ErrorCode::BadRequest,
            format!("Failed to run ssh-keygen: {err}"),
        )
    })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(ApiError::new(
            ErrorCode::BadRequest,
            format!("ssh-keygen failed: {}", stderr.trim()),
        ));
    }

    Ok(CreateSshKeyResponse {
        ok: true,
        ready: key_path.is_file(),
        created: true,
        path: key_path.to_string_lossy().into_owned(),
    })
}

fn find_executable_on_path(program: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    #[cfg(windows)]
    let candidates = [format!("{program}.exe"), program.to_owned()];
    #[cfg(not(windows))]
    let candidates = [program.to_owned()];

    for dir in std::env::split_paths(&path_var) {
        for name in &candidates {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn enumerate_installed_fonts() -> Vec<String> {
    let mut families = BTreeSet::new();
    #[cfg(windows)]
    {
        collect_windows_registry_fonts(&mut families);
        if families.is_empty()
            && let Some(windir) = std::env::var_os("WINDIR")
        {
            collect_font_dir_stems(&Path::new(&windir).join("Fonts"), &mut families);
        }
    }
    #[cfg(not(windows))]
    {
        for dir in [
            "/System/Library/Fonts",
            "/Library/Fonts",
            "/usr/share/fonts",
            "/usr/local/share/fonts",
        ] {
            collect_font_dir_stems(Path::new(dir), &mut families);
        }
        if let Some(home) = std::env::var_os("HOME") {
            let home_path = Path::new(&home);
            collect_font_dir_stems(&home_path.join("Library/Fonts"), &mut families);
            collect_font_dir_stems(&home_path.join(".local/share/fonts"), &mut families);
        }
    }
    families.into_iter().collect()
}

#[cfg(windows)]
fn collect_windows_registry_fonts(out: &mut BTreeSet<String>) {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    for key in [
        r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts",
        r"HKCU\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts",
    ] {
        let Ok(output) = Command::new("reg")
            .args(["query", key])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        else {
            continue;
        };
        if !output.status.success() {
            continue;
        }
        let text = String::from_utf8_lossy(&output.stdout);
        for line in text.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with("HKEY_") {
                continue;
            }
            let Some((raw_name, _)) = trimmed.split_once("REG_SZ") else {
                continue;
            };
            let cleaned = strip_font_format_suffix(raw_name.trim());
            for part in cleaned.split('&') {
                let family = strip_font_style_suffix(part.trim());
                if !family.is_empty() {
                    out.insert(family.to_owned());
                }
            }
        }
    }
}

#[cfg(windows)]
fn strip_font_format_suffix(raw: &str) -> &str {
    for suffix in ["(TrueType)", "(OpenType)", "(All res)", "(VGA res)"] {
        if let Some(stripped) = raw.strip_suffix(suffix) {
            return stripped.trim();
        }
    }
    raw.trim()
}

#[cfg(windows)]
fn strip_font_style_suffix(raw: &str) -> &str {
    let mut current = raw.trim();
    for suffix in [
        "Bold Italic",
        "Bold Oblique",
        "SemiBold Italic",
        "Light Italic",
        "Regular",
        "Bold",
        "Italic",
        "Light",
        "Medium",
        "Semibold",
        "SemiBold",
        "Semilight",
        "Semilight Italic",
        "Black",
        "ExtraLight",
        "Thin",
    ] {
        if let Some(stripped) = current.strip_suffix(suffix) {
            let candidate = stripped.trim();
            if !candidate.is_empty() {
                current = candidate;
            }
        }
    }
    current
}

fn collect_font_dir_stems(dir: &Path, out: &mut BTreeSet<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_font_dir_stems(&path, out);
            continue;
        }
        let is_font = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| {
                matches!(
                    ext.to_ascii_lowercase().as_str(),
                    "ttf" | "otf" | "ttc" | "woff2"
                )
            });
        if is_font
            && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
            && !stem.trim().is_empty()
        {
            out.insert(stem.trim().to_owned());
        }
    }
}
