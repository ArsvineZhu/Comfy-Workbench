use std::env;
use std::ffi::OsString;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use rand::TryRng;
use rand::rngs::SysRng;
use serde::{Deserialize, Serialize};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(4);

#[cfg(windows)]
const SERVER_BINARY_NAME: &str = "comfy-workbench-server.exe";
#[cfg(not(windows))]
const SERVER_BINARY_NAME: &str = "comfy-workbench-server";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendConfig {
    base_url: String,
    token: String,
    spawn_error: Option<String>,
}

impl BackendConfig {
    fn ready(port: u16, token: String) -> Self {
        Self {
            base_url: format!("http://127.0.0.1:{port}"),
            token,
            spawn_error: None,
        }
    }

    fn failed(error: String) -> Self {
        Self {
            base_url: String::new(),
            token: String::new(),
            spawn_error: Some(error),
        }
    }
}

#[derive(Default)]
struct State {
    child: Option<Child>,
    config: Option<BackendConfig>,
    stopping: bool,
}

#[derive(Default)]
pub struct Sidecar {
    state: Mutex<State>,
    endpoint: Condvar,
}

impl Sidecar {
    pub fn start() -> Arc<Self> {
        let sidecar = Arc::new(Self::default());
        let startup = Arc::clone(&sidecar);
        thread::spawn(move || startup.launch());
        sidecar
    }

    fn launch(&self) {
        let startup_log = env::temp_dir().join(format!(
            "comfy-workbench-startup-{}.log",
            std::process::id()
        ));
        let backend_log = env::temp_dir().join(format!(
            "comfy-workbench-backend-{}.log",
            std::process::id()
        ));

        let result = (|| -> Result<ReadyMessage, String> {
            let token = generate_owner_token()?;
            let mut command = backend_command()?;
            command.args(["--desktop-sidecar", "--attach-or-spawn", "--backend-log"]);
            command.arg(&backend_log);
            if let Some(data_dir) = data_dir_argument(env::args_os().skip(1))? {
                command.arg("--data-dir").arg(&data_dir);
            }
            command
                .env("COMFY_WORKBENCH_TOKEN", &token)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(
                    File::create(&startup_log)
                        .map(Stdio::from)
                        .unwrap_or_else(|_| Stdio::inherit()),
                );
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(0x0800_0000);
            }

            let stdout = {
                let mut state = self
                    .state
                    .lock()
                    .map_err(|_| "工作台内部状态锁异常".to_owned())?;
                if state.stopping {
                    return Err("工作台正在退出".to_owned());
                }
                let mut child = command
                    .spawn()
                    .map_err(|err| format!("启动后端服务失败：{err}"))?;
                let stdout = child
                    .stdout
                    .take()
                    .ok_or_else(|| "后端 stdout 管道不可用".to_owned())?;
                state.child = Some(child);
                stdout
            };
            read_ready(stdout).map_err(|error| {
                if let Some(summary) = read_startup_error_summary(&startup_log) {
                    format!("{error}：{summary}\n启动日志：{}", startup_log.display())
                } else {
                    format!("{error}\n启动日志：{}", startup_log.display())
                }
            })
        })();

        let Ok(mut state) = self.state.lock() else {
            return;
        };
        if state.stopping {
            return;
        }
        let child_to_cleanup = match result {
            Ok(msg) => {
                state.config = Some(BackendConfig::ready(msg.port, msg.token));
                if msg.attached {
                    // Attached to an existing standalone server: reap the short-lived helper
                    // process without terminating the external daemon on Tauri exit.
                    state.child.take()
                } else {
                    None
                }
            }
            Err(error) => {
                state.config = Some(BackendConfig::failed(error));
                state.child.take()
            }
        };
        let attached_reap = state
            .config
            .as_ref()
            .is_some_and(|cfg| cfg.spawn_error.is_none());
        self.endpoint.notify_all();
        drop(state);

        if let Some(mut child) = child_to_cleanup {
            if attached_reap {
                let _ = child.wait();
            } else {
                shutdown_child(child);
            }
        }
    }

    pub fn config(&self) -> BackendConfig {
        let Ok(state) = self.state.lock() else {
            return BackendConfig::failed("工作台内部状态锁异常".to_owned());
        };
        let Ok(state) = self
            .endpoint
            .wait_while(state, |state| state.config.is_none() && !state.stopping)
        else {
            return BackendConfig::failed("工作台内部状态锁异常".to_owned());
        };
        state
            .config
            .clone()
            .unwrap_or_else(|| BackendConfig::failed("工作台正在退出".to_owned()))
    }

    pub fn stop(&self) {
        let child = {
            let Ok(mut state) = self.state.lock() else {
                return;
            };
            state.stopping = true;
            self.endpoint.notify_all();
            state.child.take()
        };
        if let Some(child) = child {
            shutdown_child(child);
        }
    }
}

