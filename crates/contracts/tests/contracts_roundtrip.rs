#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;

use chrono::Utc;
use workbench_contracts::{
    AccessLevel, ActiveInstanceRequest, AgentCapability, AgentProposalPatch, ApiError,
    ApiErrorDetails, AssetDetail, AssetNsfwVerdict, AssetSummary, AssetUserTag, AssetUserTagState,
    AuthSessionRequest, AuthSessionResponse, CancelParams, ColabAuthState, ColabTrainOutcome,
    ComputeStatusSummary, CreateGrantPayload, CreateProposalPayload, DictionaryEntryDto,
    DictionaryLintRequest, DictionaryLookupRequest, DomainEvent, ErrorCode, GrantRequiredDetails,
    InstanceDescriptor, InstanceKind, JobApprovePayload, JobId, JobInputPayload, JobKind,
    JobProgressSnapshot, JobResultPayload, JobStatus, LintDiagnostic, LintSeverity,
    LoraConfigPatch, LoraPreset, MediaPolicy, MediaSignedUrls, MintTokenRequest, ModelEntry,
    ModelVerifyStatus, NullablePatch, OutputStageInfo, PredictionType, Principal,
    PromptReplyParams, QuickTagGroup, ResourceKind, RpcError, RpcErrorData, RpcId, RpcNotification,
    RpcRequest, RpcResponse, RunParamsSnapshot, Sensitivity, SettingsChoiceSpec, SettingsMap,
    SettingsSchema, StageCatalog, SubmitGenerationRequest, SystemInfoResponse, TaggedEvent,
    TunnelStatus, UpdateLoraProjectItemPayload, VisionAnalyzeRequest, VisionDetectWatermarksResult,
    WatermarkBox, WorkerErrorCode, WorkflowCompileRequest, WorkflowSummary,
};

#[test]
fn api_error_wire_shape_matches_spec() {
    let details = GrantRequiredDetails {
        resource_kind: ResourceKind::Scene,
        resource_id: "scene-42".to_owned(),
        suggested_access: AccessLevel::Propose,
    };
    let err = ApiError::grant_required(&details, "Grant required for scene");
    let json = serde_json::to_value(&err).unwrap();

    assert_eq!(json["code"], "GRANT_REQUIRED");
    assert_eq!(json["retryable"], false);
    assert_eq!(json["details"]["resourceKind"], "scene");
    assert_eq!(json["details"]["resourceId"], "scene-42");
    assert_eq!(json["details"]["suggestedAccess"], "propose");

    let decoded: ApiError = serde_json::from_value(json).unwrap();
    assert_eq!(decoded.code, ErrorCode::GrantRequired);
}

#[test]
fn principal_and_domain_event_wire_shapes() {
    let agent = Principal::Agent {
        token_id: "tok-1".to_owned(),
        capabilities: vec![AgentCapability::MetaRead, AgentCapability::ScenePropose],
        expires_at: None,
    };
    let agent_json = serde_json::to_value(&agent).unwrap();
    assert_eq!(agent_json["kind"], "agent");
    assert_eq!(agent_json["tokenId"], "tok-1");
    assert_eq!(agent_json["capabilities"][1], "scenePropose");

    let tagged = TaggedEvent {
        id: 7,
        timestamp_ms: Utc::now().timestamp_millis(),
        resource_ref: None,
        sensitivity: Sensitivity::Public,
        event: DomainEvent::JobStateChanged {
            job_id: JobId::from("job-1"),
            kind: JobKind::ModelDownload,
            status: JobStatus::AwaitingApproval,
            error: None,
            pending_prompt: None,
        },
    };
    let ev_json = serde_json::to_value(&tagged).unwrap();
    assert_eq!(ev_json["event"]["type"], "job_state_changed");
    assert_eq!(ev_json["event"]["jobId"], "job-1");
    assert_eq!(ev_json["event"]["status"], "awaitingApproval");
}

