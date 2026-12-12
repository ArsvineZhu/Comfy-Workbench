use std::path::Path;

use toml::{Table, Value as TomlValue};
use workbench_platform::files::atomic_write_text;

use crate::error::TrainingError;
pub use crate::train_plan::{
    BuiltTrainPlan, TrainPlanRequest, VramTier, classify_vram_tier, clear_resume_states,
};

const LOCON_TEMPLATE_TOML: &str = include_str!("../spec/sdxl_locon_wai170.toml");
const LORA_TEMPLATE_TOML: &str = include_str!("../spec/sdxl_lora_wai170.toml");

fn table_section(root: &Table, name: &str) -> Table {
    root.get(name)
        .and_then(TomlValue::as_table)
        .cloned()
        .unwrap_or_default()
}

fn table_bool(t: &Table, key: &str, default: bool) -> bool {
    t.get(key).and_then(TomlValue::as_bool).unwrap_or(default)
}

fn table_i64(t: &Table, key: &str, default: i64) -> i64 {
    t.get(key)
        .and_then(TomlValue::as_integer)
        .unwrap_or(default)
}

#[allow(clippy::cast_precision_loss)]
fn table_f64(t: &Table, key: &str, default: f64) -> f64 {
    t.get(key)
        .and_then(|v| v.as_float().or_else(|| v.as_integer().map(|i| i as f64)))
        .unwrap_or(default)
}