fn generate_owner_token() -> Result<String, String> {
    let mut bytes = [0_u8; 32];
    SysRng
        .try_fill_bytes(&mut bytes)
        .map_err(|err| format!("生成会话令牌失败：{err}"))?;
    let mut out = String::with_capacity(64);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    Ok(out)
}

fn data_dir_argument(mut args: impl Iterator<Item = OsString>) -> Result<Option<PathBuf>, String> {
    if !args.any(|argument| argument == "--data-dir") {
        return Ok(None);
    }
    let data_dir = args.next().map(PathBuf::from);
    match data_dir {
        Some(path) if path.is_absolute() => Ok(Some(path)),
        _ => Err("--data-dir 需要一个绝对路径".to_owned()),
    }
}

#[derive(Debug, Deserialize)]
struct ReadyMessage {
    event: String,
    port: u16,
    token: String,
    #[serde(default)]
    attached: bool,
}

fn read_ready(stdout: ChildStdout) -> Result<ReadyMessage, String> {
    let (sender, ready) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut sender = Some(sender);
        for line in BufReader::new(stdout).split(b'\n').map_while(Result::ok) {
            if let Ok(message) = serde_json::from_slice::<ReadyMessage>(&line)
                && message.event == "ready"
                && message.port != 0
                && !message.token.is_empty()
                && let Some(tx) = sender.take()
            {
                let _ = tx.send(message);
            }
        }
    });
    ready
        .recv_timeout(STARTUP_TIMEOUT)
        .map_err(|error| match error {
            mpsc::RecvTimeoutError::Timeout => "等待后端服务就绪超时".to_owned(),
            mpsc::RecvTimeoutError::Disconnected => "后端服务在就绪前退出".to_owned(),
        })
}

fn shutdown_child(mut child: Child) {
    drop(child.stdin.take());
    let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => thread::sleep(Duration::from_millis(25)),
            Err(_) => break,
        }
    }
    if child.kill().is_ok() {
        let _ = child.wait();
    }
}

fn find_checkout_root() -> Option<PathBuf> {
    [env::current_exe().ok(), env::current_dir().ok()]
        .into_iter()
        .flatten()
        .find_map(|path| {
            path.ancestors()
                .find(|parent| {
                    parent.join("Cargo.toml").is_file() && parent.join("manifest.toml").is_file()
                })
                .map(Path::to_path_buf)
        })
}

fn backend_command() -> Result<Command, String> {
    let checkout_root = find_checkout_root();
    let exe_parent = env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));

    let server_bin = resolve_server_binary(exe_parent.as_deref(), checkout_root.as_deref())?;
    let home = checkout_root
        .or(exe_parent)
        .or_else(|| env::current_dir().ok())
        .ok_or_else(|| "无法确定 Comfy Workbench 运行目录".to_owned())?;

    let mut command = Command::new(server_bin);
    command
        .current_dir(&home)
        .env("COMFY_WORKBENCH_HOME", &home);
    Ok(command)
}

fn resolve_server_binary(
    exe_parent: Option<&Path>,
    checkout_root: Option<&Path>,
) -> Result<PathBuf, String> {
    if let Some(configured) = env::var_os("COMFY_WORKBENCH_SERVER").filter(|v| !v.is_empty()) {
        let path = PathBuf::from(configured);
        if path.is_file() {
            return Ok(path);
        }
        return Err(format!(
            "环境变量 COMFY_WORKBENCH_SERVER 指向的文件不存在：{}",
            path.display()
        ));
    }

    if let Some(dir) = exe_parent {
        let sibling = dir.join(SERVER_BINARY_NAME);
        if sibling.is_file() {
            return Ok(sibling);
        }
    }

    if let Some(root) = checkout_root {
        for profile in ["debug", "release"] {
            let candidate = root.join("target").join(profile).join(SERVER_BINARY_NAME);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    Err(format!(
        "未找到后端可执行文件 {SERVER_BINARY_NAME}，请先构建 comfy-workbench-server 或从完整便携包启动"
    ))
}

fn read_startup_error_summary(log_path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(log_path).ok()?;
    let lines: Vec<&str> = raw
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let chosen = lines
        .iter()
        .copied()
        .find(|line| line.to_ascii_lowercase().starts_with("error:"))
        .or_else(|| lines.first().copied())?;
    let cleaned = chosen
        .strip_prefix("error:")
        .or_else(|| chosen.strip_prefix("Error:"))
        .unwrap_or(chosen)
        .trim();
    if cleaned.is_empty() {
        return None;
    }
    let mut summary: String = cleaned.chars().take(280).collect();
    if cleaned.chars().count() > 280 {
        summary.push_str("...");
    }
    Some(summary)
}
