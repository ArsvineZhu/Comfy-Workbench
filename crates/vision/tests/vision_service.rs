use std::collections::BTreeMap;
use std::error::Error;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};

use tempfile::TempDir;
use tokio_util::sync::CancellationToken;
use workbench_assets::AssetService;
use workbench_auth::{AuthError, AuthService, CreateGrantRequest, MediaUrlSigner};
use workbench_contracts::{
    AccessLevel, AgentCapability, AssetUserTagState, CvExtractCharacterColorsParams,
    CvExtractCharacterColorsResult, JobStatus, MediaPolicy, PaletteSwatchDto, Principal,
    ResourceKind, VisionAnalyzeRequest, VisionDetectWatermarksParams, VisionDetectWatermarksResult,
    VisionOklabParams, VisionOklabResult, VisionSubjectMaskParams, VisionSubjectMaskResult,
    VisionTagParams, VisionTagResult, VisionUnloadParams, VisionUnloadResult, WatermarkBox,
    WatermarkRegionRect,
};
use workbench_dictionary::{
    DictionaryEntry, DictionaryIndex, DictionarySnapshot, SNAPSHOT_FORMAT_VERSION, TagCategory,
};
use workbench_models::ModelService;
use workbench_platform::config::Manifest;
use workbench_platform::events::EventBus;
use workbench_platform::files::mask_path;
use workbench_platform::jobs::JobScheduler;
use workbench_platform::network::NetworkHub;
use workbench_platform::secrets::MemorySecretStore;
use workbench_platform::store::StudioStore;
use workbench_platform::transfer::TransferEngine;
use workbench_vision::workers::BoxFuture;
use workbench_vision::{NsfwScanQueue, VisionError, VisionService, VisionWorkerOps};

type TestResult = Result<(), Box<dyn Error>>;

const TINY_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08, 0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00,
    0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xDD, 0x8D, 0xB0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E,
    0x44, 0xAE, 0x42, 0x60, 0x82,
];

const TINY_PNG_B: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08, 0xD7, 0x63, 0x60, 0xF8, 0xCF, 0x00,
    0x00, 0x03, 0x02, 0x01, 0x00, 0x4D, 0xCE, 0x26, 0xA9, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E,
    0x44, 0xAE, 0x42, 0x60, 0x82,
];

struct MockVisionWorker {
    nsfw_sha_hint: String,
    mask_calls: AtomicUsize,
}

impl VisionWorkerOps for MockVisionWorker {
    fn tag(
        &self,
        params: VisionTagParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<VisionTagResult, VisionError>> {
        let is_nsfw_target = params.image_path.contains(&self.nsfw_sha_hint);
        Box::pin(async move {
            let mut categories = BTreeMap::new();
            let mut general = BTreeMap::new();
            let mut rating = BTreeMap::new();
            general.insert("1girl".to_owned(), 0.96);
            general.insert("long_hair".to_owned(), 0.91);
            if is_nsfw_target {
                general.insert("nude".to_owned(), 0.88);
                rating.insert("explicit".to_owned(), 0.86);
            } else {
                general.insert("school_uniform".to_owned(), 0.89);
                rating.insert("general".to_owned(), 0.95);
            }
            categories.insert("general".to_owned(), general);
            categories.insert("rating".to_owned(), rating);
            Ok(VisionTagResult {
                categories,
                providers_used: vec!["CPUExecutionProvider".to_owned()],
            })
        })
    }

    fn subject_mask(
        &self,
        params: VisionSubjectMaskParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<VisionSubjectMaskResult, VisionError>> {
        self.mask_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            let out = PathBuf::from(&params.output_mask_path);
            if let Some(parent) = out.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::write(&out, TINY_PNG)?;
            Ok(VisionSubjectMaskResult {
                output_mask_path: params.output_mask_path,
                width: 1,
                height: 1,
            })
        })
    }

