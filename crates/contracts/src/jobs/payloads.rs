use serde::{Deserialize, Serialize};

use crate::training::{ColabStageKind, LoraPreset};
use crate::vision::VisionComputeMode;

#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColabUpJobPayload {
    pub session: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gpu: Option<String>,
    pub drive_root: String,
    pub remote_comfy_root: String,
    pub remote_nvme_models: String,
    pub local_port: u16,
    pub remote_port: u16,
    pub key_path: String,
    pub colab_exe: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage_profile: Option<String>,
    #[serde(default)]
    pub stage_include: Vec<String>,
    #[serde(default)]
    pub stage_drive_loras: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage_source: Option<String>,
    #[serde(default)]
    pub ephemeral: bool,
    #[serde(default)]
    pub pin_commits: bool,
    pub ssh_connect_timeout: u64,
    pub ssh_startup_timeout: u64,
    pub mount_drive: bool,
    pub deploy_comfyui: bool,
    pub open_tunnel: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColabSyncJobPayload {
    pub session: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_key_path: Option<String>,
    #[serde(default)]
    pub workflows_only: bool,
    #[serde(default)]
    pub plugins_only: bool,
    #[serde(default)]
    pub restart: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColabTrainJobPayload {
    pub project_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    pub gpu: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset: Option<LoraPreset>,
    #[serde(default)]
    pub resume: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_steps: Option<u32>,
    #[serde(default)]
    pub auto_deploy: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drive_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lora_root: Option<String>,
    #[serde(default)]
    pub allow_untagged: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum JobPayload {
    ColabUp(ColabUpJobPayload),
    ColabSync(ColabSyncJobPayload),
    #[serde(rename_all = "camelCase")]
    ColabShare {
        session: String,
        remote_port: u16,
    },
    #[serde(rename_all = "camelCase")]
    ColabFetchModels {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session: Option<String>,
        #[serde(default)]
        verify: bool,
    },
    LocalSync,
    #[serde(rename_all = "camelCase")]
    ModelDownload {
        model_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        override_url: Option<String>,
        #[serde(default)]
        use_loopback_client: bool,
    },
    ColabTrain(ColabTrainJobPayload),
    #[serde(rename_all = "camelCase")]
    ColabStage {
        stage: ColabStageKind,
        request: ColabTrainJobPayload,
    },
    #[serde(rename_all = "camelCase")]
    LoraTag {
        project_name: String,
        #[serde(default)]
        force: bool,
        #[serde(default)]
        compute_mode: VisionComputeMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        raw_threshold: Option<f64>,
    },
    #[serde(rename_all = "camelCase")]
    LoraWatermarkScan {
        project_name: String,
        #[serde(default)]
        shas: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        threshold: Option<f64>,
    },
    #[serde(rename_all = "camelCase")]
    StudioBatch {
        batch_id: String,
    },
    #[serde(rename_all = "camelCase")]
    NsfwScan {
        #[serde(default)]
        sha256s: Vec<String>,
    },
}