#[test]
fn worker_rpc_envelopes_round_trip() {
    let req = RpcRequest::new(
        RpcId::Number(3),
        "vision.detect_watermarks",
        serde_json::json!({ "imagePath": "/tmp/a.png", "modelPath": "/tmp/yolo.onnx" }),
    );
    let raw_req = serde_json::to_string(&req).unwrap();
    let parsed_req: RpcRequest = serde_json::from_str(&raw_req).unwrap();
    assert_eq!(parsed_req, req);

    let resp = RpcResponse {
        jsonrpc: "2.0".to_owned(),
        id: RpcId::Number(3),
        result: None,
        error: Some(RpcError {
            code: -32001,
            message: "GPU unavailable".to_owned(),
            data: Some(RpcErrorData {
                error_code: WorkerErrorCode::GpuUnavailable,
                details: Some(serde_json::json!({ "gpu": "L4" })),
            }),
        }),
    };
    let resp_json = serde_json::to_value(&resp).unwrap();
    assert_eq!(resp_json["error"]["data"]["errorCode"], "GPU_UNAVAILABLE");

    let reply_notif = RpcNotification::PromptReply(PromptReplyParams {
        prompt_id: "p1".to_owned(),
        reply: "ok".to_owned(),
        cancelled: false,
    });
    let reply_json = serde_json::to_value(&reply_notif).unwrap();
    assert_eq!(reply_json["method"], "$/prompt_reply");
    assert_eq!(reply_json["params"]["promptId"], "p1");
    assert_eq!(reply_json["params"]["reply"], "ok");

    let cancel_notif = RpcNotification::Cancel(CancelParams {
        id: RpcId::String("req-9".to_owned()),
    });
    let cancel_json = serde_json::to_value(&cancel_notif).unwrap();
    assert_eq!(cancel_json["method"], "$/cancel");
    assert_eq!(cancel_json["params"]["id"], "req-9");

    let wm = VisionDetectWatermarksResult {
        boxes: vec![WatermarkBox {
            x: 0.1,
            y: 0.2,
            w: 0.3,
            h: 0.4,
            confidence: 0.91,
        }],
        providers_used: vec!["CPUExecutionProvider".to_owned()],
    };
    let wm_json = serde_json::to_value(&wm).unwrap();
    assert_eq!(wm_json["providersUsed"][0], "CPUExecutionProvider");
}

#[test]
fn domain_dtos_round_trip_camel_case() {
    let now = Utc::now();
    let asset = AssetDetail {
        summary: AssetSummary {
            sha256: "a".repeat(64),
            width: 1024,
            height: 1536,
            mime_type: "image/png".to_owned(),
            size_bytes: 12345,
            created_at: now,
            updated_at: now,
            in_vision_workspace: true,
            nsfw: Some(AssetNsfwVerdict {
                is_nsfw: false,
                level: "safe".to_owned(),
                score: 0.02,
                source: "pixai".to_owned(),
                updated_at: now,
            }),
        },
        tags: vec![],
        user_tags: vec![AssetUserTag {
            tag: "solo".to_owned(),
            state: AssetUserTagState::Added,
            updated_at: now,
        }],
        palettes: vec![],
        character_colors: vec!["#112233".to_owned()],
        redacted: false,
        media_url: None,
        thumb_url: None,
    };
    let asset_json = serde_json::to_value(&asset).unwrap();
    assert_eq!(asset_json["summary"]["mimeType"], "image/png");
    assert_eq!(asset_json["userTags"][0]["state"], "added");
    assert!(asset_json.get("mediaUrl").is_none());

    let model = ModelEntry {
        id: "m1".to_owned(),
        name: "Model 1".to_owned(),
        kind: "comfy".to_owned(),
        group: "core".to_owned(),
        sub_dest: "checkpoints".to_owned(),
        save_as: "m1.safetensors".to_owned(),
        source: "hf".to_owned(),
        expected_bytes: Some(1024),
        expected_sha256: Some("b".repeat(64)),
        actual_bytes: None,
        actual_sha256: None,
        status: ModelVerifyStatus::Missing,
        optional: false,
    };
    let model_json = serde_json::to_value(&model).unwrap();
    assert_eq!(model_json["status"], "MISSING");
    assert_eq!(model_json["saveAs"], "m1.safetensors");
}

