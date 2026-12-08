#![allow(clippy::unwrap_used, clippy::expect_used)]

use tempfile::tempdir;

use super::*;

fn write_dummy(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, b"").unwrap();
}

#[test]
fn python_exe_precedence_discovers_portable_and_venv() {
    let root = tempdir().unwrap();
    let worker_venv = if cfg!(windows) {
        root.path()
            .join("python")
            .join(".venv")
            .join("Scripts")
            .join("python.exe")
    } else {
        root.path()
            .join("python")
            .join(".venv")
            .join("bin")
            .join("python")
    };
    write_dummy(&worker_venv);

    let empty_cfg = CoreBootstrapConfig::default();
    let empty_ov = LocalOverrides::default();
    assert_eq!(
        resolve_comfy_python_exe_with(&empty_cfg, &empty_ov, Some(root.path()), None),
        worker_venv
    );
    assert_eq!(
        resolve_worker_python_exe_with(&empty_cfg, &empty_ov, Some(root.path()), None),
        worker_venv
    );

    let repo_venv = if cfg!(windows) {
        root.path().join(".venv").join("Scripts").join("python.exe")
    } else {
        root.path().join(".venv").join("bin").join("python")
    };
    write_dummy(&repo_venv);
    assert_eq!(
        resolve_comfy_python_exe_with(&empty_cfg, &empty_ov, Some(root.path()), None),
        repo_venv
    );
    assert_eq!(
        resolve_worker_python_exe_with(&empty_cfg, &empty_ov, Some(root.path()), None),
        repo_venv
    );

    let portable = if cfg!(windows) {
        root.path()
            .join("runtime")
            .join("python")
            .join("python.exe")
    } else {
        root.path()
            .join("runtime")
            .join("python")
            .join("bin")
            .join("python")
    };
    write_dummy(&portable);
    assert_eq!(
        resolve_comfy_python_exe_with(&empty_cfg, &empty_ov, Some(root.path()), None),
        portable
    );
    assert_eq!(
        resolve_worker_python_exe_with(&empty_cfg, &empty_ov, Some(root.path()), None),
        portable
    );
}

#[test]
fn worker_and_comfy_python_precedence_differ_on_local_override() {
    let root = tempdir().unwrap();
    let portable = if cfg!(windows) {
        root.path()
            .join("runtime")
            .join("python")
            .join("python.exe")
    } else {
        root.path()
            .join("runtime")
            .join("python")
            .join("bin")
            .join("python")
    };
    write_dummy(&portable);

    let empty_cfg = CoreBootstrapConfig::default();
    let mut local_ov = LocalOverrides::default();
    local_ov.local.python_exe = Some("custom-local-python".to_owned());
    assert_eq!(
        resolve_comfy_python_exe_with(&empty_cfg, &local_ov, Some(root.path()), None),
        PathBuf::from("custom-local-python")
    );
    assert_eq!(
        resolve_worker_python_exe_with(&empty_cfg, &local_ov, Some(root.path()), None),
        portable
    );
    assert_eq!(
        resolve_worker_python_exe_with(&empty_cfg, &local_ov, None, None),
        PathBuf::from("custom-local-python")
    );
    assert_eq!(
        resolve_comfy_python_exe_with(&empty_cfg, &local_ov, Some(root.path()), Some("env-python")),
        PathBuf::from("env-python")
    );
    assert_eq!(
        resolve_worker_python_exe_with(
            &empty_cfg,
            &local_ov,
            Some(root.path()),
            Some("env-python")
        ),
        PathBuf::from("env-python")
    );

    let explicit_cfg = CoreBootstrapConfig {
        python_executable: Some(PathBuf::from("explicit-python")),
        ..Default::default()
    };
    assert_eq!(
        resolve_comfy_python_exe_with(
            &explicit_cfg,
            &local_ov,
            Some(root.path()),
            Some("env-python")
        ),
        PathBuf::from("explicit-python")
    );
    assert_eq!(
        resolve_worker_python_exe_with(
            &explicit_cfg,
            &local_ov,
            Some(root.path()),
            Some("env-python")
        ),
        PathBuf::from("explicit-python")
    );
}
