use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub const API_VERSION: u32 = 2;
pub const RUNTIME_FILENAME: &str = ".workbench.runtime.json";
pub const LOCK_FILENAME: &str = ".workbench.lock";

pub const ENV_DATA_DIR: &str = "COMFY_WORKBENCH_DATA_DIR";
pub const ENV_HOME: &str = "COMFY_WORKBENCH_HOME";
pub const ENV_URL: &str = "COMFY_WORKBENCH_URL";
pub const ENV_TOKEN: &str = "COMFY_WORKBENCH_TOKEN";
pub const ENV_AGENT_TOKEN: &str = "COMFY_WORKBENCH_AGENT_TOKEN";
pub const ENV_PYTHON: &str = "COMFY_WORKBENCH_PYTHON";
pub const ENV_SSH_EXE: &str = "COMFY_WORKBENCH_SSH_EXE";
pub const ENV_EPHEMERAL_SECRETS: &str = "COMFY_WORKBENCH_EPHEMERAL_SECRETS";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ConfigValueKind {
    Enum,
    Bool,
    Int,
    Float,
    String,
    Path,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ConfigAudience {
    Owner,
    Agent,
    Internal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ConfigMutability {
    HotReload,
    RestartRequired,
    BootOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ConfigSource {
    Default,
    WorkspacePref,
    HostOverride,
    Manifest,
    Env,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConfigDescriptor {
    pub key: String,
    pub category: String,
    pub kind: ConfigValueKind,
    pub default: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub choices: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pattern: Option<String>,
    pub description_key: String,
    pub audience: ConfigAudience,
    pub mutability: ConfigMutability,
    pub impact: String,
    #[serde(default)]
    pub dependencies: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SettingEntry {
    pub key: String,
    pub value: String,
    pub source: ConfigSource,
    pub mutability: ConfigMutability,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum RuntimeMode {
    Sidecar,
    Web,
    Daemon,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub ok: bool,
    pub version: String,
    pub api_version: u32,
    pub pid: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeFileInfo {
    pub pid: u32,
    pub port: u16,
    pub token: String,
    pub started_at: DateTime<Utc>,
    pub mode: RuntimeMode,
    pub api_version: u32,
}
