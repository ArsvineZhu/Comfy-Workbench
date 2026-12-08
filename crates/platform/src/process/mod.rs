pub mod job_object;
pub mod jsonrpc;

use std::collections::BTreeMap;
use std::io;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use thiserror::Error;
use tokio::process::{Child, Command};

use job_object::JobObject;
pub use jsonrpc::{JsonRpcCallbacks, JsonRpcProcess, PromptHandler, RpcClientError};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessOwnership {
    /// Child process lifecycle is strictly owned by this supervisor (killed on drop/shutdown).
    Managed,
    /// Detached/external process observed but not terminated when the supervisor drops.
    External,
}

#[derive(Debug, Clone)]
pub struct SpawnConfig {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
    pub ownership: ProcessOwnership,
    pub hide_window: bool,
}

impl SpawnConfig {
    pub fn new(program: impl Into<PathBuf>) -> Self {
        Self {
            program: program.into(),
            args: Vec::new(),
            cwd: None,
            env: BTreeMap::new(),
            ownership: ProcessOwnership::Managed,
            hide_window: true,
        }
    }

    pub fn args<I, S>(mut self, args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.args = args.into_iter().map(Into::into).collect();
        self
    }

    pub fn cwd(mut self, cwd: impl Into<PathBuf>) -> Self {
        self.cwd = Some(cwd.into());
        self
    }

    pub fn env(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.insert(key.into(), value.into());
        self
    }

    pub fn ownership(mut self, ownership: ProcessOwnership) -> Self {
        self.ownership = ownership;
        self
    }
}

#[derive(Debug, Error)]
pub enum ProcessError {
    #[error("failed to spawn process '{program}': {source}")]
    Spawn {
        program: String,
        #[source]
        source: io::Error,
    },
    #[error("process i/o error: {0}")]
    Io(#[from] io::Error),
    #[error("child stdio pipe missing: {0}")]
    MissingPipe(&'static str),
}

#[derive(Debug)]
pub struct SupervisedChild {
    child: Child,
    ownership: ProcessOwnership,
    job: Option<JobObject>,
}

impl SupervisedChild {
    pub fn id(&self) -> Option<u32> {
        self.child.id()
    }

    pub fn ownership(&self) -> ProcessOwnership {
        self.ownership
    }

    pub fn inner_mut(&mut self) -> &mut Child {
        &mut self.child
    }

    pub async fn wait_with_timeout(&mut self, grace: Duration) -> Result<bool, io::Error> {
        match tokio::time::timeout(grace, self.child.wait()).await {
            Ok(Ok(_status)) => Ok(true),
            Ok(Err(err)) => Err(err),
            Err(_elapsed) => Ok(false),
        }
    }

    pub async fn terminate(&mut self, grace: Duration) -> Result<(), io::Error> {
        if self.ownership == ProcessOwnership::External {
            return Ok(());
        }
        if self.child.try_wait()?.is_some() {
            return Ok(());
        }
        if self.wait_with_timeout(grace).await? {
            return Ok(());
        }
        self.force_kill().await
    }

    pub async fn force_kill(&mut self) -> Result<(), io::Error> {
        if self.ownership == ProcessOwnership::External {
            return Ok(());
        }
        if let Some(job) = &self.job {
            let _ = job.terminate(1);
        }
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
        Ok(())
    }
}

#[derive(Debug, Default, Clone, Copy)]
pub struct ProcessSupervisor;

impl ProcessSupervisor {
    pub fn new() -> Self {
        Self
    }

    pub fn spawn_piped(&self, config: &SpawnConfig) -> Result<SupervisedChild, ProcessError> {
        let mut command = build_command(config);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        spawn_supervised(command, config)
    }

    pub fn spawn_background(&self, config: &SpawnConfig) -> Result<SupervisedChild, ProcessError> {
        let mut command = build_command(config);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        spawn_supervised(command, config)
    }
}

fn build_command(config: &SpawnConfig) -> Command {
    let mut cmd = Command::new(&config.program);
    cmd.args(&config.args);
    if let Some(cwd) = &config.cwd {
        cmd.current_dir(cwd);
    }
    for (k, v) in &config.env {
        cmd.env(k, v);
    }
    if config.ownership == ProcessOwnership::Managed {
        cmd.kill_on_drop(true);
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW};
        let mut flags = CREATE_NEW_PROCESS_GROUP;
        if config.hide_window {
            flags |= CREATE_NO_WINDOW;
        }
        cmd.creation_flags(flags);
    }
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }
    cmd
}

fn spawn_supervised(
    mut command: Command,
    config: &SpawnConfig,
) -> Result<SupervisedChild, ProcessError> {
    let child = command.spawn().map_err(|source| ProcessError::Spawn {
        program: config.program.display().to_string(),
        source,
    })?;

    let job = if config.ownership == ProcessOwnership::Managed {
        attach_job_object(&child)
    } else {
        None
    };

    Ok(SupervisedChild {
        child,
        ownership: config.ownership,
        job,
    })
}

#[cfg(windows)]
fn attach_job_object(child: &Child) -> Option<JobObject> {
    let raw_handle = child.raw_handle()?;
    let job = JobObject::new_kill_on_close().ok()?;
    match job.assign_process(raw_handle) {
        Ok(()) => Some(job),
        Err(err) => {
            tracing::warn!("failed to assign child process to Windows Job Object: {err}");
            None
        }
    }
}

#[cfg(not(windows))]
fn attach_job_object(_child: &Child) -> Option<JobObject> {
    None
}
