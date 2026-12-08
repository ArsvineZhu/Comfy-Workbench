use std::collections::BTreeMap;
use std::sync::{Arc, RwLock};

use thiserror::Error;

pub const DEFAULT_SERVICE_NAME: &str = "comfy-workbench";

#[derive(Debug, Error)]
pub enum SecretError {
    #[error("secret key must not be empty")]
    InvalidKey,
    #[error("os keyring error: {0}")]
    Backend(String),
    #[error("in-memory secret store lock poisoned")]
    Poisoned,
}

pub trait SecretStore: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<String>, SecretError>;
    fn set(&self, key: &str, value: &str) -> Result<(), SecretError>;
    fn delete(&self, key: &str) -> Result<(), SecretError>;

    fn has(&self, key: &str) -> Result<bool, SecretError> {
        Ok(self.get(key)?.is_some())
    }
}

#[derive(Debug, Clone)]
pub struct KeyringSecretStore {
    service: String,
}

impl KeyringSecretStore {
    pub fn new(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
        }
    }

    pub fn default_workbench() -> Self {
        Self::new(DEFAULT_SERVICE_NAME)
    }

    fn entry(&self, key: &str) -> Result<keyring::Entry, SecretError> {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            return Err(SecretError::InvalidKey);
        }
        keyring::Entry::new(&self.service, trimmed)
            .map_err(|err| SecretError::Backend(err.to_string()))
    }
}

impl SecretStore for KeyringSecretStore {
    fn get(&self, key: &str) -> Result<Option<String>, SecretError> {
        let entry = self.entry(key)?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(err) => Err(SecretError::Backend(err.to_string())),
        }
    }

    fn set(&self, key: &str, value: &str) -> Result<(), SecretError> {
        let entry = self.entry(key)?;
        entry
            .set_password(value)
            .map_err(|err| SecretError::Backend(err.to_string()))
    }

    fn delete(&self, key: &str) -> Result<(), SecretError> {
        let entry = self.entry(key)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(SecretError::Backend(err.to_string())),
        }
    }
}

#[derive(Debug, Default, Clone)]
pub struct MemorySecretStore {
    values: Arc<RwLock<BTreeMap<String, String>>>,
}

impl MemorySecretStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl SecretStore for MemorySecretStore {
    fn get(&self, key: &str) -> Result<Option<String>, SecretError> {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            return Err(SecretError::InvalidKey);
        }
        let guard = self.values.read().map_err(|_| SecretError::Poisoned)?;
        Ok(guard.get(trimmed).cloned())
    }

    fn set(&self, key: &str, value: &str) -> Result<(), SecretError> {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            return Err(SecretError::InvalidKey);
        }
        let mut guard = self.values.write().map_err(|_| SecretError::Poisoned)?;
        guard.insert(trimmed.to_owned(), value.to_owned());
        Ok(())
    }

    fn delete(&self, key: &str) -> Result<(), SecretError> {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            return Err(SecretError::InvalidKey);
        }
        let mut guard = self.values.write().map_err(|_| SecretError::Poisoned)?;
        guard.remove(trimmed);
        Ok(())
    }
}
