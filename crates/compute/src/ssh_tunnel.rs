use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::Mutex as AsyncMutex;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{ColabClearSshParams, TunnelStatus};
use workbench_platform::process::{
    ProcessOwnership, ProcessSupervisor, SpawnConfig, SupervisedChild,
};

use crate::colab_requests::default_local_comfy_port;
use crate::provider::{ColabRemoteOps, ComputeError};

const STDERR_TAIL_LIMIT: usize = 60;
const MAX_429_RECOVERY_ATTEMPTS: usize = 2;

#[derive(Debug, Clone)]
pub struct SshTunnelSpec {
    pub session: String,
    pub colab_exe: String,
    pub key_path: PathBuf,
    pub local_port: u16,
    pub remote_port: u16,
    pub connect_timeout_secs: u64,
    pub startup_timeout: Duration,
    pub clear_stale_slots: bool,
}

impl SshTunnelSpec {
    pub fn new(session: impl Into<String>, key_path: impl Into<PathBuf>, local_port: u16) -> Self {
        Self {
            session: session.into(),
            colab_exe: "colab".to_owned(),
            key_path: key_path.into(),
            local_port,
            remote_port: default_local_comfy_port(),
            connect_timeout_secs: 20,
            startup_timeout: Duration::from_secs(30),
            clear_stale_slots: true,
        }
    }
}

