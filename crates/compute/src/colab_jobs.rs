use std::collections::BTreeMap;
use std::io::Write;
use std::path::Path;
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use flate2::Compression;
use flate2::write::GzEncoder;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    ColabDriveParams, ColabExecParams, ColabSessionCreateParams, ColabSessionStopParams,
    ColabUploadChunkedParams, JobId,
};
use workbench_platform::config::Manifest;
use workbench_platform::files::sha256_bytes;
use workbench_platform::jobs::JobScheduler;

use crate::bundled_sync::select_bundled_node_files;
use crate::colab::job_prompt_callback;
use crate::colab_ops::{ColabRuntimeContext, resolve_hf_env};
use crate::provider::{ColabCallOptions, ColabRemoteOps, ComputeError};
use crate::remote_scripts::{
    RemoteDeploySpec, build_fetch_models_script, build_link_start_script,
    build_live_sync_extract_script, bundled_node_names, resolve_stage_options,
};

const UPLOAD_PART_BYTES: u64 = 4 * 1024 * 1024;
const EXEC_B64_CHUNK_BYTES: usize = 512 * 1024;

pub(crate) struct LiveSyncOptions<'a> {
    pub session: &'a str,
    pub drive_root: &'a str,
    pub remote_comfy_root: &'a str,
    pub ssh_key_path: Option<String>,
    pub workflows_only: bool,
    pub plugins_only: bool,
    pub restart: bool,
}

pub struct LiveSyncArchive {
    pub bytes: Vec<u8>,
    pub sha256: String,
    pub workflows: Vec<String>,
    pub bundled_counts: BTreeMap<String, usize>,
}

pub fn build_live_sync_archive(
    manifest: &Manifest,
    repo_root: &Path,
    workflows_only: bool,
    plugins_only: bool,
) -> Result<LiveSyncArchive, ComputeError> {
    let mut workflows = Vec::new();
    let mut bundled_counts = BTreeMap::new();
    let mut buf = Vec::new();
    {
        let encoder = GzEncoder::new(&mut buf, Compression::default());
        let mut archive = tar::Builder::new(encoder);

        if !plugins_only {
            let wf_dir = repo_root.join("workflows");
            for name in &manifest.sync.workflows {
                let path = wf_dir.join(name);
                if path.is_file() {
                    archive.append_path_with_name(&path, format!("workflows/{name}"))?;
                    workflows.push(name.clone());
                }
            }
        }
        if !workflows_only {
            let nodes = select_bundled_node_files(manifest, repo_root)?;
            for (node_name, files) in nodes {
                bundled_counts.insert(node_name.clone(), files.len());
                for (abs_path, rel_posix) in files {
                    let arc_name = format!("local_custom_nodes/{node_name}/{rel_posix}");
                    archive.append_path_with_name(&abs_path, &arc_name)?;
                }
            }
        }
        let encoder = archive.into_inner()?;
        encoder.finish()?;
    }
    let sha256 = sha256_bytes(&buf);
    Ok(LiveSyncArchive {
        bytes: buf,
        sha256,
        workflows,
        bundled_counts,
    })
}

async fn exec_chunk_write(
    colab: &dyn ColabRemoteOps,
    session: &str,
    script: String,
    opts: ColabCallOptions,
    err_prefix: &str,
) -> Result<(), ComputeError> {
    let res = colab
        .exec_script(
            ColabExecParams {
                session: session.to_owned(),
                script,
                timeout_s: Some(60.0),
                env: None,
                max_retries: Some(2),
                stream: Some(false),
            },
            opts,
        )
        .await?;
    if res.exit_code != 0 {
        return Err(ComputeError::Internal(format!(
            "{err_prefix}: {}",
            res.output
        )));
    }
    Ok(())
}

