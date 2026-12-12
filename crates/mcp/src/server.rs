use std::sync::Arc;

use rmcp::handler::server::router::tool::ToolRouter;
use rmcp::model::{Implementation, ServerCapabilities, ServerConfig};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::transport::streamable_http_server::session::local::LocalSessionManager;
use rmcp::transport::streamable_http_server::tower::{
    StreamableHttpServerConfig, StreamableHttpService,
};
use rmcp::{ErrorData, ServerHandler, ServiceExt, tool_handler};
use workbench_contracts::{AgentCapability, Principal};
use workbench_core::AppServices;

use crate::auth_ctx::resolve_principal as resolve_principal_from_ctx;
use crate::error::McpError;

#[derive(Clone)]
pub struct WorkbenchMcpServer {
    pub(crate) services: Arc<AppServices>,
    fixed_principal: Option<Principal>,
    tool_router: ToolRouter<Self>,
}

impl WorkbenchMcpServer {
    /// Constructs a server for Streamable HTTP (`/mcp`) where each request's
    /// `Principal` is resolved from `http::request::Parts::extensions`.
    pub fn new(services: Arc<AppServices>) -> Self {
        Self {
            services,
            fixed_principal: None,
            tool_router: Self::build_tool_router(),
        }
    }

    /// Constructs a server pinned to an explicit `Principal` (used for stdio
    /// transport and direct in-process testing).
    pub fn with_principal(services: Arc<AppServices>, principal: Principal) -> Self {
        Self {
            services,
            fixed_principal: Some(principal),
            tool_router: Self::build_tool_router(),
        }
    }

    /// Default ungranted Agent principal used when stdio MCP is launched
    /// without an explicit Owner flag or verified Agent token.
    pub fn ungranted_stdio_principal() -> Principal {
        Principal::Agent {
            token_id: "stdio-ungranted".to_owned(),
            capabilities: vec![AgentCapability::MetaRead],
            expires_at: None,
        }
    }

    pub(crate) fn build_tool_router() -> ToolRouter<Self> {
        let mut router = Self::meta_router();
        router.merge(Self::studio_router());
        router.merge(Self::media_router());
        router.merge(Self::media_vision_router());
        router.merge(Self::lora_router());
        router.merge(Self::lora_train_router());
        router.merge(Self::ops_router());
        router
    }

    pub(crate) fn resolve_principal(
        &self,
        ctx: &RequestContext<RoleServer>,
    ) -> Result<Principal, ErrorData> {
        resolve_principal_from_ctx(self.fixed_principal.as_ref(), ctx)
    }

    pub fn tool_names(&self) -> Vec<String> {
        self.tool_router
            .list_all()
            .into_iter()
            .map(|tool| tool.name.into_owned())
            .collect()
    }
}

// The `tool_handler` macro generates async trait methods whose bodies complete
// without awaiting; the generated code is not ours to rewrite.
#[allow(clippy::unused_async_trait_impl)]
#[tool_handler(router = self.tool_router)]
impl ServerHandler for WorkbenchMcpServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new(
                "comfy-workbench",
                env!("CARGO_PKG_VERSION"),
            ))
            .with_instructions(
                "Comfy Workbench v2 MCP server. Safe meta tools (dictionary, workflows, models) \
                 are available to any authenticated principal. Private collections, runs, assets, \
                 and LoRA projects require explicit Owner grants; mutating actions stage \
                 proposals or enter awaitingApproval.",
            )
    }
}

/// Serves the MCP protocol over stdio (`stdin`/`stdout`) under a fixed `Principal`.
pub async fn serve_stdio(services: Arc<AppServices>, principal: Principal) -> Result<(), McpError> {
    let server = WorkbenchMcpServer::with_principal(services, principal);
    let running = server
        .serve(rmcp::transport::stdio())
        .await
        .map_err(|err| McpError::Serve(err.to_string()))?;
    let _ = running
        .waiting()
        .await
        .map_err(|err| McpError::Serve(err.to_string()))?;
    Ok(())
}

/// Builds the Tower/Axum Streamable HTTP service mounted at `/mcp`.
///
/// The hosting Axum router MUST run the authentication middleware before this
/// service so `Principal` is inserted into `http::Request::extensions()`.
pub fn build_mcp_http_service(
    services: Arc<AppServices>,
) -> StreamableHttpService<WorkbenchMcpServer, LocalSessionManager> {
    let session_manager = Arc::new(LocalSessionManager::default());
    let config = StreamableHttpServerConfig::default();
    StreamableHttpService::new(
        move || Ok(WorkbenchMcpServer::new(Arc::clone(&services))),
        session_manager,
        config,
    )
}
