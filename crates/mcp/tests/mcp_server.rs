mod common;

use std::sync::Arc;

use serde_json::json;
use workbench_auth::CreateGrantRequest;
use workbench_contracts::{AccessLevel, AgentAuditDecision, MediaPolicy, ResourceKind};
use workbench_mcp::WorkbenchMcpServer;

use crate::common::{
    McpHttpClient, OWNER_TOKEN, TestFixture, extract_tool_json, setup_fixture,
    spawn_mcp_http_server,
};

fn grant_all_safe(fx: &TestFixture) -> Result<(), Box<dyn std::error::Error>> {
    for (kind, id, access) in [
        (
            ResourceKind::Collection,
            fx.collection_id.clone(),
            AccessLevel::Propose,
        ),
        (ResourceKind::Run, fx.run_id.clone(), AccessLevel::Read),
        (ResourceKind::Asset, fx.nsfw_sha.clone(), AccessLevel::Read),
        (
            ResourceKind::LoraProject,
            fx.lora_project.clone(),
            AccessLevel::Run,
        ),
    ] {
        fx.services.auth.grant_resource(CreateGrantRequest {
            token_id: fx.agent_token_id.clone(),
            resource_kind: kind,
            resource_id: id,
            access_level: access,
            media_policy: MediaPolicy::SafeImagesOnly,
            expires_at: None,
        })?;
    }
    Ok(())
}

#[tokio::test]
async fn mcp_http_auth_tools_list_and_ungranted_agent_grant_required()
-> Result<(), Box<dyn std::error::Error>> {
    let fx = setup_fixture()?;

    let direct_server = WorkbenchMcpServer::new(Arc::clone(&fx.services));
    let names = direct_server.tool_names();
    assert!(names.len() >= 40, "expected >=40 MCP tools, got {names:?}");
    assert!(names.contains(&"dictionary_search".to_owned()));
    assert!(names.contains(&"lora_start_training".to_owned()));
    assert!(names.contains(&"agent_whoami".to_owned()));
    assert!(names.contains(&"lora_propose_captions_batch".to_owned()));
    assert!(names.contains(&"asset_image_read".to_owned()));
    assert!(names.contains(&"job_logs".to_owned()));
    assert!(names.contains(&"compute_preflight".to_owned()));

    let url = spawn_mcp_http_server(Arc::clone(&fx.services)).await?;

    let mut anon = McpHttpClient::new(url.clone(), None);
    let _ = anon.initialize().await?;
    let anon_health = anon.call_tool("workbench_health", json!({})).await?;
    assert_eq!(anon_health["error"]["data"]["code"], "UNAUTHORIZED");

    let mut agent = McpHttpClient::new(url, Some(fx.agent_token.clone()));
    let init = agent.initialize().await?;
    assert_eq!(init["result"]["serverInfo"]["name"], "comfy-workbench");

    let tools_list = agent.list_tools().await?;
    let tool_arr = tools_list["result"]["tools"]
        .as_array()
        .ok_or("tools/list missing tools array")?;
    assert_eq!(tool_arr.len(), names.len());

    let health_json = extract_tool_json(&agent.call_tool("workbench_health", json!({})).await?)?;
    assert_eq!(health_json["status"], "ok");
    assert!(health_json.get("dataDir").is_none());

    let search_json = extract_tool_json(
        &agent
            .call_tool("dictionary_search", json!({ "q": "1girl", "limit": 5 }))
            .await?,
    )?;
    assert_eq!(search_json["entries"][0]["tag"], "1girl");

    let lint_json = extract_tool_json(
        &agent
            .call_tool(
                "dictionary_lint",
                json!({ "prompt": "1girl, solo, 2girls" }),
            )
            .await?,
    )?;
    assert!(lint_json["count"].as_u64().unwrap_or(0) >= 1);

    for (tool, args, expected_kind) in [
        (
            "collection_get",
            json!({ "collectionId": fx.collection_id }),
            "collection",
        ),
        ("run_get", json!({ "submissionId": fx.run_id }), "run"),
        ("asset_get", json!({ "sha256": fx.nsfw_sha }), "asset"),
        (
            "lora_project_get",
            json!({ "projectName": fx.lora_project }),
            "loraProject",
        ),
    ] {
        let resp = agent.call_tool(tool, args).await?;
        let data = &resp["error"]["data"];
        assert_eq!(data["code"], "GRANT_REQUIRED", "tool {tool}: {resp}");
        assert_eq!(data["resourceKind"], expected_kind, "tool {tool}: {resp}");
    }

    let audits = fx.services.auth.list_audit_entries(50)?;
    assert!(
        audits
            .iter()
            .any(|e| e.decision == AgentAuditDecision::Allow)
    );
    assert!(
        audits
            .iter()
            .any(|e| e.decision == AgentAuditDecision::Deny)
    );
    Ok(())
}