    fn detect_watermarks(
        &self,
        _params: VisionDetectWatermarksParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<VisionDetectWatermarksResult, VisionError>> {
        Box::pin(async move {
            Ok(VisionDetectWatermarksResult {
                boxes: vec![WatermarkBox {
                    x: 0.75,
                    y: 0.85,
                    w: 0.2,
                    h: 0.1,
                    confidence: 0.82,
                }],
                providers_used: vec!["CPUExecutionProvider".to_owned()],
            })
        })
    }

    fn oklab(
        &self,
        params: VisionOklabParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<VisionOklabResult, VisionError>> {
        Box::pin(async move {
            Ok(VisionOklabResult {
                is_subject: params.mask_path.is_some(),
                coverage: if params.mask_path.is_some() {
                    0.42
                } else {
                    1.0
                },
                width: 1,
                height: 1,
                average_hex: "#4466aa".to_owned(),
                selected_average_hex: "#4466aa".to_owned(),
                swatches: vec![PaletteSwatchDto {
                    hex: "#4466aa".to_owned(),
                    r: 68,
                    g: 102,
                    b: 170,
                    fraction: 1.0,
                }],
            })
        })
    }

    fn unload(
        &self,
        _params: VisionUnloadParams,
    ) -> BoxFuture<'_, Result<VisionUnloadResult, VisionError>> {
        Box::pin(async move {
            Ok(VisionUnloadResult {
                unloaded: vec!["pixai".to_owned()],
            })
        })
    }

    fn extract_character_colors(
        &self,
        _params: CvExtractCharacterColorsParams,
        _cancel: CancellationToken,
    ) -> BoxFuture<'_, Result<CvExtractCharacterColorsResult, VisionError>> {
        Box::pin(async move {
            Ok(CvExtractCharacterColorsResult {
                colors: vec!["#2255cc".to_owned(), "#ee5577".to_owned()],
            })
        })
    }
}

fn repo_manifest() -> Result<Manifest, Box<dyn Error>> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .ok_or("missing repo root")?;
    Ok(Manifest::from_file(root.join("manifest.toml"))?)
}

fn sample_dictionary() -> Arc<RwLock<DictionaryIndex>> {
    let entries = [
        ("1girl", "1女孩", 5_000_000),
        ("long_hair", "长发", 3_000_000),
        ("nude", "裸体", 1_000_000),
        ("school_uniform", "校服", 900_000),
        ("twintails", "双马尾", 800_000),
    ]
    .into_iter()
    .map(|(canonical, translation, post_count)| DictionaryEntry {
        canonical: canonical.to_owned(),
        category: TagCategory::General,
        post_count,
        aliases: Vec::new(),
        translation: translation.to_owned(),
        wiki: String::new(),
    })
    .collect();
    Arc::new(RwLock::new(DictionaryIndex::from_snapshot(
        DictionarySnapshot {
            version: SNAPSHOT_FORMAT_VERSION,
            revision: "test".to_owned(),
            sources: Vec::new(),
            entries,
        },
    )))
}

fn seed_dummy_vision_models(vision_root: &Path, manifest: &Manifest) -> TestResult {
    for spec in manifest.all_vision_models().values() {
        let dest = vision_root.join(&spec.path);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&dest, b"dummy-model")?;
    }
    Ok(())
}

struct TestHarness {
    _tmp: TempDir,
    data_dir: PathBuf,
    auth: AuthService,
    assets: AssetService,
    jobs: JobScheduler,
    mock_worker: Arc<MockVisionWorker>,
    vision: VisionService,
    nsfw_sha: String,
    safe_sha: String,
}

impl TestHarness {
    fn new(seed_models: bool) -> Result<Self, Box<dyn Error>> {
        let tmp = TempDir::new()?;
        let data_dir = tmp.path().join("data");
        let models_dir = tmp.path().join("models");
        let vision_models_dir = data_dir.join("models");
        let manifest = repo_manifest()?;
        if seed_models {
            seed_dummy_vision_models(&vision_models_dir, &manifest)?;
        }

        let store = StudioStore::open(data_dir.join("studio.sqlite3"))?;
        let events = EventBus::new(128);
        let auth = AuthService::new(store.clone(), events.clone());
        let signer = MediaUrlSigner::from_secret_bytes(b"test-signing-key-32-bytes-long!!");
        let assets = AssetService::new(
            &data_dir,
            store.clone(),
            auth.clone(),
            events.clone(),
            signer,
        );
        let jobs = JobScheduler::new(store.clone(), events);
        let transfer = TransferEngine::new(NetworkHub::new()?);
        let models = ModelService::new(
            manifest,
            &models_dir,
            &vision_models_dir,
            store.clone(),
            jobs.clone(),
            transfer,
            Arc::new(MemorySecretStore::new()),
        )
        .with_auto_download(seed_models);

        let nsfw_asset = assets.import_bytes(TINY_PNG)?;
        let safe_asset = assets.import_bytes(TINY_PNG_B)?;
        let mock_worker = Arc::new(MockVisionWorker {
            nsfw_sha_hint: nsfw_asset.sha256.clone(),
            mask_calls: AtomicUsize::new(0),
        });
        let vision = VisionService::new(
            &data_dir,
            store,
            auth.clone(),
            assets.clone(),
            models,
            sample_dictionary(),
            mock_worker.clone(),
        );
        Ok(Self {
            _tmp: tmp,
            data_dir,
            auth,
            assets,
            jobs,
            mock_worker,
            vision,
            nsfw_sha: nsfw_asset.sha256,
            safe_sha: safe_asset.sha256,
        })
    }
}

