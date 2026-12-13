use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use tokio_util::sync::CancellationToken;
use workbench_auth::AuthService;
use workbench_contracts::{
    ComputePreflightResponse, CreateSshKeyResponse, ENV_SSH_EXE, PreflightGoogleAuthStatus,
    PreflightPathStatus, Principal,
};
use workbench_platform::os::{configure_no_window, find_executable_on_path};

use crate::provider::ComputeError;
use crate::service::ComputeService;

const PREFLIGHT_AUTH_TIMEOUT: Duration = Duration::from_secs(10);

impl ComputeService {
    pub async fn build_preflight(
        &self,
        principal: &Principal,
        data_dir: &Path,
    ) -> ComputePreflightResponse {
        let uv_path = find_executable_on_path("uv");
        let worker_ready = self
            .context
            .as_ref()
            .and_then(|c| c.repo_root.as_ref())
            .is_some_and(|root| root.join("python/workbench_worker").is_dir());
        let ssh_path = std::env::var(ENV_SSH_EXE)
            .ok()
            .map(|s| PathBuf::from(s.trim()))
            .filter(|p| !p.as_os_str().is_empty() && p.is_file())
            .or_else(|| find_executable_on_path("ssh"));
        let key_path = self.resolve_ssh_key_path(data_dir);
        let hf_configured = self
            .context
            .as_ref()
            .is_some_and(|c| c.secrets.has("hf_token").unwrap_or(false));
        let auth_state = tokio::time::timeout(
            PREFLIGHT_AUTH_TIMEOUT,
            self.colab_auth_status(principal, CancellationToken::new()),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
        let google_detail = if auth_state.authenticated {
            auth_state
                .account
                .unwrap_or_else(|| "configured".to_owned())
        } else {
            auth_state
                .error
                .unwrap_or_else(|| "not_signed_in".to_owned())
        };
        let expose = |p: Option<&Path>| -> String {
            p.filter(|_| principal.is_owner())
                .map(|v| v.to_string_lossy().into_owned())
                .unwrap_or_default()
        };
        ComputePreflightResponse {
            uv_ready: uv_path.is_some(),
            worker_ready,
            ssh_client: PreflightPathStatus {
                ready: ssh_path.is_some(),
                path: expose(ssh_path.as_deref()),
            },
            ssh_key: PreflightPathStatus {
                ready: key_path.is_file(),
                path: expose(Some(&key_path)),
            },
            google_auth: PreflightGoogleAuthStatus {
                authenticated: auth_state.authenticated,
                detail: google_detail,
            },
            hf_token_configured: hf_configured,
            manifest_ready: self
                .context
                .as_ref()
                .is_some_and(|c| !c.manifest.models.is_empty()),
        }
    }

    pub async fn create_ssh_key(
        &self,
        principal: &Principal,
        data_dir: &Path,
    ) -> Result<CreateSshKeyResponse, ComputeError> {
        AuthService::require_owner(principal)?;
        let key_path = self.resolve_ssh_key_path(data_dir);
        tokio::task::spawn_blocking(move || create_ssh_key_blocking(&key_path))
            .await
            .map_err(|err| ComputeError::Internal(format!("ssh-keygen task failed: {err}")))?
    }
}

fn create_ssh_key_blocking(key_path: &Path) -> Result<CreateSshKeyResponse, ComputeError> {
    if key_path.is_file() {
        return Ok(CreateSshKeyResponse {
            ok: true,
            ready: true,
            created: false,
            path: key_path.to_string_lossy().into_owned(),
        });
    }
    if let Some(parent) = key_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut cmd = Command::new("ssh-keygen");
    cmd.args(["-t", "ed25519", "-N", "", "-q", "-f"])
        .arg(key_path);
    configure_no_window(&mut cmd);
    let output = cmd.output()?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(ComputeError::InvalidInput(format!(
            "Failed to generate SSH key with ssh-keygen (status {}): {}",
            output.status,
            stderr.trim()
        )));
    }
    Ok(CreateSshKeyResponse {
        ok: true,
        ready: key_path.is_file(),
        created: true,
        path: key_path.to_string_lossy().into_owned(),
    })
}
