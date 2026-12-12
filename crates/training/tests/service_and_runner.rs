use std::io::Cursor;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use image::{ImageFormat, Rgb, RgbImage};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;
use workbench_assets::AssetService;
use workbench_auth::{AuthError, AuthService, CreateGrantRequest, MediaUrlSigner};
use workbench_compute::{BoxFuture, ColabCallOptions, ColabRemoteOps, ComputeError};
use workbench_contracts::{
    AccessLevel, AgentCapability, AgentProposalStatus, ColabClearSshParams, ColabClearSshResult,
    ColabDriveParams, ColabDriveResult, ColabExecParams, ColabExecResult, ColabKernelDeleteParams,
    ColabKernelDeleteResult, ColabKernelListParams, ColabKernelListResult,
    ColabKernelStartBgParams, ColabKernelStartBgResult, ColabSessionCreateParams,
    ColabSessionCreateResult, ColabSessionInfo, ColabSessionStopParams, ColabSessionStopResult,
    ColabSessionsListResult, ColabUploadChunkedParams, ColabUploadChunkedResult,
    ColabVisionBatchParams, ColabVisionBatchResult, JobStatus, LoraPreset, MediaPolicy,
    PredictionType, Principal, ResourceKind,
};
use workbench_platform::events::EventBus;
use workbench_platform::jobs::JobScheduler;
use workbench_platform::store::StudioStore;
use workbench_training::{
    ColabTrainRequest, ColabTrainingRunner, CreateProjectRequest, LoraProjectConfig, TrainingError,
    TrainingService, UpsertItemRequest,
};

fn make_png_bytes(r: u8, g: u8, b: u8) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let img = RgbImage::from_pixel(64, 64, Rgb([r, g, b]));
    let mut buf = Cursor::new(Vec::new());
    img.write_to(&mut buf, ImageFormat::Png)?;
    Ok(buf.into_inner())
}

struct TestHarness {
    store: StudioStore,
    events: EventBus,
    auth: AuthService,
    assets: AssetService,
    training: TrainingService,
}

fn setup_training(dir: &std::path::Path) -> Result<TestHarness, Box<dyn std::error::Error>> {
    let store = StudioStore::open_in_memory()?;
    let events = EventBus::new(64);
    let auth = AuthService::new(store.clone(), events.clone());
    let signer = MediaUrlSigner::from_secret_bytes(b"test-signing-key-32-bytes-long!!");
    let assets = AssetService::new(
        dir,
        store.clone(),
        auth.clone(),
        events.clone(),
        signer.clone(),
    );
    let training = TrainingService::new(store.clone(), auth.clone(), assets.clone(), signer);
    Ok(TestHarness {
        store,
        events,
        auth,
        assets,
        training,
    })
}

