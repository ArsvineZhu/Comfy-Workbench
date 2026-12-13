use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};

use flate2::read::GzDecoder;
use image::{GenericImageView, ImageFormat, Rgb, RgbImage};
use tempfile::TempDir;
use workbench_training::{
    AuditConfig, AuditInputItem, PrepareItemInput, TrainPlanRequest, VramTier, WatermarkRegionRect,
    assign_sdxl_bucket, build_calibration_workspace, build_dataset_tar_gz,
    build_train_plan_artifacts, classify_vram_tier, clear_resume_states,
    extract_image_color_features, parse_train_progress, prepare_dataset_artifacts,
    publish_color_profile_json, run_dataset_audit,
};

fn write_gradient_png(
    path: &std::path::Path,
    width: u32,
    height: u32,
    invert: bool,
    tweak: u8,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut img = RgbImage::new(width, height);
    for (px_x, px_y, px) in img.enumerate_pixels_mut() {
        let rx = u8::try_from((px_x * 255 / width.max(1)).min(255)).unwrap_or(0);
        let gy = u8::try_from((px_y * 255 / height.max(1)).min(255)).unwrap_or(0);
        let red = if invert { 255 - rx } else { rx };
        let green = if invert { 255 - gy } else { gy };
        let blue = red.saturating_add(tweak) / 2;
        *px = Rgb([red, green, blue]);
    }
    img.save_with_format(path, ImageFormat::Png)?;
    Ok(())
}

#[test]
fn dhash_and_near_duplicate_clustering_on_synthetic_images()
-> Result<(), Box<dyn std::error::Error>> {
    let tmp = TempDir::new()?;
    let p1 = tmp.path().join("img1.png");
    let p2 = tmp.path().join("img2.png");
    let p3 = tmp.path().join("img3.png");
    write_gradient_png(&p1, 1024, 1024, false, 0)?;
    write_gradient_png(&p2, 1024, 1024, false, 2)?;
    write_gradient_png(&p3, 1024, 1024, true, 0)?;

    let mut tags = BTreeMap::new();
    tags.insert("1girl".to_owned(), 0.95);
    tags.insert("sunlight".to_owned(), 0.80);
    tags.insert("blue_eyes".to_owned(), 0.70);

    let items = vec![
        AuditInputItem {
            sha256: "a".repeat(64),
            group_folder: "main".to_owned(),
            excluded: false,
            disk_path: p1,
            caption_override: None,
            raw_general_tags: tags.clone(),
            ..AuditInputItem::default()
        },
        AuditInputItem {
            sha256: "b".repeat(64),
            group_folder: "main".to_owned(),
            excluded: false,
            disk_path: p2,
            caption_override: None,
            raw_general_tags: tags.clone(),
            ..AuditInputItem::default()
        },
        AuditInputItem {
            sha256: "c".repeat(64),
            group_folder: "main".to_owned(),
            excluded: false,
            disk_path: p3,
            caption_override: None,
            raw_general_tags: tags,
            ..AuditInputItem::default()
        },
    ];

    let cfg = AuditConfig {
        project_name: "alice".to_owned(),
        trigger_word: "alice_char".to_owned(),
        ..AuditConfig::default()
    };
    let report = run_dataset_audit(&items, &cfg);
    assert_eq!(report.summary.active_count, 3);
    assert_eq!(report.summary.gold_res_count, 3);
    assert_eq!(report.summary.low_res_count, 0);
    assert_eq!(report.summary.duplicate_cluster_count, 1);
    assert_eq!(report.duplicate_clusters.len(), 1);
    assert_eq!(report.duplicate_clusters[0].members.len(), 2);
    assert_eq!(report.buckets.len(), 1);
    assert_eq!(report.buckets[0].label, "1024x1024");
    assert_eq!(report.folders.len(), 1);
    assert_eq!(report.folders[0].folder, "main");
    assert!(!report.tag_stats.is_empty());
    assert!(report.no_lighting_files.is_empty());
    assert_eq!(report.summary.tagged_count, 3);
    assert_eq!(report.summary.lighting_covered_count, 3);
    Ok(())
}

