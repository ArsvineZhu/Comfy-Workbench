use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::CallToolResult;
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData, tool, tool_router};
use schemars::JsonSchema;
use serde::Deserialize;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    ActiveInstanceRequest, AgentCapability, ApiError, ColabStopPayload, ColabTunnelPayload,
    ColabUpPayload, ErrorCode, JobId, JobStatus,
};

use crate::envelopes::{ComputeInstancesEnvelope, JobLogsEnvelope, JobsEnvelope};
use crate::server::WorkbenchMcpServer;

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ComputeSelectParams {
    pub url: String,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ComputeColabUpParams {
    #[serde(default)]
    pub gpu: Option<String>,
    #[serde(default)]
    pub session: Option<String>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ComputeColabStopParams {
    #[serde(default)]
    pub session: Option<String>,
    #[serde(default)]
    pub endpoint: Option<String>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ComputeColabTunnelParams {
    #[serde(default)]
    pub session: Option<String>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct JobsListParams {
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct JobGetParams {
    pub job_id: String,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct JobLogsParams {
    pub job_id: String,
    #[serde(default)]
    pub since: Option<i64>,
}

#[tool_router(router = ops_router, vis = "pub(crate)")]
impl WorkbenchMcpServer {
    #[tool(
        name = "compute_instances_list",
        description = "List discovered local, Colab, and external ComfyUI compute instances (zero host paths or secrets)"
    )]
    pub async fn compute_instances_list(
        &self,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let instances = self
            .services
            .compute
            .list_instances(&principal)
            .await
            .map_err(|e| self.err_meta(&principal, "compute_instances_list", &e.to_api_error()))?;
        self.ok_meta(
            &principal,
            "compute_instances_list",
            &ComputeInstancesEnvelope { instances },
        )
    }

    #[tool(
        name = "compute_status",
        description = "Return active ComfyUI instance, tunnel status, and sanitized Colab auth state (zero host paths or secrets)"
    )]
    pub async fn compute_status(
        &self,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let status = self
            .services
            .compute
            .status(&principal)
            .await
            .map_err(|e| self.err_meta(&principal, "compute_status", &e.to_api_error()))?;
        self.ok_meta(&principal, "compute_status", &status)
    }

    #[tool(
        name = "compute_preflight",
        description = "Return sanitized Colab auth, SSH/worker readiness, and GPU quota preflight checks"
    )]
    pub async fn compute_preflight(
        &self,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        if !principal.is_owner()
            && !principal.has_capability(AgentCapability::MetaRead)
            && !principal.has_capability(AgentCapability::ComputeRead)
            && !principal.has_capability(AgentCapability::ComputeControl)
        {
            return Err(self.err_meta(
                &principal,
                "compute_preflight",
                &ApiError::new(ErrorCode::Forbidden, "Agent lacks ComputeRead capability"),
            ));
        }
        let preflight = self
            .services
            .compute
            .build_preflight(&principal, &self.services.data_dir)
            .await;
        self.ok_meta(&principal, "compute_preflight", &preflight)
    }

    #[tool(
        name = "compute_select_instance",
        description = "Switch the active ComfyUI inference instance URL (requires ComputeControl)"
    )]
    pub async fn compute_select_instance(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<ComputeSelectParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let req = ActiveInstanceRequest { url: params.url };
        let status = self
            .services
            .compute
            .set_active_instance(&principal, &req.url)
            .await
            .map_err(|e| {
                self.err_res(
                    &principal,
                    "compute_select_instance",
                    None,
                    Some(&req.url),
                    &e.to_api_error(),
                )
            })?;
        self.ok_res(
            &principal,
            "compute_select_instance",
            None,
            Some(&req.url),
            false,
            &status,
        )
    }

    #[tool(
        name = "compute_colab_up",
        description = "Enqueue a Colab GPU startup job (requires ComputeControl; enters awaitingApproval for Agents)"
    )]
    pub async fn compute_colab_up(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<ComputeColabUpParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let req = self.services.compute.build_colab_up_request(
            &self.services.data_dir,
            ColabUpPayload {
                gpu: params.gpu,
                session: params.session,
                ..ColabUpPayload::default()
            },
        );
        let snap = self
            .services
            .compute
            .colab_up(&principal, &req)
            .map_err(|e| self.err_meta(&principal, "compute_colab_up", &e.to_api_error()))?;
        if snap.status == JobStatus::Queued {
            self.services.spawn_colab_up(snap.id.clone(), req);
        }
        self.ok_meta(&principal, "compute_colab_up", &snap)
    }

    #[tool(
        name = "compute_colab_stop",
        description = "Stop an active Colab tunnel and session (requires ComputeControl)"
    )]
    pub async fn compute_colab_stop(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<ComputeColabStopParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let payload = ColabStopPayload {
            session: params.session,
            endpoint: params.endpoint,
        };
        let res = self
            .services
            .compute
            .colab_stop(
                &principal,
                payload.session,
                payload.endpoint,
                CancellationToken::new(),
            )
            .await
            .map_err(|e| self.err_meta(&principal, "compute_colab_stop", &e.to_api_error()))?;
        self.ok_meta(&principal, "compute_colab_stop", &res)
    }

    #[tool(
        name = "compute_colab_tunnel",
        description = "Establish an SSH tunnel to an active Colab ComfyUI session (requires ComputeControl)"
    )]
    pub async fn compute_colab_tunnel(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<ComputeColabTunnelParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let spec = self.services.compute.build_colab_tunnel_spec(
            &self.services.data_dir,
            ColabTunnelPayload {
                session: params.session,
                ..ColabTunnelPayload::default()
            },
        );
        let status = self
            .services
            .compute
            .colab_tunnel(&principal, &spec, CancellationToken::new())
            .await
            .map_err(|e| self.err_meta(&principal, "compute_colab_tunnel", &e.to_api_error()))?;
        self.ok_meta(&principal, "compute_colab_tunnel", &status)
    }

    #[tool(
        name = "jobs_list",
        description = "List recent durable background jobs (sensitive payloads redacted for ungranted Agents)"
    )]
    pub async fn jobs_list(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<JobsListParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let (jobs, any_redacted) = self
            .services
            .list_jobs_for(&principal, params.limit.unwrap_or(50))
            .map_err(|e| self.err_meta(&principal, "jobs_list", &e))?;
        self.ok_res(
            &principal,
            "jobs_list",
            None,
            None,
            any_redacted,
            &JobsEnvelope { jobs },
        )
    }

    #[tool(
        name = "job_get",
        description = "Inspect status, progress, and result of a durable job by jobId"
    )]
    pub async fn job_get(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<JobGetParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let job_id = JobId(params.job_id.clone());
        let (clean, res_ref, redacted) = self
            .services
            .get_job_for(&principal, &job_id)
            .map_err(|e| self.err_res(&principal, "job_get", None, Some(&params.job_id), &e))?;
        let rk = res_ref.as_ref().map(|r| r.kind);
        let rid = res_ref
            .as_ref()
            .map_or(params.job_id.as_str(), |r| r.id.as_str());
        self.ok_res(&principal, "job_get", rk, Some(rid), redacted, &clean)
    }

    #[tool(
        name = "job_logs",
        description = "Read log lines for a durable job (supports optional incremental `since` sequence cursor)"
    )]
    pub async fn job_logs(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<JobLogsParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let job_id = JobId(params.job_id.clone());
        let logs = self
            .services
            .get_job_logs_for(&principal, &job_id, params.since.unwrap_or(0))
            .map_err(|e| self.err_res(&principal, "job_logs", None, Some(&params.job_id), &e))?;
        self.ok_res(
            &principal,
            "job_logs",
            None,
            Some(&params.job_id),
            false,
            &JobLogsEnvelope { logs },
        )
    }

    #[tool(
        name = "job_cancel",
        description = "Cancel a queued, awaitingApproval, or running durable job (Agents may only cancel jobs they originated)"
    )]
    pub async fn job_cancel(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<JobGetParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let job_id = JobId(params.job_id.clone());
        let snap = self
            .services
            .cancel_job_for(&principal, &job_id)
            .map_err(|e| self.err_res(&principal, "job_cancel", None, Some(&params.job_id), &e))?;
        self.ok_res(
            &principal,
            "job_cancel",
            None,
            Some(&params.job_id),
            false,
            &snap,
        )
    }
}
