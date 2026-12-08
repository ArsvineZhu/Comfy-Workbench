use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Value, json};
use workbench_compute::{
    ColabFetchModelsRequest, ColabSyncRequest, ColabUpRequest, resolve_colab_exe,
};
use workbench_contracts::{JobId, JobKind, JobSnapshot, JobStatus, Principal};
use workbench_core::AppServices;
use workbench_models::DownloadModelRequest;
use workbench_training::{ColabStageKind, ColabTrainRequest, ColabTrainingRunner};

use crate::routes_compute_ops::resolve_ssh_key_path_for;

/// Spawns asynchronous execution for an approved job that transitioned from
/// `AwaitingApproval` -> `Queued`.
pub(crate) fn spawn_approved_job(services: Arc<AppServices>, snap: &JobSnapshot) {
    if snap.status != JobStatus::Queued {
        return;
    }
    let job_id = snap.id.clone();
    let payload = match services.jobs.payload(&job_id) {
        Ok(Some(p)) => p,
        Ok(None) => Value::Null,
        Err(err) => {
            let _ = services.jobs.fail(
                &job_id,
                format!("Failed loading approved job payload: {err}"),
            );
            return;
        }
    };

    match snap.kind {
        JobKind::ColabUp => spawn_colab_up(services, job_id, &payload),
        JobKind::ColabSync => spawn_colab_sync_or_stage(services, job_id, &payload),
        JobKind::ColabFetchModels => spawn_colab_fetch_models(services, job_id, &payload),
        JobKind::ModelDownload => spawn_model_download(services, job_id, &payload),
        JobKind::ColabTrain => spawn_colab_train(&services, job_id, payload),
        JobKind::ColabAttachTrain => spawn_colab_stage(&services, job_id, &payload),
        JobKind::LoraWatermarkScan => spawn_watermark_scan_from_payload(services, job_id, &payload),
        JobKind::StudioBatch => spawn_studio_batch(services, job_id, &payload),
        other => {
            let _ = services.jobs.fail(
                &job_id,
                format!("Approved job kind '{other:?}' cannot be dispatched asynchronously"),
            );
        }
    }
}

pub(crate) fn spawn_watermark_scan(
    services: Arc<AppServices>,
    job_id: JobId,
    shas: Vec<String>,
    threshold: Option<f64>,
) {
    tokio::spawn(async move {
        let Ok((_, cancel)) = services.jobs.mark_running(&job_id) else {
            return;
        };
        let total = shas.len();
        let mut scanned = 0_usize;
        let mut failed = 0_usize;
        for sha in &shas {
            if cancel.is_cancelled() {
                let _ = services.jobs.mark_cancelled(&job_id, None);
                return;
            }
            match services
                .vision
                .detect_watermarks(&Principal::Owner, sha, threshold, cancel.clone())
                .await
            {
                Ok(_) => scanned += 1,
                Err(err) if err.is_cancelled() => {
                    let _ = services.jobs.mark_cancelled(&job_id, None);
                    return;
                }
                Err(_) => failed += 1,
            }
            let _ = services.jobs.update_progress(
                &job_id,
                &json!({ "scanned": scanned, "failed": failed, "total": total }),
            );
        }
        let _ = services.jobs.complete(
            &job_id,
            Some(&json!({ "scanned": scanned, "failed": failed, "total": total })),
        );
    });
}