#[test]
fn sdxl_bucketing_and_rgba_watermark_alpha_mask_baking() -> Result<(), Box<dyn std::error::Error>> {
    assert_eq!(
        assign_sdxl_bucket(1024, 1024, 1024 * 1024, 512, 1536, 64, true),
        (1024, 1024)
    );
    assert_eq!(
        assign_sdxl_bucket(832, 1216, 1024 * 1024, 512, 1536, 64, true),
        (832, 1216)
    );

    let tmp = TempDir::new()?;
    let src_img = tmp.path().join("wide.png");
    write_gradient_png(&src_img, 2048, 1024, false, 0)?;

    let mut raw_tags = BTreeMap::new();
    raw_tags.insert("1girl".to_owned(), 0.92);
    raw_tags.insert("masterpiece".to_owned(), 0.99); // blacklisted!
    raw_tags.insert("long_hair".to_owned(), 0.85);
    raw_tags.insert("hat".to_owned(), 0.70);

    let item = PrepareItemInput {
        audit: AuditInputItem {
            sha256: "d".repeat(64),
            group_folder: "outdoors".to_owned(),
            excluded: false,
            disk_path: src_img,
            caption_override: None,
            raw_general_tags: raw_tags,
            raw_character_tags: BTreeMap::new(),
            user_added_tags: vec!["ribbon".to_owned()],
            user_removed_tags: BTreeSet::from(["hat".to_owned()]),
            ..AuditInputItem::default()
        },
        stem_hint: "outdoors_sample".to_owned(),
        mask_rects: vec![WatermarkRegionRect {
            x: 0.75,
            y: 0.75,
            w: 0.25,
            h: 0.25,
        }],
    };
    let cfg = AuditConfig {
        project_name: "alice".to_owned(),
        trigger_word: "alice_char".to_owned(),
        max_long_side: 1536,
        ..AuditConfig::default()
    };
    let subset_dir = tmp.path().join("dataset");
    let manifest_path = tmp.path().join("manifest.json");
    let summary = prepare_dataset_artifacts(&[item], &cfg, &subset_dir, &manifest_path, false)?;
    assert_eq!(summary.prepared_count, 1);
    assert_eq!(summary.downscaled_count, 1);
    assert_eq!(summary.masked_count, 1);
    assert!(summary.has_alpha_masks);

    let out_png = subset_dir.join("0001_outdoors_sample.png");
    let out_txt = subset_dir.join("0001_outdoors_sample.txt");
    let decoded = image::open(&out_png)?;
    assert_eq!(decoded.dimensions(), (1536, 768));
    let rgba = decoded.to_rgba8();
    assert_eq!(rgba.get_pixel(10, 10)[3], 255);
    assert_eq!(rgba.get_pixel(1400, 700)[3], 0);

    let caption = fs::read_to_string(&out_txt)?;
    assert!(caption.starts_with("alice char, ribbon, 1girl, long hair"));
    assert!(!caption.contains("masterpiece"));
    assert!(!caption.contains("hat"));

    let tar_path = tmp.path().join("bundle.tar.gz");
    let tar_bytes = build_dataset_tar_gz(&subset_dir, &[], &tar_path)?;
    assert!(tar_bytes > 0);
    let mut archive = tar::Archive::new(GzDecoder::new(File::open(&tar_path)?));
    let entry_names: Vec<String> = archive
        .entries()?
        .filter_map(Result::ok)
        .filter_map(|e| {
            e.path()
                .ok()
                .map(|p| p.to_string_lossy().replace('\\', "/"))
        })
        .collect();
    assert!(
        entry_names
            .iter()
            .any(|n| n.ends_with("0001_outdoors_sample.png"))
    );
    assert!(
        entry_names
            .iter()
            .any(|n| n.ends_with("0001_outdoors_sample.txt"))
    );
    Ok(())
}