#[test]
fn project_crud_slug_rejection_agent_redaction_and_staged_proposals()
-> Result<(), Box<dyn std::error::Error>> {
    let tmp = TempDir::new()?;
    let h = setup_training(tmp.path())?;
    let auth = &h.auth;
    let assets = &h.assets;
    let training = &h.training;

    // Windows reserved device name rejected
    let bad_req = CreateProjectRequest {
        name: "CON".to_owned(),
        preset: LoraPreset::Locon,
        base_model: "base.safetensors".to_owned(),
        prediction_type: PredictionType::Eps,
        trigger_word: "alice".to_owned(),
        config: LoraProjectConfig::default(),
    };
    assert!(matches!(
        training.create_project(&Principal::Owner, &bad_req),
        Err(TrainingError::File(_))
    ));

    // Create valid project & add asset
    let ok_req = CreateProjectRequest {
        name: "alice_v1".to_owned(),
        ..bad_req
    };
    let created = training.create_project(&Principal::Owner, &ok_req)?;
    assert_eq!(created.name, "alice_v1");

    let asset = assets.import_bytes(&make_png_bytes(220, 180, 160)?)?;
    training.upsert_item(
        &Principal::Owner,
        "alice_v1",
        &UpsertItemRequest {
            sha256: asset.sha256.clone(),
            group_folder: "portraits".to_owned(),
            caption_override: Some("alice, 1girl, smile".to_owned()),
            excluded: false,
            mask_rects: Vec::new(),
        },
    )?;

    // Mint agent token with LoraRead + LoraWrite
    let minted = auth.mint_token(
        "lora-auditor",
        vec![AgentCapability::LoraRead, AgentCapability::LoraWrite],
        None,
    )?;
    let agent = Principal::Agent {
        token_id: minted.summary.id.clone(),
        capabilities: minted.summary.capabilities.clone(),
        expires_at: None,
    };

    // Default-deny before grant
    assert!(training.list_projects(&agent)?.is_empty());
    assert!(matches!(
        training.get_project_detail(&agent, "alice_v1", false),
        Err(TrainingError::Auth(AuthError::GrantRequired(_)))
    ));

    // Grant MetadataOnly + Propose on alice_v1
    let _ = auth.grant_resource(CreateGrantRequest {
        token_id: minted.summary.id,
        resource_kind: ResourceKind::LoraProject,
        resource_id: "alice_v1".to_owned(),
        access_level: AccessLevel::Propose,
        media_policy: MediaPolicy::MetadataOnly,
        expires_at: None,
    })?;

    let detail = training.get_project_detail(&agent, "alice_v1", false)?;
    assert!(detail.redacted);
    assert_eq!(detail.items.len(), 1);
    assert!(detail.items[0].redacted);
    assert!(detail.items[0].media_url.is_none());
    assert!(detail.items[0].thumb_url.is_none());
    assert_eq!(detail.items[0].effective_caption, "alice, 1girl, smile");

    // Agent stages caption edit proposal; Owner applies it
    let proposal = training.propose_caption_edit(
        &agent,
        "alice_v1",
        &asset.sha256,
        "alice, 1girl, sunlit smile, outdoors",
        "Add lighting cue",
    )?;
    assert_eq!(proposal.status, AgentProposalStatus::Pending);

    let applied = training.apply_caption_proposal(&Principal::Owner, &proposal.id)?;
    assert_eq!(applied.status, AgentProposalStatus::Applied);

    let owner_detail = training.get_project_detail(&Principal::Owner, "alice_v1", false)?;
    assert!(!owner_detail.redacted);
    assert_eq!(
        owner_detail.items[0].effective_caption,
        "alice, 1girl, sunlit smile, outdoors"
    );
    assert!(owner_detail.items[0].auto_tags.is_empty());
    assert!(owner_detail.plan_summary.is_none());
    Ok(())
}

#[derive(Default)]
struct MockColab {
    calls: Mutex<Vec<String>>,
    drive_roots: Mutex<Vec<String>>,
    extract_scripts: Mutex<Vec<String>>,
    kernel_codes: Mutex<Vec<String>>,
    poll_count: Mutex<u32>,
    listed_sessions: Vec<ColabSessionInfo>,
}

impl MockColab {
    fn record(&self, label: &str) {
        if let Ok(mut guard) = self.calls.lock() {
            guard.push(label.to_owned());
        }
    }

    fn snapshot_calls(&self) -> Vec<String> {
        self.calls.lock().map(|g| g.clone()).unwrap_or_default()
    }
}

