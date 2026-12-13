#![allow(clippy::unwrap_used, clippy::expect_used)]

use chrono::Utc;
use workbench_contracts::{
    AccessLevel, AgentCapability, ApiError, ApiErrorDetails, AssetDetail, AssetSummary,
    CancelParams, ColabSessionStopParams, ColabVisionBatchResultItem, DomainEvent, ErrorCode,
    GrantRequiredDetails, JobId, JobKind, JobStatus, LoraConfigPatch, NullablePatch, Principal,
    PromptReplyParams, QuickTagGroup, ResourceKind, RpcId, RpcNotification, RunParamsSnapshot,
    Sensitivity, TaggedEvent, UpdateLoraProjectItemPayload,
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

    let mode_err = ApiError::new(ErrorCode::ValidationError, "invalid mode").with_details(
        ApiErrorDetails::WorkflowModeError {
            mode_error_code: "REF_MISSING".to_owned(),
            field: Some("ref_image".to_owned()),
        },
    );
    let mode_err_json = serde_json::to_value(&mode_err).unwrap();
    assert_eq!(mode_err_json["details"]["kind"], "workflowModeError");
    assert_eq!(mode_err_json["details"]["modeErrorCode"], "REF_MISSING");
}

#[test]
fn tagged_union_wire_shapes_for_principal_event_and_rpc_notifications() {
    let agent = Principal::Agent {
        token_id: "tok-1".to_owned(),
        capabilities: vec![AgentCapability::MetaRead, AgentCapability::ScenePropose],
        expires_at: None,
    };
    let agent_json = serde_json::to_value(&agent).unwrap();
    assert_eq!(agent_json["kind"], "agent");
    assert_eq!(agent_json["capabilities"][1], "scenePropose");

    let tagged = TaggedEvent {
        id: 7,
        timestamp_ms: Utc::now().timestamp_millis(),
        trace_id: Some("trace-abc".to_owned()),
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
    assert_eq!(ev_json["event"]["status"], "awaitingApproval");
    assert_eq!(ev_json["traceId"], "trace-abc");
    assert_eq!(ErrorCode::from_http_status(401), ErrorCode::Unauthorized);
    assert_eq!(ErrorCode::from_http_status(503), ErrorCode::UpstreamError);
    assert_eq!(ErrorCode::from_http_status(418), ErrorCode::BadRequest);
    assert_eq!(ErrorCode::Timeout.http_status(), 504);

    let reply_json = serde_json::to_value(RpcNotification::PromptReply(PromptReplyParams {
        prompt_id: "p1".to_owned(),
        reply: "ok".to_owned(),
        cancelled: false,
    }))
    .unwrap();
    assert_eq!(reply_json["method"], "$/prompt_reply");
    assert_eq!(reply_json["params"]["promptId"], "p1");

    let cancel_json = serde_json::to_value(RpcNotification::Cancel(CancelParams {
        id: RpcId::String("req-9".to_owned()),
    }))
    .unwrap();
    assert_eq!(cancel_json["method"], "$/cancel");
    assert_eq!(cancel_json["params"]["id"], "req-9");
}

#[test]
fn nullable_patch_distinguishes_keep_clear_and_set() {
    let empty_run_params: RunParamsSnapshot = serde_json::from_str("{}").unwrap();
    assert_eq!(empty_run_params.batch_size, 1);

    let keep_item: UpdateLoraProjectItemPayload = serde_json::from_str("{}").unwrap();
    assert_eq!(keep_item.caption_override, NullablePatch::Keep);
    let clear_item: UpdateLoraProjectItemPayload =
        serde_json::from_str(r#"{"captionOverride": null}"#).unwrap();
    assert_eq!(clear_item.caption_override, NullablePatch::Clear);
    let set_item: UpdateLoraProjectItemPayload =
        serde_json::from_str(r#"{"captionOverride": "1girl"}"#).unwrap();
    assert_eq!(
        set_item.caption_override,
        NullablePatch::Set("1girl".to_owned())
    );

    let keep_qtg: LoraConfigPatch = serde_json::from_str("{}").unwrap();
    assert_eq!(keep_qtg.quick_tag_groups, NullablePatch::Keep);
    let clear_qtg: LoraConfigPatch = serde_json::from_str(r#"{"quickTagGroups": null}"#).unwrap();
    assert_eq!(clear_qtg.quick_tag_groups, NullablePatch::Clear);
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
fn aligned_asset_and_colab_worker_fields() {
    let now = Utc::now();
    let asset = AssetDetail {
        summary: AssetSummary {
            sha256: "a".repeat(64),
            width: 512,
            height: 512,
            mime_type: "image/png".to_owned(),
            size_bytes: 128,
            created_at: now,
            updated_at: now,
            in_vision_workspace: false,
            nsfw: None,
        },
        tags: vec![],
        user_tags: vec![],
        palettes: vec![],
        character_colors: vec![],
        redacted: false,
        media_url: None,
        thumb_url: None,
        mask_url: Some("/api/media/mask/aaa?policy=all&exp=1&sig=x".to_owned()),
    };
    let asset_json = serde_json::to_value(&asset).unwrap();
    assert!(asset_json.get("mediaUrl").is_none());
    assert_eq!(
        asset_json["maskUrl"],
        "/api/media/mask/aaa?policy=all&exp=1&sig=x"
    );

    let stop_params = ColabSessionStopParams {
        session: Some("comfy".to_owned()),
        is_tracked: Some(true),
        verify_timeout_s: Some(15.0),
        ..Default::default()
    };
    let stop_json = serde_json::to_value(&stop_params).unwrap();
    assert_eq!(stop_json["isTracked"], true);
    assert_eq!(stop_json["verifyTimeoutS"], 15.0);

    let item: ColabVisionBatchResultItem =
        serde_json::from_str(r#"{"categories":{"general":{"1girl":0.95}},"maskPath":"m.png"}"#)
            .unwrap();
    assert_eq!(item.mask_path.as_deref(), Some("m.png"));
}