async fn upload_via_exec_chunks(
    colab: &dyn ColabRemoteOps,
    session: &str,
    tar_bytes: &[u8],
    opts: ColabCallOptions,
) -> Result<(), ComputeError> {
    let init = "import pathlib; pathlib.Path('/tmp/_comfy_sync.tar.gz.b64').write_text('', encoding='ascii')".to_owned();
    exec_chunk_write(
        colab,
        session,
        init,
        opts.clone(),
        "Failed initializing live sync buffer",
    )
    .await?;

    let encoded = BASE64_STD.encode(tar_bytes);
    for chunk in encoded.as_bytes().chunks(EXEC_B64_CHUNK_BYTES) {
        let piece = std::str::from_utf8(chunk)
            .map_err(|err| ComputeError::Internal(format!("Invalid ASCII chunk: {err}")))?;
        let append = format!(
            "with open('/tmp/_comfy_sync.tar.gz.b64', 'a', encoding='ascii') as fh:\n    fh.write({piece:?})\n"
        );
        exec_chunk_write(
            colab,
            session,
            append,
            opts.clone(),
            "Failed writing live sync chunk",
        )
        .await?;
    }

    let decode = concat!(
        "import base64, pathlib\n",
        "src = pathlib.Path('/tmp/_comfy_sync.tar.gz.b64')\n",
        "pathlib.Path('/tmp/_comfy_sync.tar.gz').write_bytes(base64.b64decode(src.read_text(encoding='ascii')))\n",
        "src.unlink(missing_ok=True)\n",
    )
    .to_owned();
    exec_chunk_write(
        colab,
        session,
        decode,
        opts,
        "Failed finalizing live sync archive",
    )
    .await
}

async fn upload_sync_bundle(
    colab: &dyn ColabRemoteOps,
    sync_opts: &LiveSyncOptions<'_>,
    tar_bytes: &[u8],
    call_opts: ColabCallOptions,
) -> Result<Vec<String>, ComputeError> {
    let bytes_owned = tar_bytes.to_vec();
    let tmp =
        tokio::task::spawn_blocking(move || -> Result<tempfile::NamedTempFile, ComputeError> {
            let mut tmp = tempfile::Builder::new()
                .prefix("comfy_sync_")
                .suffix(".tar.gz")
                .tempfile()?;
            tmp.write_all(&bytes_owned)?;
            tmp.flush()?;
            Ok(tmp)
        })
        .await
        .map_err(|err| ComputeError::Internal(format!("sync temp file task failed: {err}")))??;
    let local_tar_path = tmp.path().to_string_lossy().into_owned();

    let upload_attempt = colab
        .upload_chunked(
            ColabUploadChunkedParams {
                session: sync_opts.session.to_owned(),
                local_path: local_tar_path,
                remote_tmp_path: "/tmp/_comfy_sync.tar.gz".to_owned(),
                part_prefix: "_comfy_sync".to_owned(),
                part_bytes: Some(UPLOAD_PART_BYTES),
                existing_parts: None,
                ssh_key_path: sync_opts.ssh_key_path.clone(),
            },
            call_opts.clone(),
        )
        .await;

    match upload_attempt {
        Ok(up) => Ok(if up.used_ssh_fallback {
            Vec::new()
        } else {
            up.part_paths
        }),
        Err(err) => {
            if call_opts.cancel.is_cancelled() || err.is_cancelled() {
                return Err(ComputeError::Cancelled);
            }
            if let Some(log) = &call_opts.on_log {
                log(format!(
                    "Chunked upload failed ({err}); falling back to colab exec transfer..."
                ));
            }
            upload_via_exec_chunks(colab, sync_opts.session, tar_bytes, call_opts).await?;
            Ok(Vec::new())
        }
    }
}