#[test]
fn dictionary_workflow_and_generation_dtos_round_trip() {
    let dict = DictionaryEntryDto {
        tag: "1girl".to_owned(),
        zh: "1个女孩".to_owned(),
        category: 0,
        post_count: 5_000_000,
        aliases: vec!["one_girl".to_owned()],
        group: "subject".to_owned(),
        is_nsfw: false,
    };
    let dict_json = serde_json::to_value(&dict).unwrap();
    assert_eq!(dict_json["postCount"], 5_000_000);
    assert_eq!(dict_json["isNsfw"], false);

    let diag = LintDiagnostic {
        rule_id: "conflict".to_owned(),
        severity: LintSeverity::Warning,
        message: "Conflicting tags".to_owned(),
        tag: Some("day".to_owned()),
        suggestion: None,
    };
    assert_eq!(serde_json::to_value(&diag).unwrap()["severity"], "warning");

    let wf = WorkflowSummary {
        name: "NoobAI-VPred-V1.json".to_owned(),
        title: "NoobAI VPred".to_owned(),
        control_count: 12,
        output_stages: vec![OutputStageInfo {
            node_id: "9".to_owned(),
            stage: "final".to_owned(),
        }],
    };
    assert_eq!(serde_json::to_value(&wf).unwrap()["controlCount"], 12);

    let submit = SubmitGenerationRequest {
        request_id: None,
        workflow_name: "NoobAI-VPred-V1.json".to_owned(),
        title: None,
        collection_id: None,
        scene_id: None,
        positive: "1girl".to_owned(),
        negative: "bad anatomy".to_owned(),
        overrides: BTreeMap::new(),
        input_assets: BTreeMap::new(),
        random_seed: true,
        seed: None,
        batch_size: Some(1),
        instance_url: None,
    };
    assert_eq!(
        serde_json::to_value(&submit).unwrap()["workflowName"],
        "NoobAI-VPred-V1.json"
    );
}

#[test]
fn compute_vision_and_training_dtos_round_trip() {
    let summary = ComputeStatusSummary {
        active: Some(InstanceDescriptor {
            id: "local:8188".to_owned(),
            kind: InstanceKind::Local,
            name: "Local ComfyUI".to_owned(),
            url: "http://127.0.0.1:8188".to_owned(),
            online: true,
            managed: false,
            session_name: None,
            hardware: vec![],
            checkpoint_count: Some(2),
            lora_count: Some(5),
        }),
        instances: vec![],
        tunnel: TunnelStatus::default(),
        colab_auth: ColabAuthState::default(),
        colab_usage: None,
        colab_usage_error: None,
        local_config: None,
        local_managed_running: false,
        stage_catalog: StageCatalog::default(),
    };
    let s_json = serde_json::to_value(&summary).unwrap();
    assert_eq!(s_json["active"]["kind"], "local");
    assert_eq!(s_json["localManagedRunning"], false);

    let vision_req = VisionAnalyzeRequest::default();
    let v_json = serde_json::to_value(&vision_req).unwrap();
    assert_eq!(v_json["useSubjectMask"], true);
    assert_eq!(v_json["preferCloud"], false);

    assert_eq!(serde_json::to_value(LoraPreset::Locon).unwrap(), "locon");
    assert_eq!(
        serde_json::to_value(PredictionType::Vpred).unwrap(),
        "vpred"
    );
}