fn escape_toml_str(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

struct ScheduleParams {
    batch_size: u32,
    grad_accum: u32,
    steps_per_epoch: u32,
    max_train_epochs: u32,
    total_steps: u32,
    lr_warmup_steps: u32,
    save_every_n_epochs: u32,
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn compute_schedule(req: &TrainPlanRequest, tier: VramTier) -> ScheduleParams {
    let effective_batch = req.effective_batch.max(1);
    let batch_size = match tier {
        VramTier::LowVram => 1,
        VramTier::Standard => u32::from(req.image_count >= 2 && effective_batch >= 2) + 1,
        VramTier::HighVram | VramTier::UltraVram => {
            req.image_count.min(effective_batch).clamp(1, 4)
        }
    };
    let grad_accum = ((f64::from(effective_batch) / f64::from(batch_size)).round() as u32).max(1);
    let actual_effective = batch_size.saturating_mul(grad_accum).max(1);
    let steps_per_epoch = req.image_count.div_ceil(actual_effective).max(1);
    let max_train_epochs = req.target_steps.div_ceil(steps_per_epoch).clamp(10, 400);
    let total_steps = steps_per_epoch.saturating_mul(max_train_epochs);
    let lr_warmup_steps = ((f64::from(total_steps) * 0.05).round() as u32).max(10);
    let save_every_n_epochs = ((f64::from(max_train_epochs) / 12.0).round() as u32).max(1);
    ScheduleParams {
        batch_size,
        grad_accum,
        steps_per_epoch,
        max_train_epochs,
        total_steps,
        lr_warmup_steps,
        save_every_n_epochs,
    }
}

fn configure_network_section(
    net_sec: &mut Table,
    preset: &str,
    req: &TrainPlanRequest,
) -> (u32, u32, Option<u32>, Option<u32>) {
    let default_dim = u32::try_from(table_i64(net_sec, "network_dim", 32)).unwrap_or(32);
    let default_alpha = u32::try_from(table_i64(net_sec, "network_alpha", 16)).unwrap_or(16);
    let eff_dim = req.network_dim.unwrap_or(default_dim);
    let eff_alpha = req.network_alpha.unwrap_or(default_alpha);
    net_sec.insert(
        "network_dim".to_owned(),
        TomlValue::Integer(i64::from(eff_dim)),
    );
    net_sec.insert(
        "network_alpha".to_owned(),
        TomlValue::Integer(i64::from(eff_alpha)),
    );
    if preset != "locon" {
        return (eff_dim, eff_alpha, None, None);
    }

    let (mut conv_dim_val, mut conv_alpha_val) = (16_u32, 8_u32);
    let mut preserved = Vec::new();
    if let Some(arr) = net_sec.get("network_args").and_then(TomlValue::as_array) {
        for item in arr.iter().filter_map(TomlValue::as_str) {
            if let Some(v) = item.strip_prefix("conv_dim=") {
                if let Ok(parsed) = v.parse::<u32>() {
                    conv_dim_val = parsed;
                }
            } else if let Some(v) = item.strip_prefix("conv_alpha=") {
                if let Ok(parsed) = v.parse::<u32>() {
                    conv_alpha_val = parsed;
                }
            } else {
                preserved.push(TomlValue::String(item.to_owned()));
            }
        }
    }
    let eff_conv_dim = req.conv_dim.unwrap_or(conv_dim_val);
    let eff_conv_alpha = req.conv_alpha.unwrap_or(conv_alpha_val);
    preserved.push(TomlValue::String(format!("conv_dim={eff_conv_dim}")));
    preserved.push(TomlValue::String(format!("conv_alpha={eff_conv_alpha}")));
    net_sec.insert("network_args".to_owned(), TomlValue::Array(preserved));
    (eff_dim, eff_alpha, Some(eff_conv_dim), Some(eff_conv_alpha))
}

fn write_dataset_toml(
    ds_args: &Table,
    req: &TrainPlanRequest,
    batch_size: u32,
    path: &Path,
) -> Result<(), TrainingError> {
    let keep_tokens = u32::from(!req.trigger_word.trim().is_empty());
    let alpha_line = if req.has_alpha_masks {
        "  alpha_mask = true\n"
    } else {
        ""
    };
    let toml_text = format!(
        "[general]\nshuffle_caption = {}\ncaption_extension = \".txt\"\ncaption_tag_dropout_rate = {}\n\
         caption_dropout_rate = {}\nkeep_tokens = {keep_tokens}\nenable_bucket = {}\n\
         min_bucket_reso = {}\nmax_bucket_reso = {}\nbucket_reso_steps = {}\nbucket_no_upscale = {}\n\
         resolution = [1024, 1024]\n\n[[datasets]]\nbatch_size = {batch_size}\n\n\
           [[datasets.subsets]]\n  image_dir = \"{}\"\n  num_repeats = 1\n{alpha_line}",
        table_bool(ds_args, "shuffle_caption", true),
        table_f64(ds_args, "caption_tag_dropout_rate", 0.1),
        table_f64(ds_args, "caption_dropout_rate", 0.05),
        table_bool(ds_args, "enable_bucket", true),
        table_i64(ds_args, "min_bucket_reso", 512),
        table_i64(ds_args, "max_bucket_reso", 1536),
        table_i64(ds_args, "bucket_reso_steps", 64),
        table_bool(ds_args, "bucket_no_upscale", true),
        escape_toml_str(&req.runtime_subset_dir),
    );
    atomic_write_text(path, &toml_text)?;
    Ok(())
}

struct TrainSectionsOut {
    root: Table,
    eff_dim: u32,
    eff_alpha: u32,
    conv_dim: Option<u32>,
    conv_alpha: Option<u32>,
    eff_unet_lr: f64,
    optimizer_type: String,
    use_grad_ckpt: bool,
    is_vpred: bool,
}

fn configure_optimizer_and_training(
    base_sections: &Table,
    req: &TrainPlanRequest,
    tier: VramTier,
    is_vpred: bool,
    sched: &mut ScheduleParams,
) -> (Table, Table, f64, String, bool) {
    let mut opt_sec = table_section(base_sections, "optimizer_arguments");
    let default_lr = table_f64(
        &opt_sec,
        "unet_lr",
        table_f64(&opt_sec, "learning_rate", 2e-4),
    );
    let eff_unet_lr = req.unet_lr.unwrap_or(default_lr);
    opt_sec.insert("learning_rate".to_owned(), TomlValue::Float(eff_unet_lr));
    opt_sec.insert("unet_lr".to_owned(), TomlValue::Float(eff_unet_lr));
    let eff_warmup = if req.max_train_steps_override.is_some_and(|s| s > 0) {
        1
    } else {
        sched.lr_warmup_steps
    };
    opt_sec.insert(
        "lr_warmup_steps".to_owned(),
        TomlValue::Integer(i64::from(eff_warmup)),
    );
    let optimizer_type = match tier {
        VramTier::HighVram | VramTier::UltraVram => {
            opt_sec.insert(
                "optimizer_type".to_owned(),
                TomlValue::String("AdamW".to_owned()),
            );
            opt_sec.insert(
                "optimizer_args".to_owned(),
                TomlValue::Array(vec![TomlValue::String("fused=True".to_owned())]),
            );
            "AdamW".to_owned()
        }
        VramTier::LowVram | VramTier::Standard => opt_sec
            .get("optimizer_type")
            .and_then(TomlValue::as_str)
            .unwrap_or("AdamW8bit")
            .to_owned(),
    };

    let mut train_sec = table_section(base_sections, "training_arguments");
    let use_grad_ckpt =
        tier != VramTier::UltraVram && table_bool(&train_sec, "gradient_checkpointing", true);
    train_sec.insert(
        "gradient_checkpointing".to_owned(),
        TomlValue::Boolean(use_grad_ckpt),
    );
    train_sec.insert(
        "gradient_accumulation_steps".to_owned(),
        TomlValue::Integer(i64::from(sched.grad_accum)),
    );
    if is_vpred {
        train_sec.insert(
            "scale_v_pred_loss_like_noise_pred".to_owned(),
            TomlValue::Boolean(true),
        );
        train_sec.insert("noise_offset".to_owned(), TomlValue::Float(0.0));
    }
    if req.has_alpha_masks {
        train_sec.insert("masked_loss".to_owned(), TomlValue::Boolean(true));
    }
    let effective_max_steps = req
        .max_train_steps_override
        .filter(|&s| s > 0)
        .unwrap_or_else(|| sched.total_steps.max(1));
    sched.total_steps = effective_max_steps;
    train_sec.insert(
        "max_train_steps".to_owned(),
        TomlValue::Integer(i64::from(effective_max_steps)),
    );
    (
        opt_sec,
        train_sec,
        eff_unet_lr,
        optimizer_type,
        use_grad_ckpt,
    )
}

fn assemble_train_sections(
    base_sections: &Table,
    ds_args: &Table,
    req: &TrainPlanRequest,
    preset: &str,
    tier: VramTier,
    dataset_config_path: &Path,
    sched: &mut ScheduleParams,
) -> TrainSectionsOut {
    let is_vpred = matches!(
        req.prediction_type.trim().to_ascii_lowercase().as_str(),
        "v_prediction" | "vpred"
    );
    let model_str = req
        .base_model_path
        .clone()
        .unwrap_or_else(|| format!("/content/models_nvme/checkpoints/{}", req.base_model));
    let mut model_sec = table_section(base_sections, "model_arguments");
    model_sec.insert(
        "pretrained_model_name_or_path".to_owned(),
        TomlValue::String(model_str),
    );
    model_sec.insert(
        "v_parameterization".to_owned(),
        TomlValue::Boolean(is_vpred),
    );
    model_sec.insert("zero_terminal_snr".to_owned(), TomlValue::Boolean(is_vpred));

    let mut dataset_sec = Table::new();
    let dataset_cfg_str = req
        .runtime_dataset_config_path
        .clone()
        .unwrap_or_else(|| dataset_config_path.to_string_lossy().replace('\\', "/"));
    dataset_sec.insert(
        "dataset_config".to_owned(),
        TomlValue::String(dataset_cfg_str),
    );
    for (k, def) in [
        ("cache_latents", true),
        ("cache_latents_to_disk", true),
        ("cache_text_encoder_outputs", false),
    ] {
        dataset_sec.insert(
            k.to_owned(),
            TomlValue::Boolean(table_bool(ds_args, k, def)),
        );
    }

    let mut net_sec = table_section(base_sections, "network_arguments");
    let (eff_dim, eff_alpha, conv_dim, conv_alpha) =
        configure_network_section(&mut net_sec, preset, req);
    let (opt_sec, train_sec, eff_unet_lr, optimizer_type, use_grad_ckpt) =
        configure_optimizer_and_training(base_sections, req, tier, is_vpred, sched);

    let mut save_sec = table_section(base_sections, "saving_arguments");
    save_sec.insert(
        "output_dir".to_owned(),
        TomlValue::String(req.runtime_output_dir.clone()),
    );
    save_sec.insert(
        "output_name".to_owned(),
        TomlValue::String(format!("{}_{preset}", req.project_name)),
    );
    save_sec.insert(
        "save_every_n_epochs".to_owned(),
        TomlValue::Integer(i64::from(sched.save_every_n_epochs)),
    );
    save_sec.insert(
        "logging_dir".to_owned(),
        TomlValue::String(req.runtime_logging_dir.clone()),
    );
    save_sec.insert(
        "log_prefix".to_owned(),
        TomlValue::String(format!("{}_{preset}", req.project_name)),
    );

    let mut root = Table::new();
    for (k, sec) in [
        ("model_arguments", model_sec),
        ("dataset_arguments", dataset_sec),
        ("network_arguments", net_sec),
        ("optimizer_arguments", opt_sec),
        ("training_arguments", train_sec),
        ("saving_arguments", save_sec),
    ] {
        root.insert(k.to_owned(), TomlValue::Table(sec));
    }

    TrainSectionsOut {
        root,
        eff_dim,
        eff_alpha,
        conv_dim,
        conv_alpha,
        eff_unet_lr,
        optimizer_type,
        use_grad_ckpt,
        is_vpred,
    }
}

/// Generate `dataset.toml` and `train_config.toml` build artifacts from SQLite project settings.
pub fn build_train_plan_artifacts(req: &TrainPlanRequest) -> Result<BuiltTrainPlan, TrainingError> {
    let preset = req.preset.trim().to_ascii_lowercase();
    if preset != "locon" && preset != "lora" {
        return Err(TrainingError::InvalidInput(format!(
            "Unsupported preset '{preset}', expected 'locon' or 'lora'"
        )));
    }
    if req.image_count == 0 {
        return Err(TrainingError::InvalidInput(
            "image_count must be > 0 to build a training plan".to_owned(),
        ));
    }

    let base_sections: Table = toml::from_str(if preset == "locon" {
        LOCON_TEMPLATE_TOML
    } else {
        LORA_TEMPLATE_TOML
    })?;
    let tier = classify_vram_tier(req.gpu_vram_mib);
    let mut sched = compute_schedule(req, tier);

    let train_config_path = req.out_config_dir.join("train_config.toml");
    let dataset_config_path = req.out_config_dir.join("dataset.toml");
    let ds_args = table_section(&base_sections, "dataset_arguments");
    write_dataset_toml(&ds_args, req, sched.batch_size, &dataset_config_path)?;

    let out = assemble_train_sections(
        &base_sections,
        &ds_args,
        req,
        &preset,
        tier,
        &dataset_config_path,
        &mut sched,
    );
    atomic_write_text(&train_config_path, &toml::to_string_pretty(&out.root)?)?;

    Ok(BuiltTrainPlan {
        preset,
        vram_tier: tier,
        image_count: req.image_count,
        batch_size: sched.batch_size,
        grad_accum: sched.grad_accum,
        steps_per_epoch: sched.steps_per_epoch,
        max_train_epochs: sched.max_train_epochs,
        total_steps: sched.total_steps,
        lr_warmup_steps: sched.lr_warmup_steps,
        save_every_n_epochs: sched.save_every_n_epochs,
        network_dim: out.eff_dim,
        network_alpha: out.eff_alpha,
        conv_dim: out.conv_dim,
        conv_alpha: out.conv_alpha,
        unet_lr: out.eff_unet_lr,
        masked_loss: req.has_alpha_masks,
        gradient_checkpointing: out.use_grad_ckpt,
        optimizer_type: out.optimizer_type,
        scale_v_pred_loss: out.is_vpred,
        train_config_path,
        dataset_config_path,
    })
}