#[test]
fn four_tier_vram_ladder_vpred_toml_and_state_pruning() -> Result<(), Box<dyn std::error::Error>> {
    assert_eq!(classify_vram_tier(Some(12_000)), VramTier::LowVram);
    assert_eq!(classify_vram_tier(Some(16_384)), VramTier::Standard);
    assert_eq!(classify_vram_tier(Some(24_576)), VramTier::HighVram);
    assert_eq!(classify_vram_tier(Some(81_920)), VramTier::UltraVram);

    let tmp = TempDir::new()?;
    let req = TrainPlanRequest {
        project_name: "alice".to_owned(),
        preset: "locon".to_owned(),
        base_model: "NoobAI-XL-Vpred.safetensors".to_owned(),
        prediction_type: "v_prediction".to_owned(),
        trigger_word: "alice_char".to_owned(),
        image_count: 60,
        effective_batch: 4,
        target_steps: 1800,
        max_train_steps_override: None,
        network_dim: Some(32),
        network_alpha: Some(16),
        conv_dim: Some(16),
        conv_alpha: Some(8),
        unet_lr: Some(1.5e-4),
        gpu_vram_mib: Some(81_920),
        has_alpha_masks: true,
        base_model_path: None,
        runtime_dataset_config_path: None,
        runtime_subset_dir: "/content/lora_work/alice/dataset".to_owned(),
        runtime_output_dir: "/content/lora_work/alice/out".to_owned(),
        runtime_logging_dir: "/content/lora_work/alice/logs".to_owned(),
        out_config_dir: tmp.path().to_path_buf(),
    };
    let built = build_train_plan_artifacts(&req)?;
    assert_eq!(built.vram_tier, VramTier::UltraVram);
    assert_eq!(built.batch_size, 4);
    assert_eq!(built.optimizer_type, "AdamW");
    assert!(!built.gradient_checkpointing);
    assert!(built.masked_loss);
    assert!(built.scale_v_pred_loss);

    let train_toml = fs::read_to_string(&built.train_config_path)?;
    assert!(train_toml.contains("v_parameterization = true"));
    assert!(train_toml.contains("zero_terminal_snr = true"));
    assert!(train_toml.contains("scale_v_pred_loss_like_noise_pred = true"));
    assert!(train_toml.contains("masked_loss = true"));
    assert!(train_toml.contains("max_train_steps = "));
    assert!(!train_toml.contains("max_train_epochs = "));
    let ds_toml = fs::read_to_string(&built.dataset_config_path)?;
    assert!(ds_toml.contains("alpha_mask = true"));

    let ckpt_dir = tmp.path().join("checkpoints");
    let state_dir = tmp.path().join("states");
    fs::create_dir_all(ckpt_dir.join("alice-000001-state"))?;
    fs::create_dir_all(state_dir.join("stale"))?;
    fs::write(ckpt_dir.join("alice.safetensors"), b"weights")?;
    let removed = clear_resume_states(&ckpt_dir, &state_dir)?;
    assert_eq!(removed, 2);
    assert!(ckpt_dir.join("alice.safetensors").is_file());
    assert!(!ckpt_dir.join("alice-000001-state").exists());
    Ok(())
}