#[tokio::test]
async fn mcp_http_scoped_grants_and_nsfw_redaction() -> Result<(), Box<dyn std::error::Error>> {
    let fx = setup_fixture()?;
    grant_all_safe(&fx)?;
    let url = spawn_mcp_http_server(Arc::clone(&fx.services)).await?;

    let mut agent = McpHttpClient::new(url.clone(), Some(fx.agent_token.clone()));
    let _ = agent.initialize().await?;

    let col_json = extract_tool_json(
        &agent
            .call_tool(
                "collection_get",
                json!({ "collectionId": fx.collection_id }),
            )
            .await?,
    )?;
    let char_tokens = col_json["collection"]["shared"]["character"]
        .as_array()
        .ok_or("missing shared.character")?;
    assert_eq!(char_tokens.len(), 1);
    assert_eq!(char_tokens[0]["raw"], "1girl");

    let run_json = extract_tool_json(
        &agent
            .call_tool("run_get", json!({ "submissionId": fx.run_id }))
            .await?,
    )?;
    assert_eq!(run_json["redacted"], true);
    assert_eq!(run_json["outputs"][0]["redacted"], true);
    assert!(run_json["outputs"][0].get("mediaUrl").is_none());

    let asset_json = extract_tool_json(
        &agent
            .call_tool("asset_get", json!({ "sha256": fx.nsfw_sha }))
            .await?,
    )?;
    assert_eq!(asset_json["redacted"], true);
    assert!(asset_json.get("mediaUrl").is_none());

    let tags_json = extract_tool_json(
        &agent
            .call_tool("asset_effective_tags", json!({ "sha256": fx.nsfw_sha }))
            .await?,
    )?;
    assert_eq!(tags_json["redacted"], true);
    let tag_names: Vec<&str> = tags_json["tags"]
        .as_array()
        .ok_or("missing tags")?
        .iter()
        .filter_map(|t| t["tag"].as_str())
        .collect();
    assert!(tag_names.contains(&"1girl"));
    assert!(!tag_names.contains(&"nude"));

    let mut owner = McpHttpClient::new(url, Some(OWNER_TOKEN.to_owned()));
    let _ = owner.initialize().await?;
    let owner_col = extract_tool_json(
        &owner
            .call_tool(
                "collection_get",
                json!({ "collectionId": fx.collection_id }),
            )
            .await?,
    )?;
    assert_eq!(
        owner_col["collection"]["shared"]["character"]
            .as_array()
            .map(Vec::len),
        Some(2)
    );
    let owner_asset = extract_tool_json(
        &owner
            .call_tool("asset_get", json!({ "sha256": fx.nsfw_sha }))
            .await?,
    )?;
    assert_eq!(owner_asset["redacted"], false);
    assert!(owner_asset["mediaUrl"].is_string());

    let audits = fx.services.auth.list_audit_entries(100)?;
    assert!(audits.iter().all(|e| e.transport == "mcp"));
    assert!(
        audits
            .iter()
            .any(|e| e.decision == AgentAuditDecision::Redacted)
    );
    Ok(())
}