fn spawn_colab_up(services: Arc<AppServices>, job_id: JobId, payload: &Value) {
    let defaults = &services.manifest.colab_defaults;
    let overrides = &services.local_overrides.colab;
    let session = opt_str(payload, "session")
        .or_else(|| overrides.session.clone())
        .unwrap_or_else(|| defaults.session.clone());
    let key_path = opt_str(payload, "keyPath")
        .map_or_else(|| resolve_ssh_key_path_for(&services), PathBuf::from);

    let mut req = ColabUpRequest::new(session, key_path);
    req.gpu = opt_str(payload, "gpu")
        .or_else(|| overrides.gpu.clone())
        .or_else(|| Some(defaults.gpu.clone()));
    req.drive_root = opt_str(payload, "driveRoot")
        .or_else(|| overrides.drive_root.clone())
        .unwrap_or_else(|| defaults.drive_root.clone());
    req.remote_comfy_root = opt_str(payload, "remoteComfyRoot")
        .or_else(|| overrides.remote_comfy_root.clone())
        .unwrap_or_else(|| defaults.remote_comfy_root.clone());
    req.remote_nvme_models = opt_str(payload, "remoteNvmeModels")
        .or_else(|| overrides.remote_nvme_models.clone())
        .unwrap_or_else(|| defaults.remote_nvme_models.clone());
    req.local_port = opt_u16(payload, "localPort")
        .or(overrides.local_port)
        .unwrap_or(defaults.local_port);
    req.remote_port = opt_u16(payload, "remotePort")
        .or(overrides.remote_port)
        .unwrap_or(defaults.remote_port);
    req.colab_exe = opt_str(payload, "colabExe")
        .unwrap_or_else(|| resolve_colab_exe(services.repo_root.as_deref(), "colab"));
    req.stage_profile = opt_str(payload, "stageProfile")
        .or_else(|| overrides.stage_profile.clone())
        .or_else(|| Some(defaults.stage_profile.clone()));
    req.stage_source = opt_str(payload, "stageSource")
        .or_else(|| overrides.stage_source.clone())
        .or_else(|| Some(defaults.stage_source.clone()));
    req.ephemeral = opt_bool(payload, "ephemeral")
        .or(overrides.ephemeral_output)
        .unwrap_or(defaults.ephemeral_output);
    req.pin_commits = opt_bool(payload, "pinCommits")
        .or(overrides.pin_commits)
        .unwrap_or(defaults.pin_commits);
    req.ssh_connect_timeout = opt_u64(payload, "sshConnectTimeout")
        .or(overrides.ssh_connect_timeout)
        .unwrap_or(defaults.ssh_connect_timeout);
    req.ssh_startup_timeout = opt_u64(payload, "sshStartupTimeout")
        .or(overrides.ssh_startup_timeout)
        .unwrap_or(defaults.ssh_startup_timeout);
    if let Some(mount) = opt_bool(payload, "mountDrive") {
        req.mount_drive = mount;
    }
    if let Some(deploy) = opt_bool(payload, "deployComfyui") {
        req.deploy_comfyui = deploy;
    }
    if let Some(tunnel) = opt_bool(payload, "openTunnel") {
        req.open_tunnel = tunnel;
    }
    req.pre_approved = true;

    tokio::spawn(async move {
        let _ = services.compute.execute_colab_up_job(&job_id, &req).await;
    });
}

fn spawn_colab_sync_or_stage(services: Arc<AppServices>, job_id: JobId, payload: &Value) {
    if opt_str(payload, "action").as_deref() == Some("share") {
        let session = opt_str(payload, "session")
            .or_else(|| services.local_overrides.colab.session.clone())
            .unwrap_or_else(|| services.manifest.colab_defaults.session.clone());
        let remote_port = opt_u16(payload, "remotePort")
            .or(services.local_overrides.colab.remote_port)
            .unwrap_or(services.manifest.colab_defaults.remote_port);
        tokio::spawn(async move {
            let Ok((_, cancel)) = services.jobs.mark_running(&job_id) else {
                return;
            };
            match services
                .compute
                .colab_share(&Principal::Owner, &session, remote_port, cancel)
                .await
            {
                Ok(url) => {
                    let _ = services.jobs.complete(
                        &job_id,
                        Some(&json!({ "url": url, "session": session, "remotePort": remote_port })),
                    );
                }
                Err(err) if err.is_cancelled() => {
                    let _ = services.jobs.mark_cancelled(&job_id, None);
                }
                Err(err) => {
                    let _ = services.jobs.fail(&job_id, err.to_string());
                }
            }
        });
        return;
    }

    if payload.get("stage").is_some() && payload.get("request").is_some() {
        spawn_colab_stage(&services, job_id, payload);
        return;
    }

    let key_path = opt_str(payload, "sshKeyPath")
        .map(PathBuf::from)
        .or_else(|| {
            let resolved = resolve_ssh_key_path_for(&services);
            resolved.is_file().then_some(resolved)
        });
    let session = opt_str(payload, "session")
        .or_else(|| services.local_overrides.colab.session.clone())
        .unwrap_or_else(|| services.manifest.colab_defaults.session.clone());
    let req = ColabSyncRequest {
        session,
        ssh_key_path: key_path,
        workflows_only: opt_bool(payload, "workflowsOnly").unwrap_or(false),
        plugins_only: opt_bool(payload, "pluginsOnly").unwrap_or(false),
        restart: opt_bool(payload, "restart").unwrap_or(false),
        pre_approved: true,
    };
    tokio::spawn(async move {
        let _ = services.compute.execute_colab_sync_job(&job_id, &req).await;
    });
}

