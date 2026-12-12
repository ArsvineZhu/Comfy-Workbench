//! Official Rust MCP server (`rmcp`) over stdio and Streamable HTTP `/mcp`.

mod auth_ctx;
mod envelopes;
pub mod error;
pub mod server;
pub mod tools_lora;
mod tools_lora_params;
pub mod tools_lora_train;
pub mod tools_media;
pub mod tools_media_vision;
pub mod tools_meta;
pub mod tools_ops;
pub mod tools_studio;

pub use error::McpError;
pub use server::{WorkbenchMcpServer, build_mcp_http_service, serve_stdio};
