use std::error::Error;
use std::path::{Path, PathBuf};
use std::time::Duration;

use tempfile::TempDir;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{CvExtractCharacterColorsParams, VisionOklabParams, VisionUnloadParams};
use workbench_vision::{VisionError, VisionWorkerConfig, VisionWorkerOps, VisionWorkerPool};

type TestResult = Result<(), Box<dyn Error>>;

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .map_or_else(|| PathBuf::from("."), Path::to_path_buf)
}

fn find_python_exe() -> PathBuf {
    let root = repo_root();
    for rel in [".venv/Scripts/python.exe", ".venv/bin/python"] {
        let candidate = root.join(rel);
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from(if cfg!(windows) {
        "python.exe"
    } else {
        "python3"
    })
}

fn create_synthetic_png(python_exe: &Path, path: &Path) -> TestResult {
    let script = r"
import sys
from PIL import Image, ImageDraw
img = Image.new('RGB', (128, 128), (245, 245, 248))
draw = ImageDraw.Draw(img)
draw.rectangle([20, 16, 108, 60], fill=(40, 110, 220))
draw.rectangle([28, 60, 100, 112], fill=(220, 70, 95))
draw.ellipse([48, 30, 80, 58], fill=(250, 215, 190))
draw.rectangle([30, 72, 98, 90], fill=(35, 175, 120))
img.save(sys.argv[1], 'PNG')
";
    let status = std::process::Command::new(python_exe)
        .args(["-c", script])
        .arg(path)
        .status()?;
    assert!(status.success(), "failed to generate synthetic PNG");
    Ok(())
}

#[tokio::test]
async fn real_python_vision_worker_oklab_and_unload() -> TestResult {
    let root = repo_root();
    let python_exe = find_python_exe();
    let tmp = TempDir::new()?;
    let img_path = tmp.path().join("sample.png");
    create_synthetic_png(&python_exe, &img_path)?;

    let pool = VisionWorkerPool::new(
        VisionWorkerConfig::new(&python_exe)
            .with_python_path(root.join("python"))
            .with_cwd(&root),
    );

    let oklab = pool
        .oklab(
            VisionOklabParams {
                image_path: img_path.to_string_lossy().into_owned(),
                mask_path: None,
                threshold: None,
                color_count: Some(4),
            },
            CancellationToken::new(),
        )
        .await?;

    assert_eq!(oklab.width, 128);
    assert_eq!(oklab.height, 128);
    assert!(!oklab.is_subject);
    assert!(oklab.average_hex.starts_with('#'));
    assert!(!oklab.swatches.is_empty());

    let unload = pool.unload(VisionUnloadParams { model_kind: None }).await?;
    assert!(unload.unloaded.is_empty());

    pool.shutdown().await?;
    Ok(())
}

#[tokio::test]
async fn real_python_cv_worker_character_colors() -> TestResult {
    let root = repo_root();
    let python_exe = find_python_exe();
    let tmp = TempDir::new()?;
    let img_path = tmp.path().join("character.png");
    create_synthetic_png(&python_exe, &img_path)?;

    let pool = VisionWorkerPool::new(
        VisionWorkerConfig::new(&python_exe)
            .with_python_path(root.join("python"))
            .with_cwd(&root),
    );

    let colors = pool
        .extract_character_colors(
            CvExtractCharacterColorsParams {
                image_path: img_path.to_string_lossy().into_owned(),
                max_colors: Some(3),
            },
            CancellationToken::new(),
        )
        .await?;

    assert!(!colors.colors.is_empty());
    assert!(colors.colors.iter().all(|hex| hex.starts_with('#')));

    pool.shutdown().await?;
    Ok(())
}

#[tokio::test]
async fn cv_worker_timeout_kills_and_respawns_fresh_worker() -> TestResult {
    let python_exe = find_python_exe();
    let tmp = TempDir::new()?;
    let marker = tmp.path().join("hung_once.marker");
    let script_path = tmp.path().join("mock_hang_cv.py");
    let script = format!(
        r##"
import json, pathlib, sys, time

marker = pathlib.Path({marker:?})
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    if req.get("method") == "$/cancel":
        continue
    if not marker.exists():
        marker.write_text("1", encoding="utf-8")
        time.sleep(30)
    else:
        reply = {{"jsonrpc": "2.0", "id": req["id"], "result": {{"colors": ["#336699"]}}}}
        sys.stdout.write(json.dumps(reply) + "\n")
        sys.stdout.flush()
"##,
        marker = marker.to_string_lossy()
    );
    std::fs::write(&script_path, script)?;

    let pool = VisionWorkerPool::new(
        VisionWorkerConfig::new(&python_exe)
            .with_cv_timeout(Duration::from_millis(1500))
            .with_cv_args(["-u", &script_path.to_string_lossy()]),
    );

    let first = pool
        .extract_character_colors(
            CvExtractCharacterColorsParams {
                image_path: "dummy.png".to_owned(),
                max_colors: Some(3),
            },
            CancellationToken::new(),
        )
        .await;
    assert!(
        matches!(first, Err(VisionError::Timeout(_))),
        "expected Timeout on hung worker, got {first:?}"
    );

    let second = pool
        .extract_character_colors(
            CvExtractCharacterColorsParams {
                image_path: "dummy.png".to_owned(),
                max_colors: Some(3),
            },
            CancellationToken::new(),
        )
        .await?;
    assert_eq!(second.colors, vec!["#336699".to_owned()]);

    pool.shutdown().await?;
    Ok(())
}
