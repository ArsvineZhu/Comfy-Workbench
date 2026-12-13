use workbench_contracts::{AccessLevel, AgentCapability, MediaPolicy, ResourceKind};

use crate::error::CliError;
use crate::output::print_value;

pub(super) fn parse_capability(raw: &str) -> Result<AgentCapability, CliError> {
    match raw
        .trim()
        .to_ascii_lowercase()
        .replace(['_', ':'], "")
        .as_str()
    {
        "metaread" => Ok(AgentCapability::MetaRead),
        "sceneread" => Ok(AgentCapability::SceneRead),
        "scenepropose" => Ok(AgentCapability::ScenePropose),
        "scenewrite" => Ok(AgentCapability::SceneWrite),
        "runread" => Ok(AgentCapability::RunRead),
        "runsubmit" => Ok(AgentCapability::RunSubmit),
        "assetread" => Ok(AgentCapability::AssetRead),
        "loraread" => Ok(AgentCapability::LoraRead),
        "lorawrite" => Ok(AgentCapability::LoraWrite),
        "computeread" => Ok(AgentCapability::ComputeRead),
        "computecontrol" => Ok(AgentCapability::ComputeControl),
        _ => Err(CliError::Usage(format!("unknown agent capability: {raw}"))),
    }
}

pub(super) fn parse_resource_kind(raw: &str) -> Result<ResourceKind, CliError> {
    match raw
        .trim()
        .to_ascii_lowercase()
        .replace(['_', '-'], "")
        .as_str()
    {
        "collection" => Ok(ResourceKind::Collection),
        "scene" => Ok(ResourceKind::Scene),
        "run" => Ok(ResourceKind::Run),
        "asset" => Ok(ResourceKind::Asset),
        "loraproject" | "lora" => Ok(ResourceKind::LoraProject),
        _ => Err(CliError::Usage(format!("unknown resource kind: {raw}"))),
    }
}

pub(super) fn parse_access_level(raw: &str) -> Result<AccessLevel, CliError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "read" => Ok(AccessLevel::Read),
        "propose" => Ok(AccessLevel::Propose),
        "run" => Ok(AccessLevel::Run),
        _ => Err(CliError::Usage(format!("unknown access level: {raw}"))),
    }
}

pub(super) fn parse_media_policy(raw: &str) -> Result<MediaPolicy, CliError> {
    match raw
        .trim()
        .to_ascii_lowercase()
        .replace(['_', '-'], "")
        .as_str()
    {
        "metadataonly" => Ok(MediaPolicy::MetadataOnly),
        "safeimagesonly" => Ok(MediaPolicy::SafeImagesOnly),
        "includensfw" => Ok(MediaPolicy::IncludeNsfw),
        _ => Err(CliError::Usage(format!("unknown media policy: {raw}"))),
    }
}

pub fn print_guide(as_json: bool) -> Result<(), CliError> {
    let guide = serde_json::json!({
        "auth": "Set COMFY_WORKBENCH_AGENT_TOKEN=cw_ag_... (or pass --agent-token) plus --data-dir <studio_data> or COMFY_WORKBENCH_URL",
        "commands": [
            "workbench --json agent whoami",
            "workbench --json collections list|get|compile",
            "workbench --json assets list|get|download",
            "workbench --json vision analyze|nsfw-check",
            "workbench --json lora list|get|audit|plan|prepare|propose-captions|train|readiness|attach|deploy|watermark-scan",
            "workbench --json compute instances|status|preflight|select|colab-up|colab-stop|tunnel|sync|fetch-models|share",
            "workbench --json jobs list|get|logs [--follow]|cancel",
            "workbench --json agent proposals-apply --project <project>   (Owner only)"
        ],
        "mcp": "workbench mcp --agent-token cw_ag_...  (auto-proxies running desktop daemon over /mcp)",
        "captionFileFormat": "{ \"<sha256_or_12char_prefix>\": { \"caption\": \"trigger, tag1, ...\", \"summary\": \"optional\" } }",
        "httpEndpoints": [
            "GET /api/auth/whoami",
            "GET /api/studio/collections | GET /api/studio/collections/{id}",
            "GET /api/assets | GET /api/assets/{sha} | POST /api/vision/analyze | POST /api/vision/nsfw/check",
            "GET /api/lora/projects | GET /api/lora/projects/{name} | POST /api/lora/projects/{name}/{audit,plan,prepare,watermark-scan}",
            "POST /api/lora/projects/{name}/colab/{train,auto-train,attach,deploy}",
            "GET /api/compute/{instances,status,preflight} | PUT /api/compute/active | POST /api/compute/colab/{up,stop,tunnel,sync,fetch-models,share}",
            "GET /api/jobs | GET /api/jobs/{id}/logs | POST /api/jobs/{id}/cancel",
            "POST /api/auth/proposals/batch"
        ]
    });
    print_value(&guide, as_json, |_| {
        [
            "Comfy Workbench Agent Quickstart:",
            "  1. Auth: COMFY_WORKBENCH_AGENT_TOKEN=cw_ag_... workbench --data-dir <studio_data> --json agent whoami",
            "  2. Studio & Assets: workbench --json collections list | assets list | assets download <sha> --out <path>",
            "  3. LoRA Pipeline: workbench --json lora list|get|audit|plan|prepare|propose-captions|readiness|train|attach|deploy",
            "  4. Compute & Jobs: workbench --json compute preflight|instances|select|colab-up | jobs logs <id> --follow",
            "  5. MCP Stdio (live daemon proxy): workbench mcp --agent-token cw_ag_...",
        ]
        .join("\n")
    })
}