#[test]
fn kohya_progress_parser_and_cielab_calibration() -> Result<(), Box<dyn std::error::Error>> {
    let lines = vec![
        "[run_train] Resuming from checkpoint (step 100/500) -> epoch 2".to_owned(),
        "epoch 2/10".to_owned(),
        "steps:  45%|████▌     | 90/500 [01:30<01:50, 1.25s/it, avr_loss=0.0842, lr=0.00018]"
            .to_owned(),
        "saving checkpoint: /content/out/alice_locon-000002.safetensors".to_owned(),
    ];
    let parsed = parse_train_progress(&lines, Some(10)).ok_or("expected progress")?;
    assert!(parsed.resumed);
    assert_eq!(parsed.resume_base_step, 100);
    assert_eq!(parsed.session_step, 90);
    assert_eq!(parsed.cumulative_step, 190);
    assert_eq!(parsed.total_steps, 500);
    assert_eq!(parsed.current_epoch, Some(2));
    assert_eq!(parsed.total_epochs, Some(10));
    assert_eq!(parsed.avr_loss, Some(0.0842));
    assert_eq!(parsed.learning_rate, Some(0.00018));
    assert_eq!(
        parsed.latest_checkpoint.as_deref(),
        Some("alice_locon-000002.safetensors")
    );
    let snap = parsed.to_snapshot("training");
    assert_eq!(snap.step, Some(190));

    let zero_pct_lines = vec![
        "steps:   0%|          | 12/5400 [00:25<3:45:00, 2.10s/it, avr_loss=0.0812]".to_owned(),
    ];
    let zero_parsed = parse_train_progress(&zero_pct_lines, Some(200))
        .ok_or("expected progress for 0% empty bar")?;
    assert_eq!(zero_parsed.session_step, 12);
    assert_eq!(zero_parsed.total_steps, 5400);
    assert_eq!(zero_parsed.avr_loss, Some(0.0812));

    let tmp = TempDir::new()?;
    let day_png = tmp.path().join("day_skin.png");
    let night_png = tmp.path().join("night_skin.png");
    RgbImage::from_pixel(128, 128, Rgb([235, 195, 175]))
        .save_with_format(&day_png, ImageFormat::Png)?;
    let mut night_img = RgbImage::from_pixel(128, 128, Rgb([28, 34, 52]));
    for y in 24..104 {
        for x in 24..104 {
            night_img.put_pixel(x, y, Rgb([195, 150, 132]));
        }
    }
    night_img.save_with_format(&night_png, ImageFormat::Png)?;

    let f_day = extract_image_color_features(&day_png, "day_skin.png", &"e".repeat(64), 384);
    let f_night = extract_image_color_features(&night_png, "night_skin.png", &"f".repeat(64), 384);
    assert!(!f_day.skipped);
    assert!(!f_night.skipped);

    let tags = BTreeMap::from([
        (
            "day_skin.png".to_owned(),
            BTreeSet::from(["sunlight".to_owned()]),
        ),
        (
            "night_skin.png".to_owned(),
            BTreeSet::from(["night".to_owned()]),
        ),
    ]);
    let semantic_ws = build_calibration_workspace(
        "alice_multi",
        &[f_day.clone(), f_night.clone()],
        &tags,
        "semantic",
        3,
        &BTreeMap::new(),
    )?;
    assert_eq!(semantic_ws.profile.version, 1);
    assert_eq!(semantic_ws.profile.source_count, 2);
    assert_eq!(semantic_ws.profile.used_count, 2);
    assert_eq!(semantic_ws.profile.regimes.len(), 2);
    assert_eq!(
        semantic_ws.profile.regimes[0].skin_anchors.swatches.len(),
        5
    );

    let cluster_ws = build_calibration_workspace(
        "alice_cluster",
        &[f_day, f_night],
        &tags,
        "cluster",
        2,
        &BTreeMap::new(),
    )?;
    assert_eq!(cluster_ws.profile.strategy, "cluster");
    assert_eq!(cluster_ws.profile.regimes.len(), 2);

    let out_dir = tmp.path().join("color_profiles");
    let written = publish_color_profile_json(&semantic_ws.profile, std::slice::from_ref(&out_dir))?;
    assert_eq!(written.len(), 1);
    let exported = fs::read_to_string(out_dir.join("alice_multi.json"))?;
    let parsed_json: serde_json::Value = serde_json::from_str(&exported)?;
    assert_eq!(parsed_json["version"], 1);
    assert_eq!(
        parsed_json["regimes"][0]["skinAnchors"]["luma"]
            .as_array()
            .map(Vec::len),
        Some(5)
    );
    Ok(())
}