/// Converts Windows backslashes to POSIX forward slashes for MSYS/OpenSSH ProxyCommand safety.
pub fn to_posix_slashes(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// Escapes `%` -> `%%` so OpenSSH does not interpret `%h`/`%p`/`%r` inside `ProxyCommand`.
pub fn escape_openssh_percent(cmd: &str) -> String {
    cmd.replace('%', "%%")
}

/// Exact Windows `CommandLineToArgvW` quoting matching Python's `subprocess.list2cmdline`.
pub fn quote_windows_cmdline(args: &[String]) -> String {
    let mut out = String::new();
    for (idx, arg) in args.iter().enumerate() {
        if idx > 0 {
            out.push(' ');
        }
        let need_quote = arg.is_empty() || arg.contains([' ', '\t']);
        if need_quote {
            out.push('"');
        }
        let mut backslashes = 0_usize;
        for ch in arg.chars() {
            match ch {
                '\\' => backslashes += 1,
                '"' => {
                    for _ in 0..=(backslashes * 2) {
                        out.push('\\');
                    }
                    out.push('"');
                    backslashes = 0;
                }
                other => {
                    for _ in 0..backslashes {
                        out.push('\\');
                    }
                    backslashes = 0;
                    out.push(other);
                }
            }
        }
        if need_quote {
            for _ in 0..(backslashes * 2) {
                out.push('\\');
            }
            out.push('"');
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
        }
    }
    out
}

fn quote_posix_shell(args: &[String]) -> String {
    args.iter()
        .map(|arg| {
            if !arg.is_empty()
                && arg.bytes().all(|b| {
                    b.is_ascii_alphanumeric()
                        || matches!(b, b'_' | b'-' | b'.' | b'/' | b':' | b'@')
                })
            {
                arg.clone()
            } else {
                format!("'{}'", arg.replace('\'', "'\"'\"'"))
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Builds an OpenSSH `ProxyCommand` invoking `colab ssh --proxy-mode`, applying Windows POSIX
/// slash normalization, Windows/POSIX quoting, and OpenSSH `%` -> `%%` escaping.
pub fn build_proxy_command(
    session: &str,
    key_path: &Path,
    colab_exe: Option<&str>,
    is_windows: bool,
) -> String {
    let raw_exe = colab_exe
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("colab");
    let exe = if is_windows {
        raw_exe.replace('\\', "/")
    } else {
        raw_exe.to_owned()
    };
    let key = if is_windows {
        to_posix_slashes(key_path)
    } else {
        key_path.to_string_lossy().into_owned()
    };
    let args = vec![
        exe,
        "ssh".to_owned(),
        "--proxy-mode".to_owned(),
        "-s".to_owned(),
        session.to_owned(),
        "--identity".to_owned(),
        key,
    ];
    let quoted = if is_windows {
        quote_windows_cmdline(&args)
    } else {
        quote_posix_shell(&args)
    };
    escape_openssh_percent(&quoted)
}

/// Detects MSYS2 / Cygwin OpenSSH (`msys-2.0.dll` or `cygwin1.dll` beside `ssh.exe`) so
/// `UserKnownHostsFile` uses `/dev/null` instead of Windows `NUL`.
pub fn ssh_null_device(ssh_exe: &Path, is_windows: bool) -> &'static str {
    if !is_windows {
        return "/dev/null";
    }
    if let Some(bin_dir) = ssh_exe.parent()
        && (bin_dir.join("msys-2.0.dll").exists() || bin_dir.join("cygwin1.dll").exists())
    {
        return "/dev/null";
    }
    "NUL"
}

pub fn build_ssh_args(spec: &SshTunnelSpec, ssh_exe: &Path, is_windows: bool) -> Vec<String> {
    let proxy_cmd = build_proxy_command(
        &spec.session,
        &spec.key_path,
        Some(&spec.colab_exe),
        is_windows,
    );
    let null_dev = ssh_null_device(ssh_exe, is_windows);
    let key_str = spec.key_path.to_string_lossy().into_owned();
    let options = [
        "IdentitiesOnly=yes".to_owned(),
        "BatchMode=yes".to_owned(),
        format!("ProxyCommand={proxy_cmd}"),
        "StrictHostKeyChecking=no".to_owned(),
        format!("UserKnownHostsFile={null_dev}"),
        "ExitOnForwardFailure=yes".to_owned(),
        format!("ConnectTimeout={}", spec.connect_timeout_secs),
        "ServerAliveInterval=30".to_owned(),
        "ServerAliveCountMax=3".to_owned(),
    ];

    let mut args = vec![
        "-N".to_owned(),
        "-L".to_owned(),
        format!("{}:127.0.0.1:{}", spec.local_port, spec.remote_port),
        "-i".to_owned(),
        key_str,
    ];
    for opt in options {
        args.push("-o".to_owned());
        args.push(opt);
    }
    args.push("root@colab-runtime".to_owned());
    args
}

/// Detects Colab remote SSH slot exhaustion (HTTP 429 already-active / session limit).
pub fn is_ssh_slot_occupied(stderr_text: &str) -> bool {
    let lower = stderr_text.to_ascii_lowercase();
    lower.contains("429") && (lower.contains("already-active") || lower.contains("session limit"))
}

pub async fn is_local_port_open(port: u16) -> bool {
    tokio::time::timeout(
        Duration::from_millis(250),
        TcpStream::connect(("127.0.0.1", port)),
    )
    .await
    .is_ok_and(|res| res.is_ok())
}

struct ActiveTunnel {
    session: String,
    local_port: u16,
    remote_port: u16,
    child: SupervisedChild,
    stderr_task: JoinHandle<()>,
}

/// Supervises a single OpenSSH Colab tunnel under `ProcessSupervisor` (Windows Job Object)
/// with automatic HTTP 429 stale-session recovery via `ColabRemoteOps::clear_ssh_sessions`.
#[derive(Clone)]
pub struct SshTunnelManager {
    ssh_program: PathBuf,
    supervisor: ProcessSupervisor,
    active: Arc<AsyncMutex<Option<ActiveTunnel>>>,
    last_error: Arc<Mutex<Option<String>>>,
}

impl Default for SshTunnelManager {
    fn default() -> Self {
        Self::new(PathBuf::from("ssh"))
    }
}

impl SshTunnelManager {
    pub fn new(ssh_program: impl Into<PathBuf>) -> Self {
        Self {
            ssh_program: ssh_program.into(),
            supervisor: ProcessSupervisor::new(),
            active: Arc::new(AsyncMutex::new(None)),
            last_error: Arc::new(Mutex::new(None)),
        }
    }

    pub async fn status(&self) -> TunnelStatus {
        let mut guard = self.active.lock().await;
        if let Some(active) = guard.as_mut() {
            if let Ok(None) = active.child.inner_mut().try_wait() {
                return TunnelStatus {
                    active: true,
                    online: false,
                    session: Some(active.session.clone()),
                    local_port: Some(active.local_port),
                    remote_port: Some(active.remote_port),
                    url: Some(format!("http://127.0.0.1:{}", active.local_port)),
                    last_error: None,
                };
            }
            active.stderr_task.abort();
            *guard = None;
        }
        let last_error = self.last_error.lock().ok().and_then(|g| g.clone());
        TunnelStatus {
            active: false,
            online: false,
            session: None,
            local_port: None,
            remote_port: None,
            url: None,
            last_error,
        }
    }

    pub async fn stop_tunnel(&self) -> Result<bool, ComputeError> {
        let maybe = {
            let mut guard = self.active.lock().await;
            guard.take()
        };
        let Some(mut tunnel) = maybe else {
            return Ok(false);
        };
        tunnel.stderr_task.abort();
        tunnel.child.terminate(Duration::from_secs(2)).await?;
        Ok(true)
    }

    pub async fn start_tunnel(
        &self,
        spec: &SshTunnelSpec,
        colab_ops: Option<&dyn ColabRemoteOps>,
        cancel: CancellationToken,
    ) -> Result<TunnelStatus, ComputeError> {
        let args = build_ssh_args(spec, &self.ssh_program, cfg!(windows));
        let spawn_cfg = SpawnConfig::new(&self.ssh_program)
            .args(args)
            .ownership(ProcessOwnership::Managed);
        self.start_tunnel_with_spawn(spec, |_| spawn_cfg.clone(), colab_ops, cancel)
            .await
    }

    /// Launches a supervised tunnel process, retrying up to 2 times when stderr signals HTTP 429
    /// stale remote `sshd` slots by calling `colab_ops.clear_ssh_sessions`.
    pub async fn start_tunnel_with_spawn<F>(
        &self,
        spec: &SshTunnelSpec,
        mut build_spawn: F,
        colab_ops: Option<&dyn ColabRemoteOps>,
        cancel: CancellationToken,
    ) -> Result<TunnelStatus, ComputeError>
    where
        F: FnMut(usize) -> SpawnConfig,
    {
        let _ = self.stop_tunnel().await;
        if is_local_port_open(spec.local_port).await {
            return Err(ComputeError::InvalidInput(format!(
                "local port {} is already in use",
                spec.local_port
            )));
        }

        let mut cleared_429 = 0_usize;
        for attempt in 0..=MAX_429_RECOVERY_ATTEMPTS {
            if cancel.is_cancelled() {
                return Err(ComputeError::Cancelled);
            }
            let mut cfg = build_spawn(attempt);
            cfg.ownership = ProcessOwnership::Managed;
            let mut child = self.supervisor.spawn_piped(&cfg)?;
            let stderr_tail = Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_TAIL_LIMIT)));
            let stderr_task = spawn_stderr_collector(&mut child, Arc::clone(&stderr_tail));

            let ready =
                wait_until_port_ready(&mut child, spec.local_port, spec.startup_timeout, &cancel)
                    .await;

            match ready {
                Ok(true) => {
                    if let Ok(mut err_slot) = self.last_error.lock() {
                        *err_slot = None;
                    }
                    let mut guard = self.active.lock().await;
                    *guard = Some(ActiveTunnel {
                        session: spec.session.clone(),
                        local_port: spec.local_port,
                        remote_port: spec.remote_port,
                        child,
                        stderr_task,
                    });
                    drop(guard);
                    return Ok(self.status().await);
                }
                Err(ComputeError::Cancelled) => {
                    stderr_task.abort();
                    let _ = child.terminate(Duration::from_secs(1)).await;
                    return Err(ComputeError::Cancelled);
                }
                Ok(false) | Err(_) => {
                    let _ = child.terminate(Duration::from_secs(1)).await;
                    let _ = tokio::time::timeout(Duration::from_millis(300), stderr_task).await;
                    let stderr_text = collect_stderr_text(&stderr_tail);
                    if spec.clear_stale_slots
                        && is_ssh_slot_occupied(&stderr_text)
                        && cleared_429 < MAX_429_RECOVERY_ATTEMPTS
                        && let Some(ops) = colab_ops
                    {
                        let _ = ops
                            .clear_ssh_sessions(
                                ColabClearSshParams {
                                    session: spec.session.clone(),
                                },
                                cancel.clone(),
                            )
                            .await;
                        cleared_429 += 1;
                        tokio::time::sleep(Duration::from_millis(150)).await;
                        continue;
                    }
                    let msg = if stderr_text.is_empty() {
                        format!(
                            "SSH tunnel failed to forward port {} for session '{}'",
                            spec.local_port, spec.session
                        )
                    } else {
                        stderr_text
                    };
                    if let Ok(mut err_slot) = self.last_error.lock() {
                        *err_slot = Some(msg.clone());
                    }
                    return Err(ComputeError::Internal(msg));
                }
            }
        }

        Err(ComputeError::Internal(format!(
            "SSH tunnel exhausted recovery retries for session '{}'",
            spec.session
        )))
    }
}

fn spawn_stderr_collector(
    child: &mut SupervisedChild,
    tail: Arc<Mutex<VecDeque<String>>>,
) -> JoinHandle<()> {
    let stderr = child.inner_mut().stderr.take();
    tokio::spawn(async move {
        let Some(pipe) = stderr else {
            return;
        };
        let mut lines = BufReader::new(pipe).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(mut ring) = tail.lock() {
                if ring.len() >= STDERR_TAIL_LIMIT {
                    ring.pop_front();
                }
                ring.push_back(line);
            }
        }
    })
}

fn collect_stderr_text(tail: &Arc<Mutex<VecDeque<String>>>) -> String {
    tail.lock()
        .map(|ring| ring.iter().cloned().collect::<Vec<_>>().join("\n"))
        .unwrap_or_default()
}

async fn wait_until_port_ready(
    child: &mut SupervisedChild,
    local_port: u16,
    timeout: Duration,
    cancel: &CancellationToken,
) -> Result<bool, ComputeError> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if cancel.is_cancelled() {
            return Err(ComputeError::Cancelled);
        }
        if is_local_port_open(local_port).await {
            return Ok(true);
        }
        if child.inner_mut().try_wait()?.is_some() {
            return Ok(false);
        }
        tokio::select! {
            () = cancel.cancelled() => return Err(ComputeError::Cancelled),
            () = tokio::time::sleep(Duration::from_millis(80)) => {}
        }
    }
    Ok(false)
}