fn assert_agent_redaction_policies(h: &TestHarness) -> TestResult {
    let minted = h
        .auth
        .mint_token("vision-agent", vec![AgentCapability::AssetRead], None)?;
    let agent = h.auth.verify_token(&minted.token)?;

    let ungranted = h.vision.effective_tags(&agent, &h.nsfw_sha);
    assert!(matches!(
        ungranted,
        Err(VisionError::Auth(AuthError::GrantRequired(_)))
    ));

    let _ = h.auth.grant_resource(CreateGrantRequest {
        token_id: agent.id().to_owned(),
        resource_kind: ResourceKind::Asset,
        resource_id: h.nsfw_sha.clone(),
        access_level: AccessLevel::Read,
        media_policy: MediaPolicy::SafeImagesOnly,
        expires_at: None,
    })?;

    let agent_tags = h.vision.effective_tags(&agent, &h.nsfw_sha)?;
    assert!(agent_tags.redacted);
    assert!(!agent_tags.tags.iter().any(|t| t.is_nsfw));
    assert!(!agent_tags.tags.iter().any(|t| t.tag == "explicit"));
    assert!(agent_tags.tags.iter().any(|t| t.tag == "1girl"));

    let nsfw_minted =
        h.auth
            .mint_token("vision-nsfw-agent", vec![AgentCapability::AssetRead], None)?;
    let nsfw_agent = h.auth.verify_token(&nsfw_minted.token)?;
    let _ = h.auth.grant_resource(CreateGrantRequest {
        token_id: nsfw_agent.id().to_owned(),
        resource_kind: ResourceKind::Asset,
        resource_id: h.nsfw_sha.clone(),
        access_level: AccessLevel::Read,
        media_policy: MediaPolicy::IncludeNsfw,
        expires_at: None,
    })?;
    let nsfw_agent_tags = h.vision.effective_tags(&nsfw_agent, &h.nsfw_sha)?;
    assert!(!nsfw_agent_tags.redacted);
    assert!(nsfw_agent_tags.tags.iter().any(|t| t.tag == "nude"));
    Ok(())
}