#[test]
fn settings_and_auth_api_dtos_round_trip() {
    let mut map = BTreeMap::new();
    map.insert("locale".to_owned(), "zh-CN".to_owned());
    let settings = SettingsMap::from(map);
    assert_eq!(serde_json::to_value(&settings).unwrap()["locale"], "zh-CN");

    let mut categories = BTreeMap::new();
    let mut appearance = BTreeMap::new();
    appearance.insert(
        "locale".to_owned(),
        SettingsChoiceSpec {
            default: "zh-CN".to_owned(),
            choices: Some(vec!["zh-CN".to_owned(), "en-US".to_owned()]),
        },
    );
    categories.insert("appearance".to_owned(), appearance);
    let schema = SettingsSchema { categories };
    assert_eq!(
        serde_json::to_value(&schema).unwrap()["categories"]["appearance"]["locale"]["default"],
        "zh-CN"
    );

    let agent_info = SystemInfoResponse {
        version: "0.2.0".to_owned(),
        api_version: 2,
        principal: Principal::Agent {
            token_id: "tok-1".to_owned(),
            capabilities: vec![AgentCapability::MetaRead],
            expires_at: None,
        },
        dictionary_revision: "rev-1".to_owned(),
        dictionary_entry_count: 100,
        data_dir: None,
        repo_root: None,
    };
    let info_json = serde_json::to_value(&agent_info).unwrap();
    assert!(info_json.get("dataDir").is_none());
    assert!(info_json.get("repoRoot").is_none());

    let mint = MintTokenRequest {
        name: "cli-agent".to_owned(),
        capabilities: vec![AgentCapability::MetaRead],
        expires_at: None,
    };
    assert_eq!(serde_json::to_value(&mint).unwrap()["name"], "cli-agent");

    let grant = CreateGrantPayload {
        token_id: "tok-1".to_owned(),
        resource_kind: ResourceKind::Scene,
        resource_id: "s1".to_owned(),
        access_level: AccessLevel::Read,
        media_policy: MediaPolicy::SafeImagesOnly,
        expires_at: None,
    };
    assert_eq!(
        serde_json::to_value(&grant).unwrap()["mediaPolicy"],
        "safeImagesOnly"
    );

    let proposal = CreateProposalPayload {
        resource_kind: ResourceKind::Scene,
        resource_id: "s1".to_owned(),
        summary: "Adjust tags".to_owned(),
        patch: AgentProposalPatch::PatchScene {
            scene_id: Some("s1".to_owned()),
            collection_title: None,
            title: None,
            section_title: None,
            sections: None,
            positive: Some(vec!["1girl".to_owned()]),
            add_tokens: None,
            remove_tokens: None,
            negative: None,
            add_negative: None,
        },
    };
    let prop_json = serde_json::to_value(&proposal).unwrap();
    assert_eq!(prop_json["resourceKind"], "scene");
    assert_eq!(prop_json["patch"]["op"], "patchScene");
    assert_eq!(prop_json["patch"]["positive"][0], "1girl");
}

