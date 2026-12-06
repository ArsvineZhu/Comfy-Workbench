use std::env;
use std::ffi::OsString;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(4);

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
        let mut bytes = [0u8; 32];
        OsRng.fill_bytes(&mut bytes);
        let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        let startup_log = env::temp_dir().join(format!(
            "comfy-workbench-startup-{}.log",
            std::process::id()
        ));
        let result = (|| {
            let mut command = backend_command()?;
            if let Some(data_dir) = data_dir_argument(env::args_os().skip(1))? {
                command.env("COMFY_STUDIO_DATA_DIR", data_dir);
            }
            command
                .args([
                    "-m",
                    "comfy_studio.cli",
                    "serve",
                    "--desktop-sidecar",
                    "--backend-log",
                ])
                .env("COMFY_STUDIO_TOKEN", &token)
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
                command.creation_flags(0x08000000);
            }

            let stdout = {
                let mut state = self.state.lock().unwrap();
                if state.stopping {
                    return Err("工作台正在退出".to_owned());
                }
                let mut child = command
                    .spawn()
                    .map_err(|err| format!("启动后端进程失败：{err}"))?;
                let stdout = child.stdout.take().expect("stdout is piped");
                state.child = Some(child);
                stdout
            };
            read_ready(stdout)
                .map_err(|error| format!("{error}\n启动日志：{}", startup_log.display()))
        })();

        let mut state = self.state.lock().unwrap();
        if state.stopping {
            return;
        }
        let child = match result {
            Ok(port) => {
                state.config = Some(BackendConfig::ready(port, token));
                None
            }
            Err(error) => {
                state.config = Some(BackendConfig::failed(error));
                state.child.take()
            }
        };
        self.endpoint.notify_all();
        drop(state);
        if let Some(child) = child {
            shutdown_child(child);
        }
    }

    pub fn config(&self) -> BackendConfig {
        let state = self.state.lock().unwrap();
        let state = self
            .endpoint
            .wait_while(state, |state| state.config.is_none() && !state.stopping)
            .unwrap();
        state
            .config
            .clone()
            .unwrap_or_else(|| BackendConfig::failed("工作台正在退出".to_owned()))
    }

    pub fn stop(&self) {
        let child = {
            let mut state = self.state.lock().unwrap();
            state.stopping = true;
            self.endpoint.notify_all();
            state.child.take()
        };
        if let Some(child) = child {
            shutdown_child(child);
        }
    }
}

fn data_dir_argument(mut args: impl Iterator<Item = OsString>) -> Result<Option<PathBuf>, String> {
    if args.find(|argument| argument == "--data-dir").is_none() {
        return Ok(None);
    }
    let data_dir = args.next().map(PathBuf::from);
    match data_dir {
        Some(path) if path.is_absolute() => Ok(Some(path)),
        _ => Err("--data-dir 需要一个绝对路径".to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::{data_dir_argument, env, OsString};

    #[test]
    fn data_dir_uses_an_absolute_path() {
        let data_dir = env::temp_dir().join("工作台资料");
        let arguments = [
            OsString::from("--data-dir"),
            data_dir.clone().into_os_string(),
        ];
        assert_eq!(data_dir_argument(arguments.into_iter()), Ok(Some(data_dir)));
    }

    #[test]
    fn omitted_data_dir_preserves_configured_defaults() {
        assert_eq!(data_dir_argument(std::iter::empty()), Ok(None));
        assert!(data_dir_argument([OsString::from("--data-dir")].into_iter()).is_err());
    }
}

#[derive(Deserialize)]
struct ReadyMessage {
    event: String,
    port: u16,
}

fn read_ready(stdout: ChildStdout) -> Result<u16, String> {
    let (sender, ready) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut sender = Some(sender);
        for line in BufReader::new(stdout).split(b'\n').map_while(Result::ok) {
            if let Ok(message) = serde_json::from_slice::<ReadyMessage>(&line) {
                if message.event == "ready" && message.port != 0 {
                    if let Some(sender) = sender.take() {
                        let _ = sender.send(message.port);
                    }
                }
            }
        }
    });
    ready
        .recv_timeout(STARTUP_TIMEOUT)
        .map_err(|error| match error {
            mpsc::RecvTimeoutError::Timeout => "等待后端就绪超时".to_owned(),
            mpsc::RecvTimeoutError::Disconnected => "后端在就绪前退出".to_owned(),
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

fn find_checkout() -> Option<PathBuf> {
    [env::current_exe().ok(), env::current_dir().ok()]
        .into_iter()
        .flatten()
        .find_map(|path| {
            path.ancestors()
                .find(|parent| {
                    parent.join("pyproject.toml").is_file()
                        && parent.join("src/comfy_studio").is_dir()
                })
                .map(Path::to_path_buf)
        })
}

fn backend_command() -> Result<Command, String> {
    let exe = env::current_exe().map_err(|err| format!("无法定位工作台目录：{err}"))?;
    if let Some(home) = exe.parent() {
        let embedded = home.join("runtime/python/python.exe");
        if embedded.is_file() && home.join("manifest.toml").is_file() {
            let mut command = Command::new(&embedded);
            command.current_dir(home).env("COMFY_KIT_HOME", home);
            return Ok(command);
        }
    }

    let root = find_checkout().ok_or_else(|| "请从解压后的完整便携包启动工作台".to_owned())?;
    let configured = env::var_os("COMFY_STUDIO_PYTHON").filter(|value| !value.is_empty());
    let python = configured.map(PathBuf::from).or_else(|| {
        [".venv/Scripts/python.exe", ".venv/bin/python"]
            .iter()
            .map(|path| root.join(path))
            .find(|path| path.is_file())
    });
    let python = python.ok_or_else(|| {
        "请先运行 uv sync --locked --extra studio --extra cloud 安装开发环境".to_owned()
    })?;
    let mut command = Command::new(python);
    command
        .current_dir(&root)
        .env("COMFY_KIT_HOME", &root)
        .env("PYTHONPATH", root.join("src"));
    Ok(command)
}