#[tokio::test]
async fn analyze_effective_tags_redaction_and_nsfw_queue_end_to_end() -> TestResult {
    let h = TestHarness::new(true)?;

    // 1. Owner runs full analysis (tag + subject mask + palette + character colors + watermarks).
    let analysis = h
        .vision
        .analyze_asset(
            &Principal::Owner,
            &h.nsfw_sha,
            &VisionAnalyzeRequest {
                tag: true,
                palette: true,
                character_colors: true,
                watermarks: true,
                use_subject_mask: true,
                ..VisionAnalyzeRequest::default()
            },
            CancellationToken::new(),
        )
        .await?;

    assert!(!analysis.redacted);
    assert!(
        analysis
            .nsfw
            .as_ref()
            .is_some_and(|v| v.is_nsfw && v.level == "explicit")
    );
    assert_eq!(analysis.character_colors.len(), 2);
    assert_eq!(analysis.watermark_candidates.len(), 1);
    assert!(mask_path(&h.data_dir, &h.nsfw_sha)?.is_file());
    assert_eq!(h.mock_worker.mask_calls.load(Ordering::SeqCst), 1);

    // 2. recompute_palette reuses cached mask without calling subject_mask again.
    let recomputed = h
        .vision
        .recompute_palette(
            &Principal::Owner,
            &h.nsfw_sha,
            true,
            Some(0.5),
            Some(4),
            CancellationToken::new(),
        )
        .await?;
    assert!(recomputed.is_subject);
    assert_eq!(h.mock_worker.mask_calls.load(Ordering::SeqCst), 1);

    // 3. User tag revisions merge cleanly with model tags + dictionary enrichment.
    let _ = h
        .assets
        .set_user_tag(&h.nsfw_sha, "long_hair", AssetUserTagState::Removed)?;
    let _ = h
        .assets
        .set_user_tag(&h.nsfw_sha, "twintails", AssetUserTagState::Added)?;
    let owner_tags = h.vision.effective_tags(&Principal::Owner, &h.nsfw_sha)?;
    assert!(!owner_tags.redacted);
    assert!(
        owner_tags
            .tags
            .iter()
            .any(|t| t.tag == "twintails" && t.zh == "双马尾" && t.source == "user")
    );
    assert!(owner_tags.tags.iter().any(|t| t.tag == "nude" && t.is_nsfw));
    assert!(!owner_tags.tags.iter().any(|t| t.tag == "long_hair"));
    assert_eq!(owner_tags.removed_tags, vec!["long_hair".to_owned()]);

    // 4. Ungranted Agent gets GRANT_REQUIRED; SafeImagesOnly redacts; IncludeNsfw allows.
    assert_agent_redaction_policies(&h)?;

    // 5. Watermark region validation & persistence.
    let saved_rects = h.vision.save_watermark_regions(
        &Principal::Owner,
        &h.nsfw_sha,
        &[WatermarkRegionRect {
            x: 0.1,
            y: 0.2,
            w: 0.3,
            h: 0.2,
        }],
    )?;
    assert_eq!(saved_rects.len(), 1);
    assert!(
        h.vision
            .save_watermark_regions(
                &Principal::Owner,
                &h.nsfw_sha,
                &[WatermarkRegionRect {
                    x: 0.1,
                    y: 0.2,
                    w: -0.1,
                    h: 0.2,
                }],
            )
            .is_err()
    );

    // 6. JobScheduler-backed NsfwScanQueue scans both assets (1 cached NSFW, 1 newly scanned safe).
    let queue = NsfwScanQueue::new(h.vision, h.jobs.clone());
    let scan_shas = vec![h.nsfw_sha, h.safe_sha];
    let job = queue.enqueue_scan(&Principal::Owner, &scan_shas)?;
    let summary = queue.run_scan_job(&job.id, &scan_shas).await?;

    assert_eq!(summary.total, 2);
    assert_eq!(summary.scanned, 2);
    assert_eq!(summary.nsfw_count, 1);
    assert_eq!(summary.safe_count, 1);
    assert_eq!(summary.failed, 0);

    let final_job = h.jobs.snapshot(&job.id)?.ok_or("missing job snapshot")?;
    assert_eq!(final_job.status, JobStatus::Succeeded);
    Ok(())
}

#[tokio::test]
async fn analyze_returns_model_missing_without_downloading() -> TestResult {
    let h = TestHarness::new(false)?;
    let err = h
        .vision
        .analyze_asset(
            &Principal::Owner,
            &h.nsfw_sha,
            &VisionAnalyzeRequest {
                tag: true,
                ..VisionAnalyzeRequest::default()
            },
            CancellationToken::new(),
        )
        .await;
    assert!(matches!(err, Err(VisionError::ModelMissing(_))));
    Ok(())
}

#[test]
fn fast_nsfw_batch_preserves_authoritative_pixai_verdict() -> TestResult {
    let h = TestHarness::new(false)?;
    h.assets
        .set_nsfw_verdict(&h.nsfw_sha, true, "explicit", 0.97, "pixai")?;
    let batch = h
        .vision
        .evaluate_fast_nsfw_batch(std::slice::from_ref(&h.nsfw_sha))?;
    let verdict = batch
        .get(&h.nsfw_sha)
        .and_then(Option::as_ref)
        .ok_or("missing verdict")?;
    assert!(verdict.is_nsfw);
    assert_eq!(verdict.source, "pixai");
    assert!(h.assets.is_nsfw(&h.nsfw_sha)?);
    Ok(())
}

#[test]
fn pixai_explicit_tag_above_032_marks_nsfw_without_rating_category() -> TestResult {
    let tags = vec![
        ("general".to_owned(), "1girl".to_owned(), 0.96),
        ("general".to_owned(), "solo".to_owned(), 0.91),
        ("general".to_owned(), "nipples".to_owned(), 0.36),
    ];
    let eval = workbench_vision::evaluate_tags_nsfw(&tags).ok_or("expected verdict")?;
    assert!(eval.is_nsfw);
    assert_eq!(eval.level, "explicit");
    assert_eq!(eval.source, "pixai");
    Ok(())
}

