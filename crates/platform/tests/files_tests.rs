#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::thread;
use std::time::Duration;

use tempfile::tempdir;
use workbench_platform::files::{
    atomic_replace_file, atomic_write_bytes, atomic_write_json, atomic_write_text, blob_path,
    blob_rel_path, evict_lru_cache_dir, file_fingerprint, mask_path, safe_rel_path, sha256_bytes,
    sha256_file, validate_safe_slug,
};

#[test]
fn windows_reserved_slugs_and_path_traversal_rejected() {
    for bad in [
        "",
        ".",
        "..",
        "CON",
        "con",
        "con.txt",
        "PRN",
        "AUX",
        "NUL",
        "COM1",
        "LPT9.png",
        "trailing.",
        "trailing ",
        "a/b",
        "a\\b",
    ] {
        assert!(
            validate_safe_slug(bad).is_err(),
            "slug '{bad}' should be rejected"
        );
    }

    for good in ["my-project_v1", "char.01", "a"] {
        assert_eq!(validate_safe_slug(good).unwrap(), good);
    }

    let root = tempdir().unwrap();
    assert!(safe_rel_path("../secret.txt", Some(root.path())).is_err());
    assert!(safe_rel_path("/etc/passwd", Some(root.path())).is_err());
    assert!(safe_rel_path("sub/CON.png", Some(root.path())).is_err());

    let (norm, resolved) = safe_rel_path("./nested\\image.png", Some(root.path())).unwrap();
    assert_eq!(norm, "nested/image.png");
    assert!(resolved.unwrap().ends_with("nested/image.png"));
}

#[test]
fn atomic_writes_hashes_blobs_and_fingerprint() {
    let dir = tempdir().unwrap();
    let txt_path = dir.path().join("sub").join("note.txt");
    atomic_write_text(&txt_path, "line1\r\nline2\r\n").unwrap();
    assert_eq!(fs::read_to_string(&txt_path).unwrap(), "line1\nline2\n");

    let json_path = dir.path().join("meta.json");
    atomic_write_json(&json_path, &serde_json::json!({ "ok": true })).unwrap();
    assert!(
        fs::read_to_string(&json_path)
            .unwrap()
            .contains("\"ok\": true")
    );

    // Overwrite existing file atomically via atomic_replace_file
    let src = dir.path().join("incoming.part");
    let dst = dir.path().join("target.bin");
    atomic_write_bytes(&dst, b"old-data").unwrap();
    atomic_write_bytes(&src, b"new-verified-data").unwrap();
    atomic_replace_file(&src, &dst).unwrap();
    assert_eq!(fs::read(&dst).unwrap(), b"new-verified-data");
    assert!(!src.exists());

    let digest = sha256_bytes(b"new-verified-data");
    assert_eq!(sha256_file(&dst).unwrap(), digest);
    assert_eq!(
        blob_rel_path(&digest).unwrap(),
        format!("assets/blobs/{}/{digest}", &digest[..2])
    );
    assert!(blob_path(dir.path(), &digest).unwrap().ends_with(&digest));
    assert!(
        mask_path(dir.path(), &digest)
            .unwrap()
            .ends_with(format!("{digest}.png"))
    );

    let fp = file_fingerprint(&dst).unwrap();
    assert_eq!(fp.size_bytes, b"new-verified-data".len() as u64);
    assert!(fp.modified_ns > 0);
}

#[test]
fn lru_cache_eviction_respects_byte_and_count_limits() {
    let dir = tempdir().unwrap();
    for idx in 0..5_u8 {
        let file = dir.path().join(format!("thumb_{idx}.webp"));
        fs::write(&file, vec![idx; 100]).unwrap();
        thread::sleep(Duration::from_millis(20));
    }

    let report = evict_lru_cache_dir(dir.path(), 250, 3).unwrap();
    assert_eq!(report.removed_files, 3);
    assert_eq!(report.remaining_files, 2);
    assert_eq!(report.remaining_bytes, 200);
}

#[test]
fn long_content_addressed_paths_over_max_path_succeed() {
    let root = tempdir().unwrap();
    let nested = root
        .path()
        .join("nested_workspace_layer_one_segment_0123456789abcdef")
        .join("nested_workspace_layer_two_segment_0123456789abcdef")
        .join("nested_workspace_layer_three_segment_0123456789abcdef")
        .join("nested_workspace_layer_four_segment_0123456789abcdef");
    let digest = sha256_bytes(b"long-path-payload");
    let blob = blob_path(&nested, &digest).unwrap();
    assert!(
        blob.as_os_str().len() > 260,
        "test path should exceed legacy Windows MAX_PATH"
    );
    atomic_write_bytes(&blob, b"long-path-payload").unwrap();
    assert_eq!(fs::read(&blob).unwrap(), b"long-path-payload");
    assert_eq!(sha256_file(&blob).unwrap(), digest);
}