async fn restart_remote_comfy(
    colab: &dyn ColabRemoteOps,
    ctx: &ColabRuntimeContext,
    sync_opts: &LiveSyncOptions<'_>,
    call_opts: ColabCallOptions,
) -> Result<(), ComputeError> {
    let (profile, source) = resolve_stage_options(&ctx.manifest, &ctx.local_overrides, None, None)?;
    let deploy_spec = RemoteDeploySpec {
        drive_root: sync_opts.drive_root.to_owned(),
        remote_comfy_root: sync_opts.remote_comfy_root.to_owned(),
        remote_nvme_models: ctx
            .local_overrides
            .colab
            .remote_nvme_models
            .clone()
            .unwrap_or_else(|| ctx.manifest.colab_defaults.remote_nvme_models.clone()),
        pin_commits: ctx
            .local_overrides
            .colab
            .pin_commits
            .unwrap_or(ctx.manifest.colab_defaults.pin_commits),
        stage_profile: profile,
        stage_include: Vec::new(),
        stage_drive_loras: false,
        stage_source: source,
        ephemeral_output: ctx
            .local_overrides
            .colab
            .ephemeral_output
            .unwrap_or(ctx.manifest.colab_defaults.ephemeral_output),
        remote_port: ctx
            .local_overrides
            .colab
            .remote_port
            .unwrap_or(ctx.manifest.colab_defaults.remote_port),
        include_stager: false,
        restart_comfyui: true,
    };
    let restart_script =
        build_link_start_script(&ctx.manifest, &ctx.local_overrides, &deploy_spec)?;
    let restart_res = colab
        .exec_script(
            ColabExecParams {
                session: sync_opts.session.to_owned(),
                script: restart_script,
                timeout_s: Some(0.0),
                env: resolve_hf_env(Some(ctx)),
                max_retries: Some(2),
                stream: Some(true),
            },
            call_opts,
        )
        .await?;
    if restart_res.exit_code != 0 || !restart_res.output.contains("COMFYUI_READY") {
        return Err(ComputeError::Internal(format!(
            "Failed restarting ComfyUI after sync (exit {}): {}",
            restart_res.exit_code, restart_res.output
        )));
    }
    Ok(())
}

pub(crate) async fn run_live_sync_steps(
    colab: &dyn ColabRemoteOps,
    ctx: &ColabRuntimeContext,
    sync_opts: &LiveSyncOptions<'_>,
    call_opts: ColabCallOptions,
) -> Result<(Vec<String>, BTreeMap<String, usize>, bool), ComputeError> {
    let Some(repo_root) = ctx.repo_root.clone() else {
        return Err(ComputeError::NotFound(
            "Repository root unavailable for Colab live sync".to_owned(),
        ));
    };
    let manifest_clone = ctx.manifest.clone();
    let workflows_only = sync_opts.workflows_only;
    let plugins_only = sync_opts.plugins_only;
    let archive = tokio::task::spawn_blocking(move || {
        build_live_sync_archive(&manifest_clone, &repo_root, workflows_only, plugins_only)
    })
    .await
    .map_err(|err| ComputeError::Internal(format!("live sync archive task failed: {err}")))??;

    let part_paths =
        upload_sync_bundle(colab, sync_opts, &archive.bytes, call_opts.clone()).await?;
    let extract_script = build_live_sync_extract_script(
        sync_opts.drive_root,
        sync_opts.remote_comfy_root,
        &bundled_node_names(&ctx.manifest),
        sync_opts.workflows_only,
        "/tmp/_comfy_sync.tar.gz",
        &part_paths,
        &archive.sha256,
    )?;
    let extract_res = colab
        .exec_script(
            ColabExecParams {
                session: sync_opts.session.to_owned(),
                script: extract_script,
                timeout_s: Some(180.0),
                env: None,
                max_retries: Some(2),
                stream: Some(true),
            },
            call_opts.clone(),
        )
        .await?;
    if extract_res.exit_code != 0 || !extract_res.output.contains("LIVE_SYNC_APPLIED") {
        return Err(ComputeError::Internal(format!(
            "Remote live sync extract failed (exit {}): {}",
            extract_res.exit_code, extract_res.output
        )));
    }

    if sync_opts.restart {
        restart_remote_comfy(colab, ctx, sync_opts, call_opts).await?;
    }
    Ok((archive.workflows, archive.bundled_counts, sync_opts.restart))
}

