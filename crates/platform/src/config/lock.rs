use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

use fs4::{FileExt, TryLockError};
use thiserror::Error;
use workbench_contracts::RuntimeFileInfo;

use crate::files::atomic_write_json;

pub const LOCK_FILE_NAME: &str = ".workbench.lock";
pub const RUNTIME_FILE_NAME: &str = ".workbench.runtime.json";

#[derive(Debug, Error)]
pub enum LockError {
    #[error("data_dir is already locked by another Comfy Workbench server instance")]
    AlreadyLocked,
    #[error("failed to access lock or runtime file: {0}")]
    Io(#[from] io::Error),
    #[error("failed to serialize/deserialize runtime file: {0}")]
    Json(#[from] serde_json::Error),
}

/// Exclusive OS advisory lock over `<data_dir>/.workbench.lock`.
/// Automatically released by the OS on drop or crash.
#[derive(Debug)]
pub struct InstanceLock {
    file: File,
    data_dir: PathBuf,
}

impl InstanceLock {
    pub fn try_acquire(data_dir: impl AsRef<Path>) -> Result<Self, LockError> {
        let dir = data_dir.as_ref().to_path_buf();
        fs::create_dir_all(&dir)?;
        let lock_path = dir.join(LOCK_FILE_NAME);
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(lock_path)?;
        match FileExt::try_lock(&file) {
            Ok(()) => Ok(Self {
                file,
                data_dir: dir,
            }),
            Err(TryLockError::WouldBlock) => Err(LockError::AlreadyLocked),
            Err(TryLockError::Error(err)) => Err(LockError::Io(err)),
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn write_runtime_info(&self, info: &RuntimeFileInfo) -> Result<PathBuf, LockError> {
        write_runtime_file(&self.data_dir, info)
    }

    pub fn remove_runtime_info(&self) -> Result<(), LockError> {
        remove_runtime_file(&self.data_dir)
    }
}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        let _ = FileExt::unlock(&self.file);
    }
}

pub fn runtime_file_path(data_dir: impl AsRef<Path>) -> PathBuf {
    data_dir.as_ref().join(RUNTIME_FILE_NAME)
}

pub fn write_runtime_file(
    data_dir: impl AsRef<Path>,
    info: &RuntimeFileInfo,
) -> Result<PathBuf, LockError> {
    let path = runtime_file_path(data_dir);
    atomic_write_json(&path, info)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    Ok(path)
}

pub fn read_runtime_file(data_dir: impl AsRef<Path>) -> Result<Option<RuntimeFileInfo>, LockError> {
    let path = runtime_file_path(data_dir);
    match fs::read_to_string(&path) {
        Ok(raw) => Ok(Some(serde_json::from_str(&raw)?)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(LockError::Io(err)),
    }
}

pub fn remove_runtime_file(data_dir: impl AsRef<Path>) -> Result<(), LockError> {
    let path = runtime_file_path(data_dir);
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(LockError::Io(err)),
    }
}
