use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    ColabExecParams, ColabSessionCreateParams, ColabSessionInfo, ColabSessionStopParams,
    ColabUsageResult, ColabUsageSummary, InstanceDescriptor, InstanceHardware, InstanceKind, JobId,
    LocalConfigSummary, Principal, SavedColabTunnel,
};
use workbench_platform::config::{LocalOverrides, Manifest};
use workbench_platform::jobs::JobScheduler;
use workbench_platform::network::NetworkHub;
use workbench_platform::secrets::SecretStore;
use workbench_platform::store::StudioStore;

use crate::colab_jobs::{LiveSyncOptions, run_live_sync_steps};
use crate::provider::{
    ColabCallOptions, ColabRemoteOps, ComputeError, probe_loopback_system_stats,
};
use crate::remote_scripts::{
    RemoteDeploySpec, build_link_start_script, build_setup_script, build_share_script,
    extract_share_url, resolve_stage_options,
};
use crate::service::ColabUpRequest;
use crate::ssh_tunnel::SshTunnelManager;
use crate::state::save_last_colab_tunnel;

#[derive(Clone)]
pub struct ColabRuntimeContext {
    pub manifest: Manifest,
    pub local_overrides: LocalOverrides,
    pub repo_root: Option<PathBuf>,
    pub secrets: Arc<dyn SecretStore>,
}

impl ColabRuntimeContext {
    pub(crate) fn fallback_manifest() -> Result<Manifest, ComputeError> {
        Manifest::embedded_default()
            .map_err(|err| ComputeError::Internal(format!("Embedded manifest parse error: {err}")))
    }
}

pub fn resolve_colab_exe(repo_root: Option<&Path>, configured: &str) -> String {
    let trimmed = configured.trim();
    if !trimmed.is_empty() && trimmed != "colab" {
        return trimmed.to_owned();
    }
    #[cfg(windows)]
    let candidates = ["colab.exe", "colab"];
    #[cfg(not(windows))]
    let candidates = ["colab"];

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for name in candidates {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return candidate.to_string_lossy().into_owned();
                }
            }
        }
    }
    if let Some(root) = repo_root {
        let rel_paths: &[&[&str]] = if cfg!(windows) {
            &[
                &[".venv", "Scripts", "colab.exe"],
                &["runtime", "python", "Scripts", "colab.exe"],
                &["runtime", "python", "Scripts", "colab.cmd"],
            ]
        } else {
            &[
                &[".venv", "bin", "colab"],
                &["runtime", "python", "bin", "colab"],
            ]
        };
        for parts in rel_paths {
            let mut candidate = root.to_path_buf();
            for seg in *parts {
                candidate.push(seg);
            }
            if candidate.is_file() {
                return candidate.to_string_lossy().into_owned();
            }
        }
    }
    "colab".to_owned()
}

pub(crate) fn resolve_hf_env(
    ctx: Option<&ColabRuntimeContext>,
) -> Option<BTreeMap<String, String>> {
    let secret_tok = ctx
        .and_then(|c| c.secrets.get("hf_token").ok().flatten())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let env_tok = std::env::var("HF_TOKEN")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    secret_tok.or(env_tok).map(|token| {
        let mut map = BTreeMap::new();
        map.insert("HF_TOKEN".to_owned(), token);
        map
    })
}

fn hardware_matches(existing_hw: &str, requested_gpu: Option<&str>) -> bool {
    let Some(target) = requested_gpu.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    if target.eq_ignore_ascii_case("CPU") {
        return true;
    }
    existing_hw
        .to_ascii_uppercase()
        .contains(&target.to_ascii_uppercase())
}

const GPU_RETRY_ATTEMPTS: usize = 3;
const DEFAULT_GPU_RETRY_DELAY_MS: u64 = 5_000;

