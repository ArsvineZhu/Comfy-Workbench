use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};

use flate2::read::GzDecoder;
use image::{GenericImageView, ImageFormat, Rgb, RgbImage};
use tempfile::TempDir;
use workbench_training::{
    AuditConfig, AuditInputItem, PrepareItemInput, TrainPlanRequest, VramTier, WatermarkRegionRect,
    assign_sdxl_bucket, build_dataset_tar_gz, build_train_plan_artifacts, classify_vram_tier,
    clear_resume_states, compute_color_calibration_profile, export_calibration_profile_json,
    parse_train_progress, prepare_dataset_artifacts, run_dataset_audit,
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
            raw_character_tags: BTreeMap::new(),
            user_added_tags: Vec::new(),
            user_removed_tags: BTreeSet::new(),
        },
        AuditInputItem {
            sha256: "b".repeat(64),
            group_folder: "main".to_owned(),
            excluded: false,
            disk_path: p2,
            caption_override: None,
            raw_general_tags: tags.clone(),
            raw_character_tags: BTreeMap::new(),
            user_added_tags: Vec::new(),
            user_removed_tags: BTreeSet::new(),
        },
        AuditInputItem {
            sha256: "c".repeat(64),
            group_folder: "main".to_owned(),
            excluded: false,
            disk_path: p3,
            caption_override: None,
            raw_general_tags: tags,
            raw_character_tags: BTreeMap::new(),
            user_added_tags: Vec::new(),
            user_removed_tags: BTreeSet::new(),
        },
    ];

    let cfg = AuditConfig {
        project_name: "alice".to_owned(),
        trigger_word: "alice_char".to_owned(),
        ..AuditConfig::default()
    };
    let report = run_dataset_audit(&items, &cfg);
    assert_eq!(report.active_count, 3);
    assert_eq!(report.duplicate_clusters.len(), 1);
    assert_eq!(report.duplicate_clusters[0].members.len(), 2);
    assert_eq!(report.trigger_covered_count, 3);
    assert_eq!(report.lighting_covered_count, 3);

    let summary = report.to_contract_summary();
    assert_eq!(summary.duplicate_groups.len(), 1);
    assert!((summary.trigger_word_coverage - 1.0).abs() < 1e-6);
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

    let tmp = TempDir::new()?;
    let skin_png = tmp.path().join("skin.png");
    let skin_img = RgbImage::from_pixel(64, 64, Rgb([235, 195, 175]));
    skin_img.save_with_format(&skin_png, ImageFormat::Png)?;
    let profile = compute_color_calibration_profile("alice_sunlit", &[skin_png.as_path()], None)?;
    assert_eq!(profile.schema_version, 1);
    assert_eq!(profile.sample_count, 1);
    assert!(profile.target_l_mean > 70.0);
    let out_json = tmp.path().join("alice_sunlit.json");
    export_calibration_profile_json(&profile, &out_json)?;
    assert!(out_json.is_file());
    Ok(())
}