#[tokio::test]
async fn mcp_http_proposals_training_approval_and_audit() -> Result<(), Box<dyn std::error::Error>>
{
    let fx = setup_fixture()?;
    grant_all_safe(&fx)?;
    let url = spawn_mcp_http_server(Arc::clone(&fx.services)).await?;

    let mut agent = McpHttpClient::new(url, Some(fx.agent_token.clone()));
    let _ = agent.initialize().await?;

    let prop_json = extract_tool_json(
        &agent
            .call_tool(
                "proposal_create",
                json!({
                    "resourceKind": "collection",
                    "resourceId": fx.collection_id,
                    "summary": "Add lighting tag",
                    "patch": { "op": "patchScene", "addTokens": ["cinematic_lighting"] }
                }),
            )
            .await?,
    )?;
    assert_eq!(prop_json["status"], "pending");

    let caption_prop = extract_tool_json(
        &agent
            .call_tool(
                "lora_propose_caption",
                json!({
                    "projectName": fx.lora_project,
                    "sha256": fx.nsfw_sha,
                    "caption": "alice_char, 1girl, portrait"
                }),
            )
            .await?,
    )?;
    assert_eq!(caption_prop["status"], "pending");

    let train_job = extract_tool_json(
        &agent
            .call_tool(
                "lora_start_training",
                json!({ "projectName": fx.lora_project, "gpu": "L4" }),
            )
            .await?,
    )?;
    assert_eq!(train_job["status"], "awaitingApproval");

    let audits = fx.services.auth.list_audit_entries(50)?;
    assert!(audits.iter().all(|e| e.transport == "mcp"));
    assert!(
        audits
            .iter()
            .any(|e| e.decision == AgentAuditDecision::Allow)
    );
    Ok(())
}

#[tokio::test]
async fn mcp_http_whoami_batch_captions_image_read_and_job_logs()
-> Result<(), Box<dyn std::error::Error>> {
    let fx = setup_fixture()?;
    grant_all_safe(&fx)?;
    let url = spawn_mcp_http_server(Arc::clone(&fx.services)).await?;

    let mut agent = McpHttpClient::new(url.clone(), Some(fx.agent_token.clone()));
    let _ = agent.initialize().await?;

    let whoami = extract_tool_json(&agent.call_tool("agent_whoami", json!({})).await?)?;
    assert_eq!(whoami["tokenName"], "mcp-test-agent");
    assert_eq!(whoami["grants"].as_array().map(Vec::len), Some(4));

    let short_sha = &fx.nsfw_sha[..12];
    let bad_batch = agent
        .call_tool(
            "lora_propose_captions_batch",
            json!({
                "projectName": fx.lora_project,
                "items": [{ "sha256": short_sha, "caption": "wrong_trigger, 1girl" }]
            }),
        )
        .await?;
    assert_eq!(bad_batch["error"]["data"]["code"], "VALIDATION_ERROR");

    let batch = extract_tool_json(
        &agent
            .call_tool(
                "lora_propose_captions_batch",
                json!({
                    "projectName": fx.lora_project,
                    "items": [{ "sha256": short_sha, "caption": "alice_char, 1girl, upper body" }]
                }),
            )
            .await?,
    )?;
    assert_eq!(batch["proposals"].as_array().map(Vec::len), Some(1));
    assert_eq!(batch["proposals"][0]["status"], "pending");

    let forbidden_img = agent
        .call_tool("asset_image_read", json!({ "sha256": fx.nsfw_sha }))
        .await?;
    assert_eq!(forbidden_img["error"]["data"]["code"], "FORBIDDEN");

    let train_job = extract_tool_json(
        &agent
            .call_tool(
                "lora_start_training",
                json!({ "projectName": fx.lora_project, "gpu": "L4" }),
            )
            .await?,
    )?;
    let job_id = train_job["id"].as_str().ok_or("missing job id")?;
    let logs = extract_tool_json(
        &agent
            .call_tool("job_logs", json!({ "jobId": job_id }))
            .await?,
    )?;
    assert!(logs["logs"].is_array());

    let mut owner = McpHttpClient::new(url, Some(OWNER_TOKEN.to_owned()));
    let _ = owner.initialize().await?;
    let img_resp = owner
        .call_tool(
            "asset_image_read",
            json!({ "sha256": fx.nsfw_sha, "fullSize": true }),
        )
        .await?;
    let contents = img_resp["result"]["content"]
        .as_array()
        .ok_or("missing content array")?;
    assert_eq!(contents[0]["type"], "image");
    assert_eq!(contents[0]["mimeType"], "image/png");
    assert!(!contents[0]["data"].as_str().unwrap_or("").is_empty());
    Ok(())
}