fn spawn_colab_fetch_models(services: Arc<AppServices>, job_id: JobId, payload: &Value) {
    let req = ColabFetchModelsRequest {
        session: opt_str(payload, "session"),
        verify: opt_bool(payload, "verify").unwrap_or(false),
        pre_approved: true,
    };
    tokio::spawn(async move {
        let _ = services
            .compute
            .execute_colab_fetch_models_job(&job_id, &req)
            .await;
    });
}

fn spawn_model_download(services: Arc<AppServices>, job_id: JobId, payload: &Value) {
    let Some(model_id) = opt_str(payload, "modelId") else {
        let _ = services
            .jobs
            .fail(&job_id, "Approved download job missing modelId");
        return;
    };
    let req = DownloadModelRequest {
        model_id,
        pre_approved: true,
        override_url: opt_str(payload, "overrideUrl"),
        use_loopback_client: opt_bool(payload, "useLoopbackClient").unwrap_or(false),
    };
    tokio::spawn(async move {
        let _ = services.models.execute_download_job(&job_id, &req).await;
    });
}

fn make_training_runner(services: &Arc<AppServices>) -> ColabTrainingRunner {
    ColabTrainingRunner::new(
        services.training.clone(),
        services.jobs.clone(),
        services.compute.colab_ops(),
        services.data_dir.join("lora_staging"),
    )
}

fn spawn_colab_train(services: &Arc<AppServices>, job_id: JobId, payload: Value) {
    let Ok(req) = serde_json::from_value::<ColabTrainRequest>(payload) else {
        let _ = services
            .jobs
            .fail(&job_id, "Approved training job payload is malformed");
        return;
    };
    let runner = make_training_runner(services);
    tokio::spawn(async move {
        let _ = runner.execute_train_job(&job_id, &req).await;
    });
}

fn spawn_colab_stage(services: &Arc<AppServices>, job_id: JobId, payload: &Value) {
    let Ok(stage) = serde_json::from_value::<ColabStageKind>(
        payload.get("stage").cloned().unwrap_or(Value::Null),
    ) else {
        let _ = services
            .jobs
            .fail(&job_id, "Approved training stage job missing stage kind");
        return;
    };
    let Ok(req) = serde_json::from_value::<ColabTrainRequest>(
        payload.get("request").cloned().unwrap_or(Value::Null),
    ) else {
        let _ = services.jobs.fail(
            &job_id,
            "Approved training stage job missing request payload",
        );
        return;
    };
    let runner = make_training_runner(services);
    tokio::spawn(async move {
        let _ = runner.execute_stage_job(&job_id, stage, &req).await;
    });
}

fn spawn_watermark_scan_from_payload(services: Arc<AppServices>, job_id: JobId, payload: &Value) {
    let threshold = payload.get("threshold").and_then(Value::as_f64);
    let explicit_shas: Vec<String> = payload
        .get("shas")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();

    let shas = if !explicit_shas.is_empty() {
        explicit_shas
    } else if let Some(project) = opt_str(payload, "projectName") {
        match services
            .training
            .get_project_detail(&Principal::Owner, &project, false)
        {
            Ok(detail) => detail
                .items
                .into_iter()
                .filter(|item| !item.excluded)
                .map(|item| item.sha256)
                .collect(),
            Err(err) => {
                let _ = services.jobs.fail(&job_id, err.to_string());
                return;
            }
        }
    } else {
        Vec::new()
    };
    spawn_watermark_scan(services, job_id, shas, threshold);
}

fn spawn_studio_batch(services: Arc<AppServices>, job_id: JobId, payload: &Value) {
    let Some(batch_id) = opt_str(payload, "batchId") else {
        let _ = services
            .jobs
            .fail(&job_id, "Approved generation job missing batchId");
        return;
    };
    tokio::spawn(async move {
        let _ = services
            .generation
            .execute_batch_job(&job_id, &batch_id)
            .await;
    });
}

fn opt_str(payload: &Value, key: &str) -> Option<String> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn opt_bool(payload: &Value, key: &str) -> Option<bool> {
    payload.get(key).and_then(Value::as_bool)
}

fn opt_u16(payload: &Value, key: &str) -> Option<u16> {
    payload
        .get(key)
        .and_then(Value::as_u64)
        .and_then(|v| u16::try_from(v).ok())
}

fn opt_u64(payload: &Value, key: &str) -> Option<u64> {
    payload.get(key).and_then(Value::as_u64)
}
