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
const MONITOR_INTERVAL: Duration = Duration::from_secs(2);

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
    generation: u64,
    temp_logs: Vec<PathBuf>,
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
        thread::spawn(move || startup.launch(0));
        sidecar
    }

    fn resolve_log_paths(data_dir: Option<&Path>, generation: u64) -> (PathBuf, PathBuf, bool) {
        if let Some(dir) = data_dir {
            let log_dir = dir.join("logs");
            if std::fs::create_dir_all(&log_dir).is_ok() {
                return (
                    log_dir.join("startup.log"),
                    log_dir.join("backend.log"),
                    false,
                );
            }
        }
        let pid = std::process::id();
        let suffix = if generation == 0 {
            format!("{pid}")
        } else {
            format!("{pid}-{generation}")
        };
        (
            env::temp_dir().join(format!("comfy-workbench-startup-{suffix}.log")),
            env::temp_dir().join(format!("comfy-workbench-backend-{suffix}.log")),
            true,
        )
    }

    fn launch(self: Arc<Self>, generation: u64) {
        let data_dir = match data_dir_argument(env::args_os().skip(1)) {
            Ok(dir) => dir,
            Err(error) => {
                self.finish_launch(generation, Err(error), Vec::new());
                return;
            }
        };
        let (startup_log, backend_log, is_temp) =
            Self::resolve_log_paths(data_dir.as_deref(), generation);
        let tracked_temp_logs = if is_temp {
            vec![startup_log.clone(), backend_log.clone()]
        } else {
            Vec::new()
        };

        let result = (|| -> Result<ReadyMessage, String> {
            let token = generate_owner_token()?;
            let mut command = backend_command()?;
            command.args(["--desktop-sidecar", "--attach-or-spawn", "--backend-log"]);
            command.arg(&backend_log);
            if let Some(ref dir) = data_dir {
                command.arg("--data-dir").arg(dir);
            }
            command
                .env("COMFY_WORKBENCH_TOKEN", &token)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(File::create(&startup_log).map_or_else(|_| Stdio::inherit(), Stdio::from));
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(0x0800_0000);
            }

            let stdout = {
                let mut state = self.state.lock().map_err(|_| "E_SIDECAR_LOCK".to_owned())?;
                if state.stopping || state.generation != generation {
                    return Err("E_SIDECAR_STOPPING".to_owned());
                }
                let mut child = command.spawn().map_err(|err| {
                    eprintln!("[sidecar] failed to spawn backend server: {err}");
                    "E_SIDECAR_START".to_owned()
                })?;
                let stdout = child.stdout.take().ok_or_else(|| {
                    eprintln!("[sidecar] backend stdout pipe unavailable");
                    "E_SIDECAR_START".to_owned()
                })?;
                state.child = Some(child);
                stdout
            };
            read_ready(stdout).map_err(|code| {
                if let Some(summary) = read_startup_error_summary(&startup_log) {
                    eprintln!(
                        "[sidecar] startup failed ({code}): {summary}; log={}",
                        startup_log.display()
                    );
                } else {
                    eprintln!(
                        "[sidecar] startup failed ({code}); log={}",
                        startup_log.display()
                    );
                }
                code
            })
        })();

        self.finish_launch(generation, result, tracked_temp_logs);
    }

    fn finish_launch(
        self: Arc<Self>,
        generation: u64,
        result: Result<ReadyMessage, String>,
        tracked_temp_logs: Vec<PathBuf>,
    ) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        if state.stopping || state.generation != generation {
            let child = state.child.take();
            drop(state);
            if let Some(child) = child {
                shutdown_child(child);
            }
            return;
        }
        state.temp_logs.extend(tracked_temp_logs);
        let mut watch_child = false;
        let child_to_cleanup = match result {
            Ok(msg) => {
                state.config = Some(BackendConfig::ready(msg.port, msg.token));
                if msg.attached {
                    // Attached to an existing standalone server: reap the short-lived helper
                    // process without terminating the external daemon on Tauri exit.
                    state.child.take()
                } else {
                    watch_child = state.child.is_some();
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
        if watch_child {
            let monitor = Arc::clone(&self);
            thread::spawn(move || monitor.monitor_child(generation));
        }
    }

    fn monitor_child(&self, generation: u64) {
        loop {
            thread::sleep(MONITOR_INTERVAL);
            let Ok(mut state) = self.state.lock() else {
                return;
            };
            if state.stopping || state.generation != generation {
                return;
            }
            let Some(child) = state.child.as_mut() else {
                return;
            };
            match child.try_wait() {
                Ok(Some(status)) => {
                    eprintln!("[sidecar] backend process exited unexpectedly ({status})");
                    state.child = None;
                    state.config = Some(BackendConfig::failed("E_SIDECAR_EXITED".to_owned()));
                    self.endpoint.notify_all();
                    return;
                }
                Ok(None) => {}
                Err(_) => return,
            }
        }
    }

    pub fn config(&self) -> BackendConfig {
        let Ok(state) = self.state.lock() else {
            return BackendConfig::failed("E_SIDECAR_LOCK".to_owned());
        };
        let Ok(mut state) = self
            .endpoint
            .wait_while(state, |state| state.config.is_none() && !state.stopping)
        else {
            return BackendConfig::failed("E_SIDECAR_LOCK".to_owned());
        };
        if let Some(child) = state.child.as_mut()
            && let Ok(Some(status)) = child.try_wait()
        {
            eprintln!("[sidecar] backend process exited unexpectedly ({status})");
            state.child = None;
            state.config = Some(BackendConfig::failed("E_SIDECAR_EXITED".to_owned()));
        }
        state
            .config
            .clone()
            .unwrap_or_else(|| BackendConfig::failed("E_SIDECAR_STOPPING".to_owned()))
    }

    pub fn restart(self: &Arc<Self>) -> BackendConfig {
        let (previous_child, next_generation) = {
            let Ok(mut state) = self.state.lock() else {
                return BackendConfig::failed("E_SIDECAR_LOCK".to_owned());
            };
            if state.stopping {
                return BackendConfig::failed("E_SIDECAR_STOPPING".to_owned());
            }
            state.generation = state.generation.saturating_add(1);
            state.config = None;
            (state.child.take(), state.generation)
        };
        if let Some(child) = previous_child {
            shutdown_child(child);
        }
        let launcher = Arc::clone(self);
        thread::spawn(move || launcher.launch(next_generation));
        self.config()
    }

    pub fn stop(&self) {
        let (child, temp_logs, had_error) = {
            let Ok(mut state) = self.state.lock() else {
                return;
            };
            state.stopping = true;
            self.endpoint.notify_all();
            let had_error = state
                .config
                .as_ref()
                .is_some_and(|cfg| cfg.spawn_error.is_some());
            (
                state.child.take(),
                std::mem::take(&mut state.temp_logs),
                had_error,
            )
        };
        if let Some(child) = child {
            shutdown_child(child);
        }
        if !had_error {
            for path in temp_logs {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

fn generate_owner_token() -> Result<String, String> {
    let mut bytes = [0_u8; 32];
    SysRng.try_fill_bytes(&mut bytes).map_err(|err| {
        eprintln!("[sidecar] failed to generate session token: {err}");
        "E_SIDECAR_TOKEN".to_owned()
    })?;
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
        _ => {
            eprintln!("[sidecar] --data-dir requires an absolute path");
            Err("E_SIDECAR_DATA_DIR".to_owned())
        }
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
            mpsc::RecvTimeoutError::Timeout => "E_SIDECAR_TIMEOUT".to_owned(),
            mpsc::RecvTimeoutError::Disconnected => "E_SIDECAR_EXITED".to_owned(),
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
        .ok_or_else(|| {
            eprintln!("[sidecar] failed to resolve working directory");
            "E_SIDECAR_HOME".to_owned()
        })?;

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
        eprintln!(
            "[sidecar] COMFY_WORKBENCH_SERVER path does not exist: {}",
            path.display()
        );
        return Err("E_SIDECAR_BINARY".to_owned());
    }

    if let Some(dir) = exe_parent {
        let sibling = dir.join(SERVER_BINARY_NAME);
        if sibling.is_file() {
            return Ok(sibling);
        }
    }

    if let Some(root) = checkout_root {
        let profiles = if cfg!(debug_assertions) {
            ["debug", "release"]
        } else {
            ["release", "debug"]
        };
        for profile in profiles {
            let candidate = root.join("target").join(profile).join(SERVER_BINARY_NAME);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    eprintln!(
        "[sidecar] backend executable {SERVER_BINARY_NAME} not found; build comfy-workbench-server first"
    );
    Err("E_SIDECAR_BINARY".to_owned())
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