#[test]
fn typed_error_job_run_and_nullable_patch_round_trip() {
    let mode_err = ApiError::new(ErrorCode::ValidationError, "invalid mode").with_details(
        ApiErrorDetails::WorkflowModeError {
            mode_error_code: "REF_MISSING".to_owned(),
            field: Some("ref_image".to_owned()),
        },
    );
    let mode_err_json = serde_json::to_value(&mode_err).unwrap();
    assert_eq!(mode_err_json["details"]["kind"], "workflowModeError");
    assert_eq!(mode_err_json["details"]["modeErrorCode"], "REF_MISSING");

    let progress = JobProgressSnapshot::WatermarkScan {
        scanned: 3,
        failed: 1,
        total: 10,
    };
    assert_eq!(
        serde_json::to_value(&progress).unwrap()["kind"],
        "watermarkScan"
    );

    let result = JobResultPayload::ColabTrain(ColabTrainOutcome {
        session: "comfy".to_owned(),
        prepared_count: 12,
        deployed_checkpoint: Some("char.safetensors".to_owned()),
    });
    let res_json = serde_json::to_value(&result).unwrap();
    assert_eq!(res_json["kind"], "colabTrain");
    assert_eq!(res_json["preparedCount"], 12);

    let empty_run_params: RunParamsSnapshot = serde_json::from_str("{}").unwrap();
    assert_eq!(empty_run_params.batch_size, 1);

    let clear_patch: UpdateLoraProjectItemPayload =
        serde_json::from_str(r#"{"captionOverride": null}"#).unwrap();
    assert_eq!(clear_patch.caption_override, NullablePatch::Clear);
    let keep_patch: UpdateLoraProjectItemPayload = serde_json::from_str("{}").unwrap();
    assert_eq!(keep_patch.caption_override, NullablePatch::Keep);
    let set_patch: UpdateLoraProjectItemPayload =
        serde_json::from_str(r#"{"captionOverride": "1girl"}"#).unwrap();
    assert_eq!(
        set_patch.caption_override,
        NullablePatch::Set("1girl".to_owned())
    );

    let clear_qtg: LoraConfigPatch = serde_json::from_str(r#"{"quickTagGroups": null}"#).unwrap();
    assert_eq!(clear_qtg.quick_tag_groups, NullablePatch::Clear);
    let keep_qtg: LoraConfigPatch = serde_json::from_str("{}").unwrap();
    assert_eq!(keep_qtg.quick_tag_groups, NullablePatch::Keep);
    let set_qtg: LoraConfigPatch = serde_json::from_str(
        r#"{"quickTagGroups": [{"name": "Outfit", "tags": ["school uniform"]}]}"#,
    )
    .unwrap();
    assert_eq!(
        set_qtg.quick_tag_groups,
        NullablePatch::Set(vec![QuickTagGroup {
            name: "Outfit".to_owned(),
            tags: vec!["school uniform".to_owned()],
        }])
    );
}

#[test]
fn control_plane_action_dtos_round_trip() {
    let session_req = AuthSessionRequest {
        token: "owner-token".to_owned(),
    };
    let session_resp = AuthSessionResponse {
        authenticated: true,
        principal: Principal::Owner,
    };
    assert_eq!(
        serde_json::to_value(&session_req).unwrap()["token"],
        "owner-token"
    );
    assert_eq!(
        serde_json::to_value(&session_resp).unwrap()["authenticated"],
        true
    );

    let approve = JobApprovePayload {
        approved: true,
        reason: Some("ok".to_owned()),
    };
    let input = JobInputPayload {
        prompt_id: "p1".to_owned(),
        reply: "yes".to_owned(),
        cancelled: false,
    };
    let lookup = DictionaryLookupRequest {
        tags: vec!["1girl".to_owned()],
    };
    let lint = DictionaryLintRequest {
        prompt: "1girl".to_owned(),
        negative: None,
    };
    let compile = WorkflowCompileRequest::default();
    let active = ActiveInstanceRequest {
        url: "http://127.0.0.1:8188".to_owned(),
    };
    let urls = MediaSignedUrls {
        blob_url: "/api/media/blob/abc?policy=safe&exp=1&sig=x".to_owned(),
        thumb_url: "/api/media/thumb/abc?policy=safe&exp=1&sig=y".to_owned(),
        policy: MediaPolicy::SafeImagesOnly,
        expires_at: Utc::now(),
    };
    assert_eq!(serde_json::to_value(&approve).unwrap()["approved"], true);
    assert_eq!(serde_json::to_value(&input).unwrap()["promptId"], "p1");
    assert_eq!(serde_json::to_value(&lookup).unwrap()["tags"][0], "1girl");
    assert_eq!(serde_json::to_value(&lint).unwrap()["prompt"], "1girl");
    assert_eq!(serde_json::to_value(&compile).unwrap()["randomSeed"], false);
    assert_eq!(
        serde_json::to_value(&active).unwrap()["url"],
        "http://127.0.0.1:8188"
    );
    assert_eq!(
        serde_json::to_value(&urls).unwrap()["policy"],
        "safeImagesOnly"
    );
}
