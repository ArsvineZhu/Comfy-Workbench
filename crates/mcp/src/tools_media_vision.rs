use std::collections::HashSet;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::{CallToolResult, ContentBlock};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData, tool, tool_router};
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::json;
use workbench_contracts::{
    AccessLevel, AgentAuditDecision, ApiError, ErrorCode, NsfwCheckResponse, ResourceKind,
    VisionAnalyzeRequest, VisionComputeMode,
};
use workbench_platform::files::validate_sha256;

use crate::auth_ctx::{audit_and_map_err, ok_structured, record_tool_audit};
use crate::envelopes::AssetsEnvelope;
use crate::server::WorkbenchMcpServer;

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AssetsListParams {
    #[serde(default)]
    pub vision_only: Option<bool>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AssetImageReadParams {
    pub sha256: String,
    #[serde(default)]
    pub max_dim: Option<u32>,
    #[serde(default)]
    pub full_size: Option<bool>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VisionNsfwCheckParams {
    pub shas: Vec<String>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AssetShaParams {
    pub sha256: String,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VisionAnalyzeParams {
    pub sha256: String,
    #[serde(default)]
    pub tag: Option<bool>,
    #[serde(default)]
    pub palette: Option<bool>,
    #[serde(default)]
    pub use_subject_mask: Option<bool>,
    #[serde(default)]
    pub character_colors: Option<bool>,
    #[serde(default)]
    pub watermarks: Option<bool>,
    #[serde(default)]
    pub compute_mode: Option<VisionComputeMode>,
    #[serde(default)]
    pub raw_threshold: Option<f64>,
    #[serde(default)]
    pub color_count: Option<u32>,
    #[serde(default)]
    pub watermark_threshold: Option<f64>,
}

#[tool_router(router = media_vision_router, vis = "pub(crate)")]
impl WorkbenchMcpServer {
    #[tool(
        name = "assets_list",
        description = "List assets visible to the caller (scoped to granted assets and signed according to MediaPolicy)"
    )]
    pub async fn assets_list(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<AssetsListParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let mut items = match self
            .services
            .assets
            .list_summaries(&principal, params.vision_only.unwrap_or(false))
        {
            Ok(list) => list,
            Err(err) => {
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "assets_list",
                    Some(ResourceKind::Asset),
                    None,
                    &err.to_api_error(),
                ));
            }
        };
        if let Some(limit) = params.limit {
            items.truncate(limit.clamp(1, 500));
        }
        let signed = match self.services.assets.sign_summaries(&principal, items) {
            Ok(list) => list,
            Err(err) => {
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "assets_list",
                    Some(ResourceKind::Asset),
                    None,
                    &err.to_api_error(),
                ));
            }
        };
        ok_structured(
            &self.services,
            &principal,
            "assets_list",
            Some(ResourceKind::Asset),
            None,
            false,
            &AssetsEnvelope { assets: signed },
        )
    }

    #[tool(
        name = "asset_image_read",
        description = "Read an image (thumbnail by default, or full blob with fullSize=true) for a granted Asset as an MCP image block, strictly enforcing MediaPolicy NSFW gating"
    )]
    pub async fn asset_image_read(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<AssetImageReadParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let scope = match self.services.auth.check_access(
            &principal,
            ResourceKind::Asset,
            &params.sha256,
            AccessLevel::Read,
        ) {
            Ok(scope) => scope,
            Err(err) => {
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "asset_image_read",
                    Some(ResourceKind::Asset),
                    Some(&params.sha256),
                    &err.to_api_error(),
                ));
            }
        };
        let is_nsfw = match self.services.assets.is_nsfw(&params.sha256) {
            Ok(val) => val,
            Err(err) => {
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "asset_image_read",
                    Some(ResourceKind::Asset),
                    Some(&params.sha256),
                    &err.to_api_error(),
                ));
            }
        };
        if !scope.can_read_image_bytes(is_nsfw) {
            let api_err = ApiError::new(
                ErrorCode::Forbidden,
                "Media policy forbids image byte access for this asset",
            );
            return Err(audit_and_map_err(
                &self.services,
                &principal,
                "asset_image_read",
                Some(ResourceKind::Asset),
                Some(&params.sha256),
                &api_err,
            ));
        }

        let max_dim = params.max_dim.unwrap_or(768).clamp(64, 1024);
        let read_res = if params.full_size.unwrap_or(false) {
            self.services
                .assets
                .read_bytes_signed_async(params.sha256.clone(), scope.media_policy)
                .await
        } else {
            self.services
                .assets
                .thumbnail_bytes_signed_async(params.sha256.clone(), scope.media_policy, max_dim)
                .await
        };
        let (bytes, mime) = match read_res {
            Ok(pair) => pair,
            Err(err) => {
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "asset_image_read",
                    Some(ResourceKind::Asset),
                    Some(&params.sha256),
                    &err.to_api_error(),
                ));
            }
        };
        let meta = json!({
            "sha256": params.sha256,
            "mimeType": mime,
            "bytes": bytes.len(),
            "policy": scope.media_policy,
            "fullSize": params.full_size.unwrap_or(false),
        });
        let b64 = BASE64.encode(&bytes);
        record_tool_audit(
            &self.services,
            &principal,
            "asset_image_read",
            Some(ResourceKind::Asset),
            Some(&params.sha256),
            AgentAuditDecision::Allow,
        );
        Ok(CallToolResult::success(vec![
            ContentBlock::image(b64, mime),
            ContentBlock::text(meta.to_string()),
        ]))
    }

    #[tool(
        name = "vision_nsfw_check",
        description = "Evaluate fast Rust NSFW verdicts (cached, tag, PNG metadata, and fast visual heuristic) for granted assets"
    )]
    pub async fn vision_nsfw_check(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<VisionNsfwCheckParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let mut seen = HashSet::with_capacity(params.shas.len());
        let mut authorized = Vec::with_capacity(params.shas.len());
        for raw in params.shas {
            let Ok(valid) = validate_sha256(raw.trim()) else {
                continue;
            };
            if !seen.insert(valid.to_owned()) {
                continue;
            }
            if !principal.is_owner()
                && let Err(err) = self.services.auth.check_access(
                    &principal,
                    ResourceKind::Asset,
                    valid,
                    AccessLevel::Read,
                )
            {
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "vision_nsfw_check",
                    Some(ResourceKind::Asset),
                    Some(valid),
                    &err.to_api_error(),
                ));
            }
            authorized.push(valid.to_owned());
        }
        let vision = self.services.vision.clone();
        let results =
            match tokio::task::spawn_blocking(move || vision.evaluate_fast_nsfw_batch(&authorized))
                .await
            {
                Ok(Ok(map)) => map,
                Ok(Err(err)) => {
                    return Err(audit_and_map_err(
                        &self.services,
                        &principal,
                        "vision_nsfw_check",
                        Some(ResourceKind::Asset),
                        None,
                        &err.to_api_error(),
                    ));
                }
                Err(err) => {
                    let api_err = ApiError::new(
                        ErrorCode::InternalError,
                        format!("fast NSFW evaluation task panicked: {err}"),
                    );
                    return Err(audit_and_map_err(
                        &self.services,
                        &principal,
                        "vision_nsfw_check",
                        Some(ResourceKind::Asset),
                        None,
                        &api_err,
                    ));
                }
            };
        ok_structured(
            &self.services,
            &principal,
            "vision_nsfw_check",
            Some(ResourceKind::Asset),
            None,
            false,
            &NsfwCheckResponse { results },
        )
    }

    #[tool(
        name = "asset_get",
        description = "Read asset metadata, tags, palettes, and signed media URLs (enforces Asset grant and MediaPolicy redaction)"
    )]
    pub async fn asset_get(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<AssetShaParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let detail = match self.services.assets.get_detail(&principal, &params.sha256) {
            Ok(asset) => asset,
            Err(err) => {
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "asset_get",
                    Some(ResourceKind::Asset),
                    Some(&params.sha256),
                    &err.to_api_error(),
                ));
            }
        };
        ok_structured(
            &self.services,
            &principal,
            "asset_get",
            Some(ResourceKind::Asset),
            Some(&params.sha256),
            detail.redacted,
            &detail,
        )
    }

    #[tool(
        name = "asset_effective_tags",
        description = "Read effective merged model + user tags for an asset with dictionary enrichment and MediaPolicy NSFW redaction"
    )]
    pub async fn asset_effective_tags(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<AssetShaParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let effective = match self
            .services
            .vision
            .effective_tags(&principal, &params.sha256)
        {
            Ok(tags) => tags,
            Err(err) => {
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "asset_effective_tags",
                    Some(ResourceKind::Asset),
                    Some(&params.sha256),
                    &err.to_api_error(),
                ));
            }
        };
        ok_structured(
            &self.services,
            &principal,
            "asset_effective_tags",
            Some(ResourceKind::Asset),
            Some(&params.sha256),
            effective.redacted,
            &effective,
        )
    }

    #[tool(
        name = "vision_analyze",
        description = "Analyze a granted asset via local vision workers (tagging, Oklab palette, character colors, watermark detection)"
    )]
    pub async fn vision_analyze(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<VisionAnalyzeParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let req = VisionAnalyzeRequest {
            tag: params.tag.unwrap_or(true),
            palette: params.palette.unwrap_or(true),
            use_subject_mask: params.use_subject_mask.unwrap_or(true),
            character_colors: params.character_colors.unwrap_or(false),
            watermarks: params.watermarks.unwrap_or(false),
            compute_mode: params.compute_mode.unwrap_or_default(),
            raw_threshold: params.raw_threshold,
            color_count: params.color_count,
            watermark_threshold: params.watermark_threshold,
        };
        let result = match self
            .services
            .vision
            .analyze_asset(&principal, &params.sha256, &req, ctx.ct)
            .await
        {
            Ok(res) => res,
            Err(err) => {
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "vision_analyze",
                    Some(ResourceKind::Asset),
                    Some(&params.sha256),
                    &err.to_api_error(),
                ));
            }
        };
        ok_structured(
            &self.services,
            &principal,
            "vision_analyze",
            Some(ResourceKind::Asset),
            Some(&params.sha256),
            result.redacted,
            &result,
        )
    }
}