fn gpu_retry_delay() -> Duration {
    let ms = std::env::var("COMFY_WORKBENCH_COLAB_RETRY_DELAY_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(DEFAULT_GPU_RETRY_DELAY_MS);
    Duration::from_millis(ms)
}

pub(crate) async fn ensure_colab_session(
    colab: &dyn ColabRemoteOps,
    tunnel: &SshTunnelManager,
    jobs: &JobScheduler,
    job_id: &JobId,
    req: &ColabUpRequest,
    opts: ColabCallOptions,
) -> Result<(), ComputeError> {
    let listed = colab.list_sessions(opts.cancel.clone()).await?;
    let existing = listed.sessions.iter().find(|s| s.name == req.session);
    if let Some(sess) = existing {
        if hardware_matches(&sess.hardware, req.gpu.as_deref()) {
            let _ = jobs.append_log(
                job_id,
                "info",
                &format!(
                    "Reusing existing Colab session '{}' ({})",
                    sess.name, sess.hardware
                ),
            );
            return Ok(());
        }
        let _ = jobs.append_log(
            job_id,
            "info",
            &format!(
                "Replacing session '{}' ({}) for requested GPU {:?}",
                sess.name, sess.hardware, req.gpu
            ),
        );
        if tunnel.status().await.session.as_deref() == Some(sess.name.as_str()) {
            let _ = tunnel.stop_tunnel().await;
        }
        let _ = colab
            .stop_session(
                ColabSessionStopParams {
                    session: Some(sess.name.clone()),
                    endpoint: Some(sess.endpoint.clone()),
                    is_tracked: Some(sess.is_tracked),
                    verify_timeout_s: None,
                },
                opts.cancel.clone(),
            )
            .await?;
    }

    create_session_with_gpu_retry(colab, jobs, job_id, req, gpu_retry_delay(), opts).await
}

async fn create_session_with_gpu_retry(
    colab: &dyn ColabRemoteOps,
    jobs: &JobScheduler,
    job_id: &JobId,
    req: &ColabUpRequest,
    retry_delay: Duration,
    opts: ColabCallOptions,
) -> Result<(), ComputeError> {
    let _ = jobs.append_log(
        job_id,
        "info",
        &format!("Creating Colab session '{}'", req.session),
    );
    let gpu_label = req.gpu.as_deref().unwrap_or("CPU");
    for attempt in 1..=GPU_RETRY_ATTEMPTS {
        if opts.cancel.is_cancelled() {
            return Err(ComputeError::Cancelled);
        }
        match colab
            .create_session(
                ColabSessionCreateParams {
                    session: req.session.clone(),
                    gpu: req.gpu.clone(),
                    retries: Some(3),
                },
                opts.clone(),
            )
            .await
        {
            Ok(_) => return Ok(()),
            Err(err) if err.is_cancelled() => return Err(ComputeError::Cancelled),
            Err(err) if err.is_gpu_unavailable() && attempt < GPU_RETRY_ATTEMPTS => {
                let next_attempt = attempt + 1;
                let secs = retry_delay.as_secs_f32();
                let _ = jobs.append_log(
                    job_id,
                    "warn",
                    &format!(
                        "Requested GPU ({gpu_label}) temporarily unavailable (HTTP 503). Retrying in {secs:.1}s (attempt {next_attempt}/{GPU_RETRY_ATTEMPTS})..."
                    ),
                );
                tokio::select! {
                    biased;
                    () = opts.cancel.cancelled() => return Err(ComputeError::Cancelled),
                    () = tokio::time::sleep(retry_delay) => {}
                }
            }
            Err(err) if err.is_gpu_unavailable() => {
                return Err(ComputeError::Internal(format!(
                    "Colab GPU '{gpu_label}' is currently unavailable (HTTP 503) after {GPU_RETRY_ATTEMPTS} attempts; switch GPU tier or retry later."
                )));
            }
            Err(err) => return Err(err),
        }
    }
    Err(ComputeError::Internal(format!(
        "Colab GPU '{gpu_label}' is currently unavailable (HTTP 503) after {GPU_RETRY_ATTEMPTS} attempts."
    )))
}

async fn sync_bundle_before_setup(
    colab: &dyn ColabRemoteOps,
    jobs: &JobScheduler,
    runtime: &ColabRuntimeContext,
    job_id: &JobId,
    req: &ColabUpRequest,
    call_opts: ColabCallOptions,
) -> Result<(), ComputeError> {
    if runtime.repo_root.is_none() {
        return Ok(());
    }
    let _ = jobs.append_log(
        job_id,
        "info",
        "Syncing bundled nodes and workflows to Google Drive...",
    );
    let sync_opts = LiveSyncOptions {
        session: &req.session,
        drive_root: &req.drive_root,
        remote_comfy_root: &req.remote_comfy_root,
        ssh_key_path: Some(req.key_path.to_string_lossy().into_owned()),
        workflows_only: false,
        plugins_only: false,
        restart: false,
    };
    if let Err(err) = run_live_sync_steps(colab, runtime, &sync_opts, call_opts).await {
        if err.is_cancelled() {
            return Err(ComputeError::Cancelled);
        }
        let _ = jobs.append_log(
            job_id,
            "warn",
            &format!("Pre-setup bundle sync warning: {err}"),
        );
    }
    Ok(())
}

pub(crate) async fn run_colab_deploy_steps(
    colab: &dyn ColabRemoteOps,
    jobs: &JobScheduler,
    ctx: Option<&ColabRuntimeContext>,
    job_id: &JobId,
    req: &ColabUpRequest,
    call_opts: ColabCallOptions,
) -> Result<(), ComputeError> {
    let fallback_manifest;
    let fallback_overrides = LocalOverrides::default();
    let (manifest, overrides) = if let Some(runtime) = ctx {
        sync_bundle_before_setup(colab, jobs, runtime, job_id, req, call_opts.clone()).await?;
        (&runtime.manifest, &runtime.local_overrides)
    } else {
        fallback_manifest = ColabRuntimeContext::fallback_manifest()?;
        (&fallback_manifest, &fallback_overrides)
    };

    let (stage_profile, stage_source) = resolve_stage_options(
        manifest,
        overrides,
        req.stage_profile.as_deref(),
        req.stage_source.as_deref(),
    )?;
    let deploy_spec = RemoteDeploySpec {
        drive_root: req.drive_root.clone(),
        remote_comfy_root: req.remote_comfy_root.clone(),
        remote_nvme_models: req.remote_nvme_models.clone(),
        pin_commits: req.pin_commits,
        stage_profile,
        stage_include: req.stage_include.clone(),
        stage_drive_loras: req.stage_drive_loras,
        stage_source,
        ephemeral_output: req.ephemeral,
        remote_port: req.remote_port,
        include_stager: true,
        restart_comfyui: false,
    };
    let hf_env = resolve_hf_env(ctx);

    let _ = jobs.append_log(
        job_id,
        "info",
        "Deploying ComfyUI, custom nodes, and NVMe stager on Colab...",
    );
    let setup_script = build_setup_script(manifest, overrides, &deploy_spec)?;
    let setup_res = colab
        .exec_script(
            ColabExecParams {
                session: req.session.clone(),
                script: setup_script,
                timeout_s: Some(0.0),
                env: hf_env.clone(),
                max_retries: Some(2),
                stream: Some(true),
            },
            call_opts.clone(),
        )
        .await?;
    if setup_res.exit_code != 0 || !setup_res.output.contains("SETUP_COMPLETE") {
        return Err(ComputeError::Internal(format!(
            "Remote setup failed on '{}' (exit {})",
            req.session, setup_res.exit_code
        )));
    }

    let _ = jobs.append_log(
        job_id,
        "info",
        "Linking Drive directories and starting remote ComfyUI...",
    );
    let mut link_spec = deploy_spec;
    link_spec.include_stager = false;
    let start_script = build_link_start_script(manifest, overrides, &link_spec)?;
    let start_res = colab
        .exec_script(
            ColabExecParams {
                session: req.session.clone(),
                script: start_script,
                timeout_s: Some(0.0),
                env: hf_env,
                max_retries: Some(2),
                stream: Some(true),
            },
            call_opts,
        )
        .await?;
    if start_res.exit_code != 0 || !start_res.output.contains("COMFYUI_READY") {
        return Err(ComputeError::Internal(format!(
            "Remote ComfyUI startup failed on '{}' (exit {})",
            req.session, start_res.exit_code
        )));
    }
    Ok(())
}

pub(crate) async fn wait_tunnel_comfy_ready(
    network: &NetworkHub,
    url: &str,
    timeout: Duration,
    cancel: &CancellationToken,
) -> Result<bool, ComputeError> {
    let deadline = std::time::Instant::now() + timeout;
    while std::time::Instant::now() < deadline {
        if cancel.is_cancelled() {
            return Err(ComputeError::Cancelled);
        }
        if probe_loopback_system_stats(network, url, Duration::from_secs(2))
            .await
            .is_some()
        {
            return Ok(true);
        }
        tokio::select! {
            () = tokio::time::sleep(Duration::from_secs(1)) => {}
            () = cancel.cancelled() => return Err(ComputeError::Cancelled),
        }
    }
    Ok(false)
}

pub(crate) async fn run_colab_share_cmd(
    colab: &dyn ColabRemoteOps,
    session: &str,
    remote_port: u16,
    cancel: CancellationToken,
) -> Result<String, ComputeError> {
    let script = build_share_script(remote_port);
    let out = colab
        .exec_script(
            ColabExecParams {
                session: session.to_owned(),
                script,
                timeout_s: Some(300.0),
                env: None,
                max_retries: Some(1),
                stream: Some(false),
            },
            ColabCallOptions {
                cancel,
                on_prompt: None,
                on_log: None,
            },
        )
        .await?;
    extract_share_url(&out.output)
        .filter(|_| out.exit_code == 0)
        .ok_or_else(|| {
            ComputeError::Internal(format!(
                "Share tunnel failed on '{session}' (exit {})",
                out.exit_code
            ))
        })
}

pub(crate) fn persist_tunnel(
    store: &StudioStore,
    session: &str,
    local_port: u16,
    remote_port: u16,
) -> Result<(), ComputeError> {
    save_last_colab_tunnel(
        store,
        &SavedColabTunnel {
            session: session.to_owned(),
            local_port,
            remote_port,
            updated_at: Utc::now(),
        },
    )
}

pub(crate) fn merge_untracked_colab_sessions(
    instances: &mut Vec<InstanceDescriptor>,
    sessions: Vec<ColabSessionInfo>,
) {
    for sess in sessions {
        let already = instances
            .iter()
            .any(|inst| inst.session_name.as_deref() == Some(sess.name.as_str()));
        if !already {
            let hardware = if sess.hardware.trim().is_empty() {
                Vec::new()
            } else {
                vec![InstanceHardware {
                    name: sess.hardware,
                    device_type: sess.variant,
                    vram_total_bytes: None,
                    vram_free_bytes: None,
                }]
            };
            instances.push(InstanceDescriptor {
                id: format!("colab:{}", sess.name),
                kind: InstanceKind::Colab,
                name: format!("Colab ({})", sess.name),
                url: String::new(),
                online: false,
                managed: sess.is_tracked,
                session_name: Some(sess.name),
                hardware,
                checkpoint_count: None,
                lora_count: None,
            });
        }
    }
}

pub(crate) fn to_colab_usage_summary(raw: &ColabUsageResult) -> ColabUsageSummary {
    let estimated_hours =
        (raw.rate_hourly > 0.0).then(|| (raw.balance / raw.rate_hourly * 10.0).round() / 10.0);
    ColabUsageSummary {
        balance: raw.balance,
        rate_hourly: raw.rate_hourly,
        active_assignments: raw.active_assignments,
        estimated_hours,
    }
}

pub(crate) fn build_local_config_summary(
    ctx: &ColabRuntimeContext,
    principal: &Principal,
) -> LocalConfigSummary {
    let raw_root = ctx
        .local_overrides
        .local
        .comfy_root
        .as_deref()
        .map_or("", str::trim);
    let installed = !raw_root.is_empty() && Path::new(raw_root).join("main.py").is_file();
    LocalConfigSummary {
        mode: ctx
            .local_overrides
            .local
            .mode
            .clone()
            .unwrap_or_else(|| ctx.manifest.local_defaults.mode.clone()),
        comfy_root: if principal.is_owner() {
            raw_root.to_owned()
        } else {
            String::new()
        },
        port: ctx
            .local_overrides
            .local
            .port
            .unwrap_or(ctx.manifest.local_defaults.port),
        listen: ctx
            .local_overrides
            .local
            .listen
            .clone()
            .unwrap_or_else(|| ctx.manifest.local_defaults.listen.clone()),
        installed,
    }
}

#[cfg(test)]
#[path = "colab_ops_tests.rs"]
mod tests;
