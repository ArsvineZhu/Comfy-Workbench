#![allow(clippy::unwrap_used, clippy::expect_used)]

use chrono::Utc;
use workbench_contracts::{
    AccessLevel, AgentCapability, ApiError, CancelParams, DomainEvent, ErrorCode,
    GrantRequiredDetails, JobId, JobKind, JobStatus, Principal, PromptReplyParams, ResourceKind,
    RpcError, RpcErrorData, RpcId, RpcNotification, RpcRequest, RpcResponse, Sensitivity,
    TaggedEvent, VisionDetectWatermarksResult, WatermarkBox, WorkerErrorCode,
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