impl ColabRemoteOps for MockColab {
    fn list_sessions(
        &self,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabSessionsListResult, ComputeError>> {
        self.record("list_sessions");
        let sessions = self.listed_sessions.clone();
        Box::pin(async move { Ok(ColabSessionsListResult { sessions }) })
    }

    fn create_session(
        &self,
        params: ColabSessionCreateParams,
        _opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabSessionCreateResult, ComputeError>> {
        self.record("create_session");
        Box::pin(async move {
            Ok(ColabSessionCreateResult {
                session: ColabSessionInfo {
                    name: params.session,
                    endpoint: "m-s-mock".to_owned(),
                    hardware: params.gpu.unwrap_or_else(|| "L4".to_owned()),
                    shape: "standard".to_owned(),
                    variant: "GPU".to_owned(),
                    is_tracked: true,
                },
            })
        })
    }

    fn stop_session(
        &self,
        _params: ColabSessionStopParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabSessionStopResult, ComputeError>> {
        Box::pin(async move { Ok(ColabSessionStopResult { stopped: true }) })
    }

    fn check_drive(
        &self,
        params: ColabDriveParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabDriveResult, ComputeError>> {
        self.record("check_drive");
        if let Ok(mut guard) = self.drive_roots.lock() {
            guard.push(params.drive_root);
        }
        Box::pin(async move { Ok(ColabDriveResult { mounted: false }) })
    }

    fn mount_drive(
        &self,
        params: ColabDriveParams,
        _opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabDriveResult, ComputeError>> {
        self.record("mount_drive");
        if let Ok(mut guard) = self.drive_roots.lock() {
            guard.push(params.drive_root);
        }
        Box::pin(async move { Ok(ColabDriveResult { mounted: true }) })
    }

    fn exec_script(
        &self,
        params: ColabExecParams,
        _opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabExecResult, ComputeError>> {
        let output = if params.script.contains("LORA_EXTRACT_OK") {
            self.record("extract_dataset");
            if let Ok(mut guard) = self.extract_scripts.lock() {
                guard.push(params.script);
            }
            "LORA_EXTRACT_OK\n".to_owned()
        } else if params.script.contains("LORA_PROBE_BEGIN") {
            self.record("runtime_probe");
            "LORA_PROBE_BEGIN\n{\"driveMounted\":true,\"venvReady\":false,\"sdScriptsReady\":false,\"baseModelReady\":true,\"baseModelPath\":\"/content/models_nvme/checkpoints/base.safetensors\",\"gpuName\":\"L4\",\"vramUsedMiB\":1024,\"vramFreeMiB\":23552,\"vramTotalMiB\":24576,\"comfyRunning\":false,\"comfyQueueRunning\":0,\"trainRunning\":false,\"remoteCheckpoints\":[\"alice_locon-000010.safetensors\",\"alice_locon.safetensors\"]}\nLORA_PROBE_END\n".to_owned()
        } else if params.script.contains("LORA_SETUP_OK") {
            self.record("setup_train_env");
            "LORA_SETUP_OK\n".to_owned()
        } else if params.script.contains("LORA_POLL_BEGIN") {
            self.record("poll");
            let count = {
                let mut g = self.poll_count.lock().ok();
                if let Some(ref mut c) = g {
                    **c += 1;
                    **c
                } else {
                    1
                }
            };
            if count == 1 {
                "LORA_POLL_BEGIN\n{\"running\":true,\"pid\":1234,\"exitCode\":null,\"nextOffset\":100,\"chunk\":\"epoch 1/2\\nsteps: 50%|█████| 50/100 [00:10<00:10, 0.2s/it, avr_loss=0.11]\\n\"}\nLORA_POLL_END\n".to_owned()
            } else {
                "LORA_POLL_BEGIN\n{\"running\":false,\"pid\":1234,\"exitCode\":0,\"nextOffset\":200,\"chunk\":\"epoch 2/2\\nsteps: 100%|██████████| 100/100 [00:20<00:00, 0.2s/it, avr_loss=0.07]\\nsaving checkpoint: alice_locon.safetensors\\n\"}\nLORA_POLL_END\n".to_owned()
            }
        } else if params.script.contains("LORA_DEPLOY_BEGIN") {
            self.record("deploy_lora");
            "LORA_DEPLOY_BEGIN\n{\"deployed\":\"alice_locon.safetensors\"}\nLORA_DEPLOY_END\n"
                .to_owned()
        } else {
            String::new()
        };
        Box::pin(async move {
            Ok(ColabExecResult {
                exit_code: 0,
                output,
            })
        })
    }

    fn upload_chunked(
        &self,
        params: ColabUploadChunkedParams,
        _opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabUploadChunkedResult, ComputeError>> {
        self.record("upload_chunked");
        Box::pin(async move {
            Ok(ColabUploadChunkedResult {
                part_paths: vec![format!("/content/{}.part0000", params.part_prefix)],
                used_ssh_fallback: false,
            })
        })
    }

    fn list_kernels(
        &self,
        _params: ColabKernelListParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabKernelListResult, ComputeError>> {
        Box::pin(async {
            Ok(ColabKernelListResult {
                kernels: Vec::new(),
            })
        })
    }

    fn delete_kernel(
        &self,
        _params: ColabKernelDeleteParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabKernelDeleteResult, ComputeError>> {
        Box::pin(async move { Ok(ColabKernelDeleteResult { deleted: true }) })
    }

    fn start_bg_kernel(
        &self,
        params: ColabKernelStartBgParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabKernelStartBgResult, ComputeError>> {
        self.record("start_bg_kernel");
        if let Ok(mut guard) = self.kernel_codes.lock() {
            guard.push(params.code);
        }
        Box::pin(async {
            Ok(ColabKernelStartBgResult {
                kernel_id: "kern-1".to_owned(),
                output: "LORA_DETACHED_PID 1234".to_owned(),
            })
        })
    }

    fn vision_batch(
        &self,
        params: ColabVisionBatchParams,
        _opts: ColabCallOptions,
    ) -> BoxFuture<'_, Result<ColabVisionBatchResult, ComputeError>> {
        Box::pin(async move {
            Ok(ColabVisionBatchResult {
                session: params.session.unwrap_or_default(),
                results: std::collections::BTreeMap::new(),
            })
        })
    }

    fn clear_ssh_sessions(
        &self,
        _params: ColabClearSshParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<ColabClearSshResult, ComputeError>> {
        Box::pin(async { Ok(ColabClearSshResult { cleared: 0 }) })
    }
}

fn seed_alice_project(
    training: &TrainingService,
    assets: &AssetService,
) -> Result<String, Box<dyn std::error::Error>> {
    let _ = training.create_project(
        &Principal::Owner,
        &CreateProjectRequest {
            name: "alice".to_owned(),
            preset: LoraPreset::Locon,
            base_model: "base.safetensors".to_owned(),
            prediction_type: PredictionType::Eps,
            trigger_word: "alice_char".to_owned(),
            config: LoraProjectConfig::default(),
        },
    )?;
    let asset = assets.import_bytes(&make_png_bytes(230, 190, 170)?)?;
    let sha = asset.sha256.clone();
    training.upsert_item(
        &Principal::Owner,
        "alice",
        &UpsertItemRequest {
            sha256: asset.sha256,
            group_folder: "main".to_owned(),
            caption_override: Some("alice_char, 1girl, portrait".to_owned()),
            excluded: false,
            mask_rects: Vec::new(),
        },
    )?;
    Ok(sha)
}

fn assert_colab_launch_artifacts(
    mock_colab: &MockColab,
    tmp_root: &std::path::Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let drive_roots = mock_colab
        .drive_roots
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    assert_eq!(
        drive_roots,
        vec![
            "/content/drive/MyDrive/ComfyUI_Cloud".to_owned(),
            "/content/drive/MyDrive/ComfyUI_Cloud".to_owned()
        ]
    );
    let extract_scripts = mock_colab
        .extract_scripts
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    assert_eq!(extract_scripts.len(), 1);
    assert!(extract_scripts[0].contains("lora_alice_part_.part0000"));
    assert!(
        extract_scripts[0].contains("/content/drive/MyDrive/ComfyUI_Cloud/lora/projects/alice")
    );

    let kernel_codes = mock_colab
        .kernel_codes
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    assert_eq!(kernel_codes.len(), 1);
    for needle in [
        "workbench_worker.colab.remote.run_train",
        "--train-config",
        "--base-model",
        "--steps-per-epoch",
        "--max-train-epochs",
        "--total-steps",
        "/content/drive/MyDrive/ComfyUI_Cloud/lora/projects/alice/04_output/train_config.toml",
    ] {
        assert!(kernel_codes[0].contains(needle), "missing {needle}");
    }
    assert!(!kernel_codes[0].contains("--preset"));
    assert!(!kernel_codes[0].contains("ComfyUI_Workbench"));

    let staged_cfg =
        std::fs::read_to_string(tmp_root.join("staging/alice/04_output/train_config.toml"))?;
    assert!(staged_cfg.contains(
        "dataset_config = \"/content/drive/MyDrive/ComfyUI_Cloud/lora/projects/alice/04_output/dataset.toml\""
    ));
    let staged_ds = std::fs::read_to_string(tmp_root.join("staging/alice/04_output/dataset.toml"))?;
    assert!(staged_ds.contains("/content/lora_work/alice/dataset/1_subject"));
    Ok(())
}

#[tokio::test]
async fn colab_training_state_machine_and_agent_approval_gate()
-> Result<(), Box<dyn std::error::Error>> {
    let tmp = TempDir::new()?;
    let data_dir = tmp.path().join("data");
    let h = setup_training(&data_dir)?;
    let store = h.store;
    let events = h.events;
    let auth = h.auth;
    let assets = h.assets;
    let training = h.training;
    let jobs = JobScheduler::new(store.clone(), events.clone());
    let _ = seed_alice_project(&training, &assets)?;

    let minted = auth.mint_token("trainer-bot", vec![AgentCapability::LoraWrite], None)?;
    let agent = Principal::Agent {
        token_id: minted.summary.id.clone(),
        capabilities: minted.summary.capabilities.clone(),
        expires_at: None,
    };
    let _ = auth.grant_resource(CreateGrantRequest {
        token_id: minted.summary.id,
        resource_kind: ResourceKind::LoraProject,
        resource_id: "alice".to_owned(),
        access_level: AccessLevel::Run,
        media_policy: MediaPolicy::MetadataOnly,
        expires_at: None,
    })?;

    let training_probe = training.clone();
    let mock_colab = Arc::new(MockColab::default());
    let runner = ColabTrainingRunner::new(
        training,
        jobs.clone(),
        mock_colab.clone(),
        tmp.path().join("staging"),
    )
    .with_poll_interval(Duration::from_millis(5));

    let req = ColabTrainRequest {
        project_name: "alice".to_owned(),
        session: None,
        gpu: "L4".to_owned(),
        preset: Some(LoraPreset::Locon),
        resume: false,
        target_steps: Some(100),
        auto_deploy: true,
        drive_root: None,
        lora_root: None,
        allow_untagged: false,
        checkpoint_name: None,
    };

    // Agent enqueue MUST enter AwaitingApproval
    let pending = runner.enqueue_train_job(&agent, &req)?;
    assert_eq!(pending.status, JobStatus::AwaitingApproval);

    // Owner approves -> transitions to Queued
    let approved = jobs.approve(&pending.id)?;
    assert_eq!(approved.status, JobStatus::Queued);

    // Execute full state machine
    let outcome = runner.execute_train_job(&approved.id, &req).await?;
    assert_eq!(outcome.prepared_count, 1);
    assert_eq!(
        outcome.deployed_checkpoint.as_deref(),
        Some("alice_locon.safetensors")
    );

    let finished = jobs
        .snapshot(&approved.id)?
        .ok_or("missing finished job snapshot")?;
    assert_eq!(finished.status, JobStatus::Succeeded);

    let calls = mock_colab.snapshot_calls();
    assert_eq!(
        calls,
        vec![
            "list_sessions",
            "create_session",
            "check_drive",
            "mount_drive",
            "runtime_probe",
            "upload_chunked",
            "extract_dataset",
            "setup_train_env",
            "start_bg_kernel",
            "poll",
            "poll",
            "deploy_lora",
        ]
    );
    assert_colab_launch_artifacts(&mock_colab, tmp.path())?;
    drop(training_probe);
    Ok(())
}

#[tokio::test]
async fn colab_readiness_probe_parses_checkpoints_and_vram()
-> Result<(), Box<dyn std::error::Error>> {
    let tmp = TempDir::new()?;
    let h = setup_training(&tmp.path().join("data"))?;
    let _ = seed_alice_project(&h.training, &h.assets)?;

    let probe_colab = Arc::new(MockColab {
        listed_sessions: vec![ColabSessionInfo {
            name: "comfy-l4".to_owned(),
            endpoint: "m-s-comfy-l4".to_owned(),
            hardware: "L4".to_owned(),
            shape: "standard".to_owned(),
            variant: "GPU".to_owned(),
            is_tracked: true,
        }],
        ..MockColab::default()
    });
    let jobs = JobScheduler::new(h.store, h.events);
    let runner_probe =
        ColabTrainingRunner::new(h.training, jobs, probe_colab, tmp.path().join("staging"));
    let readiness = runner_probe
        .check_readiness(
            &Principal::Owner,
            "alice",
            Some("comfy-l4"),
            None,
            None,
            CancellationToken::new(),
        )
        .await?;
    assert!(readiness.session_available);
    assert!(readiness.base_model_ready);
    assert_eq!(readiness.vram_used_mib, 1024);
    assert_eq!(readiness.vram_free_mib, 23_552);
    assert_eq!(
        readiness.remote_checkpoints,
        vec![
            "alice_locon-000010.safetensors".to_owned(),
            "alice_locon.safetensors".to_owned()
        ]
    );
    Ok(())
}
