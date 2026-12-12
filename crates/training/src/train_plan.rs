use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use workbench_contracts::{LoraPreset, PredictionType, TrainingPlanConfig};

use crate::error::TrainingError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VramTier {
    LowVram,
    Standard,
    HighVram,
    UltraVram,
}

/// 4-tier GPU VRAM ladder: `<16 GiB` (LowVram), `16..21 GiB` (Standard), `21..70 GiB` (HighVram), `>=70 GiB` (UltraVram).
#[must_use]
pub const fn classify_vram_tier(gpu_vram_mib: Option<u32>) -> VramTier {
    match gpu_vram_mib {
        Some(v) if v >= 70_000 => VramTier::UltraVram,
        Some(v) if v >= 21_000 => VramTier::HighVram,
        Some(v) if v < 16_000 => VramTier::LowVram,
        _ => VramTier::Standard,
    }
}

#[derive(Debug, Clone)]
pub struct TrainPlanRequest {
    pub project_name: String,
    pub preset: String,
    pub base_model: String,
    pub prediction_type: String,
    pub trigger_word: String,
    pub image_count: u32,
    pub effective_batch: u32,
    pub target_steps: u32,
    pub max_train_steps_override: Option<u32>,
    pub network_dim: Option<u32>,
    pub network_alpha: Option<u32>,
    pub conv_dim: Option<u32>,
    pub conv_alpha: Option<u32>,
    pub unet_lr: Option<f64>,
    pub gpu_vram_mib: Option<u32>,
    pub has_alpha_masks: bool,
    pub base_model_path: Option<String>,
    pub runtime_dataset_config_path: Option<String>,
    pub runtime_subset_dir: String,
    pub runtime_output_dir: String,
    pub runtime_logging_dir: String,
    pub out_config_dir: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltTrainPlan {
    pub preset: String,
    pub vram_tier: VramTier,
    pub image_count: u32,
    pub batch_size: u32,
    pub grad_accum: u32,
    pub steps_per_epoch: u32,
    pub max_train_epochs: u32,
    pub total_steps: u32,
    pub lr_warmup_steps: u32,
    pub save_every_n_epochs: u32,
    pub network_dim: u32,
    pub network_alpha: u32,
    pub conv_dim: Option<u32>,
    pub conv_alpha: Option<u32>,
    pub unet_lr: f64,
    pub masked_loss: bool,
    pub gradient_checkpointing: bool,
    pub optimizer_type: String,
    pub scale_v_pred_loss: bool,
    pub train_config_path: PathBuf,
    pub dataset_config_path: PathBuf,
}

impl BuiltTrainPlan {
    #[must_use]
    pub fn to_plan_config(&self, req: &TrainPlanRequest) -> TrainingPlanConfig {
        let preset = if self.preset == "lora" {
            LoraPreset::Lora
        } else {
            LoraPreset::Locon
        };
        let prediction_type = if self.scale_v_pred_loss {
            PredictionType::Vpred
        } else {
            PredictionType::Eps
        };
        let vram_gb = req.gpu_vram_mib.map_or(16, |mib| mib.div_ceil(1024));
        TrainingPlanConfig {
            project_name: req.project_name.clone(),
            preset,
            base_model: req.base_model.clone(),
            prediction_type,
            trigger_word: req.trigger_word.clone(),
            vram_gb,
            image_count: self.image_count,
            network_dim: self.network_dim,
            network_alpha: self.network_alpha,
            conv_dim: self.conv_dim,
            conv_alpha: self.conv_alpha,
            resolution: 1024,
            batch_size: self.batch_size,
            grad_accum: self.grad_accum,
            steps_per_epoch: self.steps_per_epoch,
            max_train_steps: self.total_steps,
            epochs: self.max_train_epochs,
            lr_warmup_steps: self.lr_warmup_steps,
            learning_rate: self.unet_lr,
            text_encoder_lr: 0.0,
            optimizer: self.optimizer_type.clone(),
            lr_scheduler: "cosine".to_owned(),
            save_every_n_epochs: self.save_every_n_epochs,
            masked_loss: self.masked_loss,
            gradient_checkpointing: self.gradient_checkpointing,
            scale_v_pred_loss: self.scale_v_pred_loss,
            seed: 42,
            keep_last_n_states: 2,
        }
    }
}

/// Remove stale `*-state` directories before a fresh non-resume run without touching `.safetensors`.
pub fn clear_resume_states(
    checkpoints_dir: &Path,
    state_dir: &Path,
) -> Result<usize, TrainingError> {
    let mut removed = 0_usize;
    for (dir, only_state_suffix) in [(checkpoints_dir, true), (state_dir, false)] {
        if !dir.is_dir() {
            continue;
        }
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            let is_match = path.is_dir()
                && (!only_state_suffix
                    || path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.ends_with("-state")));
            if is_match {
                fs::remove_dir_all(&path)?;
                removed += 1;
            }
        }
    }
    Ok(removed)
}