pub(crate) async fn run_fetch_models_pipeline(
    colab: &dyn ColabRemoteOps,
    jobs: &JobScheduler,
    ctx: &ColabRuntimeContext,
    job_id: &JobId,
    requested_session: Option<&str>,
    verify_sha256: bool,
    cancel: CancellationToken,
) -> Result<(String, usize), ComputeError> {
    let listed = colab.list_sessions(cancel.clone()).await?;
    let mut created_temp = false;
    let session = if let Some(name) = requested_session.map(str::trim).filter(|s| !s.is_empty()) {
        if !listed.sessions.iter().any(|s| s.name == name) {
            return Err(ComputeError::NotFound(format!("Colab session '{name}'")));
        }
        name.to_owned()
    } else {
        if !listed.sessions.iter().any(|s| s.name == "fetch") {
            let _ = jobs.append_log(
                job_id,
                "info",
                "Creating free CPU session 'fetch' for Drive model sync...",
            );
            let _ = colab
                .create_session(
                    ColabSessionCreateParams {
                        session: "fetch".to_owned(),
                        gpu: None,
                        retries: Some(2),
                    },
                    ColabCallOptions {
                        cancel: cancel.clone(),
                        on_prompt: None,
                        on_log: None,
                    },
                )
                .await?;
            created_temp = true;
        }
        "fetch".to_owned()
    };

    let res = run_fetch_models_inner(
        colab,
        jobs,
        ctx,
        job_id,
        &session,
        verify_sha256,
        cancel.clone(),
    )
    .await;

    if created_temp {
        let _ = jobs.append_log(job_id, "info", "Releasing temporary 'fetch' CPU session...");
        let _ = colab
            .stop_session(
                ColabSessionStopParams {
                    session: Some("fetch".to_owned()),
                    ..ColabSessionStopParams::default()
                },
                CancellationToken::new(),
            )
            .await;
    }
    res
}

async fn run_fetch_models_inner(
    colab: &dyn ColabRemoteOps,
    jobs: &JobScheduler,
    ctx: &ColabRuntimeContext,
    job_id: &JobId,
    session: &str,
    verify_sha256: bool,
    cancel: CancellationToken,
) -> Result<(String, usize), ComputeError> {
    let drive_root = ctx
        .local_overrides
        .colab
        .drive_root
        .clone()
        .unwrap_or_else(|| ctx.manifest.colab_defaults.drive_root.clone());
    let jobs_log = jobs.clone();
    let jid_log = job_id.clone();
    let opts = ColabCallOptions {
        cancel: cancel.clone(),
        on_prompt: Some(job_prompt_callback(jobs.clone(), job_id.clone())),
        on_log: Some(Arc::new(move |msg| {
            let _ = jobs_log.append_log(&jid_log, "info", &msg);
        })),
    };

    let checked = colab
        .check_drive(
            ColabDriveParams {
                session: session.to_owned(),
                drive_root: drive_root.clone(),
            },
            cancel,
        )
        .await?;
    if !checked.mounted {
        let _ = jobs.append_log(job_id, "info", "Mounting Google Drive...");
        let mounted = colab
            .mount_drive(
                ColabDriveParams {
                    session: session.to_owned(),
                    drive_root: drive_root.clone(),
                },
                opts.clone(),
            )
            .await?;
        if !mounted.mounted {
            return Err(ComputeError::Internal(
                "Google Drive did not mount cleanly".to_owned(),
            ));
        }
    }

    let script = build_fetch_models_script(
        &ctx.manifest,
        &ctx.local_overrides,
        &drive_root,
        verify_sha256,
    )?;
    let exec_res = colab
        .exec_script(
            ColabExecParams {
                session: session.to_owned(),
                script,
                timeout_s: Some(0.0),
                env: resolve_hf_env(Some(ctx)),
                max_retries: Some(2),
                stream: Some(true),
            },
            opts,
        )
        .await?;
    if exec_res.exit_code != 0 {
        return Err(ComputeError::Internal(format!(
            "fetch-models failed (exit {})",
            exec_res.exit_code
        )));
    }
    let count = ctx
        .manifest
        .models
        .iter()
        .filter(|m| matches!(m.source.as_str(), "hf" | "url"))
        .count();
    Ok((session.to_owned(), count))
}