#[test]
fn single_suggestive_tag_is_questionable_while_two_cooccurring_escalate() -> TestResult {
    let single = vec![
        ("general".to_owned(), "1girl".to_owned(), 0.95),
        ("general".to_owned(), "underboob".to_owned(), 0.50),
    ];
    let eval_single = workbench_vision::evaluate_tags_nsfw(&single).ok_or("expected verdict")?;
    assert!(!eval_single.is_nsfw);
    assert_eq!(eval_single.level, "questionable");

    let combo = vec![
        ("general".to_owned(), "1girl".to_owned(), 0.95),
        ("general".to_owned(), "underboob".to_owned(), 0.44),
        ("general".to_owned(), "see-through".to_owned(), 0.41),
    ];
    let eval_combo = workbench_vision::evaluate_tags_nsfw(&combo).ok_or("expected verdict")?;
    assert!(eval_combo.is_nsfw);
    assert_eq!(eval_combo.level, "explicit");
    Ok(())
}

#[test]
fn safe_portrait_tags_stay_safe() -> TestResult {
    let safe = vec![
        ("general".to_owned(), "1girl".to_owned(), 0.98),
        ("general".to_owned(), "school_uniform".to_owned(), 0.88),
        ("general".to_owned(), "sunset".to_owned(), 0.72),
    ];
    let eval = workbench_vision::evaluate_tags_nsfw(&safe).ok_or("expected verdict")?;
    assert!(!eval.is_nsfw);
    assert_eq!(eval.level, "safe");
    Ok(())
}

#[test]
fn prompt_text_detects_explicit_and_ignores_loras() -> TestResult {
    let safe =
        workbench_vision::evaluate_prompt_text_nsfw("<lora:style_v1:0.8>, 1girl, blue_sky, smile");
    assert!(safe.is_none());

    let v = workbench_vision::evaluate_prompt_text_nsfw(
        "<lora:foo:1.0>, 1girl, (nude:1.2), silver hair",
    )
    .ok_or("expected explicit prompt verdict")?;
    assert!(v.is_nsfw);
    assert_eq!(v.level, "explicit");
    assert_eq!(v.source, "prompt_meta");
    Ok(())
}

#[test]
fn fast_visual_distinguishes_blue_landscape_from_skin_exposure() -> TestResult {
    let tmp = TempDir::new()?;
    let blue_path = tmp.path().join("blue.png");
    let blue_img = image::ImageBuffer::from_pixel(128, 128, image::Rgb([40_u8, 120_u8, 220_u8]));
    blue_img.save(&blue_path)?;
    let blue_v =
        workbench_vision::evaluate_image_fast_visual(&blue_path).ok_or("blue eval failed")?;
    assert!(!blue_v.is_nsfw);
    assert_eq!(blue_v.level, "safe");
    assert_eq!(blue_v.source, "fast_visual");

    let skin_path = tmp.path().join("skin.png");
    let skin_img = image::ImageBuffer::from_pixel(128, 128, image::Rgb([238_u8, 196_u8, 174_u8]));
    skin_img.save(&skin_path)?;
    let skin_v =
        workbench_vision::evaluate_image_fast_visual(&skin_path).ok_or("skin eval failed")?;
    assert!(skin_v.is_nsfw);
    assert_eq!(skin_v.level, "explicit");
    assert_eq!(skin_v.source, "fast_visual");
    Ok(())
}

#[test]
fn png_ztxt_prompt_metadata_short_circuits_before_visual() -> TestResult {
    use std::io::Write;
    let tmp = TempDir::new()?;
    let png_path = tmp.path().join("meta.png");
    let img = image::ImageBuffer::from_pixel(64, 64, image::Rgb([30_u8, 90_u8, 200_u8]));
    img.save(&png_path)?;

    let raw = fs::read(&png_path)?;
    let iend_offset = raw.len() - 12;
    let prompt_json = serde_json::json!({
        "1": {
            "class_type": "PromptIDE",
            "inputs": {
                "positive": "1girl, completely nude",
                "negative": "lowres"
            }
        }
    })
    .to_string();

    let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    encoder.write_all(prompt_json.as_bytes())?;
    let compressed = encoder.finish()?;

    let mut payload = Vec::new();
    payload.extend_from_slice(b"prompt\0\0");
    payload.extend_from_slice(&compressed);

    let mut out = Vec::new();
    out.extend_from_slice(&raw[..iend_offset]);
    out.extend_from_slice(&u32::try_from(payload.len())?.to_be_bytes());
    out.extend_from_slice(b"zTXt");
    out.extend_from_slice(&payload);
    out.extend_from_slice(&[0_u8; 4]);
    out.extend_from_slice(&raw[iend_offset..]);
    fs::write(&png_path, &out)?;

    let verdict =
        workbench_vision::evaluate_fast_file_nsfw(&png_path).ok_or("fast file eval failed")?;
    assert!(verdict.is_nsfw);
    assert_eq!(verdict.source, "prompt_meta");
    Ok(())
}
