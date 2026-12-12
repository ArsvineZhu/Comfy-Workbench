use std::fs;
use std::path::PathBuf;

use clap::Subcommand;
use workbench_contracts::{
    AssetDetail, NsfwCheckPayload, NsfwCheckResponse, SignedAssetSummary, SignedMediaUrlsResponse,
    VisionAnalysisResult, VisionAnalyzePayload, VisionAnalyzeRequest, VisionComputeMode,
};

use crate::client::DaemonClient;
use crate::error::CliError;
use crate::output::print_value;

#[derive(Debug, Subcommand)]
pub enum AssetsCmd {
    /// List assets visible to the caller
    List {
        #[arg(long, default_value_t = false)]
        vision_only: bool,
        #[arg(long, default_value_t = 50)]
        limit: usize,
    },
    /// Inspect asset metadata, tags, palettes, and signed URLs
    Get { sha256: String },
    /// Download a granted asset's image or thumbnail via its signed media URL
    Download {
        sha256: String,
        #[arg(long)]
        out: PathBuf,
        #[arg(long, default_value_t = false)]
        thumb: bool,
    },
}

#[derive(Debug, Subcommand)]
pub enum VisionCmd {
    /// Analyze a granted asset (tagging, palette, character colors, watermarks)
    Analyze {
        sha256: String,
        #[arg(long, default_value_t = false)]
        no_tag: bool,
        #[arg(long, default_value_t = false)]
        no_palette: bool,
        #[arg(long, default_value_t = false)]
        watermarks: bool,
        #[arg(long, default_value_t = false)]
        character_colors: bool,
        #[arg(long, default_value = "auto")]
        compute_mode: String,
    },
    /// Run fast Rust NSFW check for one or more asset SHA-256 digests
    NsfwCheck { shas: Vec<String> },
}

pub fn parse_vision_compute_mode(raw: &str) -> Result<VisionComputeMode, CliError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "auto" => Ok(VisionComputeMode::Auto),
        "cloud" | "colab" | "gpu" => Ok(VisionComputeMode::Cloud),
        "local" | "cpu" => Ok(VisionComputeMode::Local),
        other => Err(CliError::Usage(format!(
            "invalid --compute-mode '{other}', expected auto|cloud|local"
        ))),
    }
}

pub async fn run_assets(
    client: &DaemonClient,
    cmd: AssetsCmd,
    as_json: bool,
) -> Result<(), CliError> {
    match cmd {
        AssetsCmd::List { vision_only, limit } => {
            let items: Vec<SignedAssetSummary> = client
                .get_json(
                    "/api/assets",
                    &[
                        ("visionOnly", vision_only.to_string()),
                        ("limit", limit.to_string()),
                    ],
                )
                .await?;
            print_value(&items, as_json, |list| {
                if list.is_empty() {
                    return "No assets found.".to_owned();
                }
                list.iter()
                    .map(|a| {
                        format!(
                            "{} {}x{} {} nsfw={:?}",
                            &a.summary.sha256[..12.min(a.summary.sha256.len())],
                            a.summary.width,
                            a.summary.height,
                            a.summary.mime_type,
                            a.summary.nsfw
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
        AssetsCmd::Get { sha256 } => {
            let detail: AssetDetail = client
                .get_json(&format!("/api/assets/{sha256}"), &[])
                .await?;
            print_value(&detail, as_json, |d| {
                format!(
                    "{} {}x{} tags={} user_tags={} redacted={}",
                    d.summary.sha256,
                    d.summary.width,
                    d.summary.height,
                    d.tags.len(),
                    d.user_tags.len(),
                    d.redacted
                )
            })
        }
        AssetsCmd::Download { sha256, out, thumb } => {
            let signed: SignedMediaUrlsResponse = client
                .get_json(&format!("/api/assets/{sha256}/signed-urls"), &[])
                .await?;
            let url = if thumb {
                signed.urls.thumb_url
            } else {
                signed.urls.blob_url
            };
            let (bytes, ct) = client.get_bytes(&url).await?;
            if let Some(parent) = out.parent().filter(|p| !p.as_os_str().is_empty()) {
                fs::create_dir_all(parent)?;
            }
            fs::write(&out, &bytes)?;
            let summary = serde_json::json!({
                "sha256": sha256,
                "out": out.display().to_string(),
                "bytes": bytes.len(),
                "contentType": ct,
                "thumb": thumb,
            });
            print_value(&summary, as_json, |_| {
                format!(
                    "Downloaded {} bytes ({ct}) to {}",
                    bytes.len(),
                    out.display()
                )
            })
        }
    }
}

pub async fn run_vision(
    client: &DaemonClient,
    cmd: VisionCmd,
    as_json: bool,
) -> Result<(), CliError> {
    match cmd {
        VisionCmd::Analyze {
            sha256,
            no_tag,
            no_palette,
            watermarks,
            character_colors,
            compute_mode,
        } => {
            let mode = parse_vision_compute_mode(&compute_mode)?;
            let payload = VisionAnalyzePayload {
                sha256,
                request: VisionAnalyzeRequest {
                    tag: !no_tag,
                    palette: !no_palette,
                    use_subject_mask: true,
                    character_colors,
                    watermarks,
                    compute_mode: mode,
                    raw_threshold: None,
                    color_count: None,
                    watermark_threshold: None,
                },
            };
            let res: VisionAnalysisResult = client
                .post_json("/api/vision/analyze", Some(&payload))
                .await?;
            print_value(&res, as_json, |r| {
                format!(
                    "{} tags={} palettes={} colors={} watermarks={} cloud={} redacted={}",
                    r.sha256,
                    r.tags.len(),
                    r.palettes.len(),
                    r.character_colors.len(),
                    r.watermark_candidates.len(),
                    r.used_cloud,
                    r.redacted
                )
            })
        }
        VisionCmd::NsfwCheck { shas } => {
            let res: NsfwCheckResponse = client
                .post_json("/api/vision/nsfw/check", Some(&NsfwCheckPayload { shas }))
                .await?;
            print_value(&res, as_json, |r| {
                r.results
                    .iter()
                    .map(|(sha, v)| format!("{} -> {:?}", &sha[..12.min(sha.len())], v))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
    }
}
