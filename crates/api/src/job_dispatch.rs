use std::path::PathBuf;
use std::sync::Arc;

use workbench_compute::{
    ColabFetchModelsRequest, ColabSyncRequest, ColabUpRequest, resolve_colab_exe,
};
use workbench_contracts::{
    ColabSyncJobPayload, ColabTrainJobPayload, ColabUpJobPayload, JobId, JobPayload,
    JobProgressSnapshot, JobResultPayload, JobSnapshot, JobStatus, Principal,
};
use workbench_core::AppServices;
use workbench_models::DownloadModelRequest;
use workbench_training::{ColabStageKind, ColabTrainingRunner};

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
        Ok(None) => {
            let _ = services.jobs.fail(
                &job_id,
                format!("Approved job kind '{:?}' has no stored payload", snap.kind),
            );
            return;
        }
        Err(err) => {
            let _ = services.jobs.fail(
                &job_id,
                format!("Failed loading approved job payload: {err}"),
            );
            return;
        }
    };

    match payload {
        JobPayload::ColabUp(req) => spawn_colab_up(services, job_id, req),
        JobPayload::ColabSync(req) => spawn_colab_sync(services, job_id, req),
        JobPayload::ColabShare {
            session,
            remote_port,
        } => spawn_colab_share(services, job_id, session, remote_port),
        JobPayload::ColabFetchModels { session, verify } => {
            spawn_colab_fetch_models(services, job_id, session, verify);
        }
        JobPayload::ModelDownload {
            model_id,
            override_url,
            use_loopback_client,
        } => spawn_model_download(
            services,
            job_id,
            model_id,
            override_url,
            use_loopback_client,
        ),
        JobPayload::ColabTrain(req) => spawn_colab_train(&services, job_id, req),
        JobPayload::ColabStage { stage, request } => {
            spawn_colab_stage(&services, job_id, stage, request);
        }
        JobPayload::LoraWatermarkScan {
            project_name,
            shas,
            threshold,
        } => spawn_watermark_scan_from_payload(services, job_id, &project_name, shas, threshold),
        JobPayload::StudioBatch { batch_id } => spawn_studio_batch(services, job_id, batch_id),
        JobPayload::NsfwScan { sha256s } => spawn_nsfw_scan(services, job_id, sha256s),
        JobPayload::LocalSync => {
            let _ = services.jobs.fail(
                &job_id,
                "Approved job kind 'LocalSync' cannot be dispatched asynchronously",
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
                &JobProgressSnapshot::WatermarkScan {
                    scanned,
                    failed,
                    total,
                },
            );
        }
        let _ = services.jobs.complete(
            &job_id,
            Some(&JobResultPayload::WatermarkScan {
                scanned,
                failed,
                total,
            }),
        );
    });
}

fn spawn_colab_up(services: Arc<AppServices>, job_id: JobId, payload: ColabUpJobPayload) {
    let key_path = if payload.key_path.trim().is_empty() {
        resolve_ssh_key_path_for(&services)
    } else {
        PathBuf::from(payload.key_path)
    };
    let colab_exe = if payload.colab_exe.trim().is_empty() {
        resolve_colab_exe(services.repo_root.as_deref(), "colab")
    } else {
        payload.colab_exe
    };

    let mut req = ColabUpRequest::new(payload.session, key_path);
    req.gpu = payload.gpu;
    req.drive_root = payload.drive_root;
    req.remote_comfy_root = payload.remote_comfy_root;
    req.remote_nvme_models = payload.remote_nvme_models;
    req.local_port = payload.local_port;
    req.remote_port = payload.remote_port;
    req.colab_exe = colab_exe;
    req.stage_profile = payload.stage_profile;
    req.stage_include = payload.stage_include;
    req.stage_drive_loras = payload.stage_drive_loras;
    req.stage_source = payload.stage_source;
    req.ephemeral = payload.ephemeral;
    req.pin_commits = payload.pin_commits;
    req.ssh_connect_timeout = payload.ssh_connect_timeout;
    req.ssh_startup_timeout = payload.ssh_startup_timeout;
    req.mount_drive = payload.mount_drive;
    req.deploy_comfyui = payload.deploy_comfyui;
    req.open_tunnel = payload.open_tunnel;
    req.pre_approved = true;

    tokio::spawn(async move {
        let _ = services.compute.execute_colab_up_job(&job_id, &req).await;
    });
}

fn spawn_colab_share(services: Arc<AppServices>, job_id: JobId, session: String, remote_port: u16) {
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
                    Some(&JobResultPayload::ColabShare {
                        url,
                        session,
                        remote_port,
                    }),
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
}

fn spawn_colab_sync(services: Arc<AppServices>, job_id: JobId, payload: ColabSyncJobPayload) {
    let key_path = payload.ssh_key_path.map(PathBuf::from).or_else(|| {
        let resolved = resolve_ssh_key_path_for(&services);
        resolved.is_file().then_some(resolved)
    });
    let req = ColabSyncRequest {
        session: payload.session,
        ssh_key_path: key_path,
        workflows_only: payload.workflows_only,
        plugins_only: payload.plugins_only,
        restart: payload.restart,
        pre_approved: true,
    };
    tokio::spawn(async move {
        let _ = services.compute.execute_colab_sync_job(&job_id, &req).await;
    });
}

fn spawn_colab_fetch_models(
    services: Arc<AppServices>,
    job_id: JobId,
    session: Option<String>,
    verify: bool,
) {
    let req = ColabFetchModelsRequest {
        session,
        verify,
        pre_approved: true,
    };
    tokio::spawn(async move {
        let _ = services
            .compute
            .execute_colab_fetch_models_job(&job_id, &req)
            .await;
    });
}

fn spawn_model_download(
    services: Arc<AppServices>,
    job_id: JobId,
    model_id: String,
    override_url: Option<String>,
    use_loopback_client: bool,
) {
    let req = DownloadModelRequest {
        model_id,
        pre_approved: true,
        override_url,
        use_loopback_client,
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

fn spawn_colab_train(services: &Arc<AppServices>, job_id: JobId, req: ColabTrainJobPayload) {
    let runner = make_training_runner(services);
    tokio::spawn(async move {
        let _ = runner.execute_train_job(&job_id, &req).await;
    });
}

fn spawn_colab_stage(
    services: &Arc<AppServices>,
    job_id: JobId,
    stage: ColabStageKind,
    req: ColabTrainJobPayload,
) {
    let runner = make_training_runner(services);
    tokio::spawn(async move {
        let _ = runner.execute_stage_job(&job_id, stage, &req).await;
    });
}

fn spawn_watermark_scan_from_payload(
    services: Arc<AppServices>,
    job_id: JobId,
    project_name: &str,
    explicit_shas: Vec<String>,
    threshold: Option<f64>,
) {
    let shas = if !explicit_shas.is_empty() {
        explicit_shas
    } else if !project_name.trim().is_empty() {
        match services
            .training
            .get_project_detail(&Principal::Owner, project_name, false)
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

fn spawn_studio_batch(services: Arc<AppServices>, job_id: JobId, batch_id: String) {
    tokio::spawn(async move {
        let _ = services
            .generation
            .execute_batch_job(&job_id, &batch_id)
            .await;
    });
}

fn spawn_nsfw_scan(services: Arc<AppServices>, job_id: JobId, sha256s: Vec<String>) {
    tokio::spawn(async move {
        let _ = services.nsfw_queue.run_scan_job(&job_id, &sha256s).await;
    });
}
