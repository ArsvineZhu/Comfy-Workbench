#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde_json::Value;
use tempfile::tempdir;
use workbench_platform::config::read_runtime_file;

fn server_bin() -> &'static str {
    env!("CARGO_BIN_EXE_comfy-workbench-server")
}

#[tokio::test]
async fn sidecar_spawn_attach_or_spawn_and_stdin_eof_shutdown() {
    let data_dir = tempdir().unwrap();
    let empty_repo = tempdir().unwrap();

    // 1. Spawn primary server in --desktop-sidecar mode on ephemeral port 0
    let mut primary = Command::new(server_bin())
        .arg("--data-dir")
        .arg(data_dir.path())
        .arg("--repo-root")
        .arg(empty_repo.path())
        .arg("--desktop-sidecar")
        .arg("--port")
        .arg("0")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    let stdout = primary.stdout.take().unwrap();
    let mut reader = BufReader::new(stdout);
    let mut ready_line = String::new();
    let n = reader.read_line(&mut ready_line).unwrap();
    assert!(n > 0, "expected ready JSON line from primary sidecar");

    let ready: Value = serde_json::from_str(ready_line.trim()).unwrap();
    assert_eq!(ready["event"], "ready");
    assert_eq!(ready["attached"], false);
    let port = ready["port"].as_u64().unwrap() as u16;
    let token = ready["token"].as_str().unwrap().to_owned();
    assert!(port > 0);
    assert!(!token.is_empty());

    // 2. Runtime file exists and matches
    let runtime = read_runtime_file(data_dir.path()).unwrap().unwrap();
    assert_eq!(runtime.port, port);
    assert_eq!(runtime.token, token);

    // 3. /health and authenticated /api/system/info respond
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let health: Value = client
        .get(format!("http://127.0.0.1:{port}/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["ok"], true);
    assert_eq!(health["pid"], u64::from(runtime.pid));

    let info: Value = client
        .get(format!("http://127.0.0.1:{port}/api/system/info"))
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info["principal"]["kind"], "owner");

    // 4. Second process with --attach-or-spawn detects live instance, prints attached:true, exits 0
    let second = Command::new(server_bin())
        .arg("--data-dir")
        .arg(data_dir.path())
        .arg("--repo-root")
        .arg(empty_repo.path())
        .arg("--attach-or-spawn")
        .output()
        .unwrap();
    assert!(
        second.status.success(),
        "attach-or-spawn failed: {}",
        String::from_utf8_lossy(&second.stderr)
    );
    let attached_line = String::from_utf8_lossy(&second.stdout);
    let attached: Value = serde_json::from_str(attached_line.trim()).unwrap();
    assert_eq!(attached["event"], "ready");
    assert_eq!(attached["attached"], true);
    assert_eq!(attached["port"], u64::from(port));
    assert_eq!(attached["token"], token);

    // 5. Closing primary stdin triggers graceful shutdown and runtime file cleanup
    drop(primary.stdin.take());
    let mut exited = false;
    for _ in 0..50 {
        if let Some(status) = primary.try_wait().unwrap() {
            assert!(status.success(), "primary exited with {status}");
            exited = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if !exited {
        let _ = primary.kill();
        panic!("primary sidecar did not exit cleanly after stdin EOF");
    }

    assert!(read_runtime_file(data_dir.path()).unwrap().is_none());
}