#[test]
fn kohya_resume_progress_parser_avoids_epoch_and_step_drift()
-> Result<(), Box<dyn std::error::Error>> {
    let resumed_reset_lines = vec![
        "[run_train] Resuming FemmeSoule_LoCon_locon-000085-state: epoch 85/130 (step 2295/3500) -> epoch 86".to_owned(),
        "epoch 1/130".to_owned(),
        "2026-12-10 12:21:37 INFO     epoch is incremented. current_epoch: dataset.py:551 (0, epoch: 1)".to_owned(),
        "steps:   1%|          | 31/3500 [01:08<2:08:36, 2.22s/it, avr_loss=0.0572]".to_owned(),
    ];
    let resumed_reset = parse_train_progress(&resumed_reset_lines, Some(130))
        .ok_or("expected progress for resumed reset-epoch run")?;
    assert!(resumed_reset.resumed);
    assert_eq!(resumed_reset.current_epoch, Some(86));
    assert_eq!(resumed_reset.total_epochs, Some(130));
    assert_eq!(resumed_reset.cumulative_step, 2326);
    assert_eq!(resumed_reset.total_steps, 3500);
    assert!((resumed_reset.percent - 66.5).abs() < 0.05);
    assert_eq!(resumed_reset.eta_seconds, Some(2606));

    let resumed_continued_lines = vec![
        "[run_train] Resuming FemmeSoule_LoCon_locon-000085-state: epoch 85/130 (step 2295/3500) -> epoch 86".to_owned(),
        "epoch 86/130".to_owned(),
        "steps:  66%|██████    | 2326/3500 [01:08<43:26, 2.22s/it, avr_loss=0.0572]".to_owned(),
    ];
    let resumed_continued = parse_train_progress(&resumed_continued_lines, Some(130))
        .ok_or("expected progress for resumed non-reset run")?;
    assert_eq!(resumed_continued.current_epoch, Some(86));
    assert_eq!(resumed_continued.cumulative_step, 2326);
    Ok(())
}

#[test]
fn formats_already_completed_exit_code_2_clearly() {
    let lines = vec![
        "[run_train] Already completed step 2295/2000 (epoch 85/200) in FemmeSoule_LoCon_locon-000085-state.".to_owned(),
    ];
    let msg = workbench_training::runner_stages::format_remote_exit_error(2, &lines);
    assert!(msg.contains("Already completed step 2295/2000 (epoch 85/200)"));
    assert!(msg.contains("续训已达目标步数"));
    assert_eq!(
        workbench_training::runner_stages::format_remote_exit_error(1, &lines),
        "Remote training exited with code 1"
    );
}

#[test]
fn folds_carriage_returns_coalesces_tqdm_and_dedups_epoch_wraps() {
    let mut norm = workbench_training::runner_stages::PollLogNormalizer::default();
    let chunk1 = concat!(
        "\rsteps:  39%|████| 2107/5400 [1:13:45<1:55:16, 2.10s/it, avr_loss=0.0527]",
        "\rsteps:  39%|████| 2108/5400 [1:13:47<1:55:14, 2.10s/it, avr_loss=0.0536]\n",
        "2026-12-10 11:04:14 INFO     epoch is incremented. current_epoch: dataset.py:551\n",
        "                               79, epoch: 80\n",
        "2026-12-10 11:04:14 INFO     epoch is incremented. current_epoch: dataset.py:551\n",
        "                               79, epoch: 80\n",
        "steps:  40%|████| 2134/5400 [1:14:40<1:54:17, 2.10s/it, avr_loss=0.0510]\r",
        "steps:  40%|████| 2137/5400 [1:14:46<1:54:10, 2.10s/it, avr_loss=0.0530]",
    );
    let out1 = norm.push_chunk(chunk1, false);
    assert_eq!(out1.len(), 3);
    assert!(out1[0].contains("2108/5400"));
    assert!(!out1[0].contains("2107/5400"));
    assert_eq!(
        out1[1],
        "2026-12-10 11:04:14 INFO     epoch is incremented. current_epoch: dataset.py:551 (79, epoch: 80)"
    );
    assert!(out1[2].contains("2137/5400"));

    let out2 = norm.push_chunk("steps:  40%|██", false);
    assert!(out2.is_empty());
    let out3 = norm.push_chunk(
        "██| 2140/5400 [1:14:50<1:54:00, 2.10s/it, avr_loss=0.0501]",
        false,
    );
    assert_eq!(out3.len(), 1);
    assert!(out3[0].contains("2140/5400"));
}
