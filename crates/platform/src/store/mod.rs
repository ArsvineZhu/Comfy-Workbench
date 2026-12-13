pub mod runtime_state;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};

use chrono::{DateTime, Utc};
use rusqlite::OpenFlags;
pub use rusqlite::{
    Connection, Error as SqliteError, OptionalExtension, Row, Transaction, TransactionBehavior,
    params, params_from_iter,
};
use thiserror::Error;
use workbench_contracts::ApiError;

use crate::error::DiagnosticError;

pub const SCHEMA_SQL: &str = include_str!("schema.sql");
const READ_POOL_SIZE: usize = 4;

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("failed to create database directory: {0}")]
    Io(#[from] std::io::Error),
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("store mutex poisoned")]
    Poisoned,
    #[error("invalid data in store: {0}")]
    InvalidData(String),
}

impl StoreError {
    #[must_use]
    pub fn to_api_error(&self) -> ApiError {
        DiagnosticError::from(self).to_api_error()
    }
}

/// Canonical RFC 3339 UTC timestamp parser for persisted SQLite columns.
pub fn parse_rfc3339_utc(raw: &str) -> Result<DateTime<Utc>, StoreError> {
    DateTime::parse_from_rfc3339(raw)
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|err| StoreError::InvalidData(format!("invalid timestamp '{raw}': {err}")))
}

#[derive(Debug)]
struct ReadPool {
    idle: Mutex<Vec<Connection>>,
    available: Condvar,
}

struct ReturnGuard<'a> {
    pool: &'a ReadPool,
    conn: Option<Connection>,
}

impl Drop for ReturnGuard<'_> {
    fn drop(&mut self) {
        if let Some(c) = self.conn.take()
            && let Ok(mut guard) = self.pool.idle.lock()
        {
            guard.push(c);
            self.pool.available.notify_one();
        }
    }
}

impl ReadPool {
    fn open(path: &Path, size: usize) -> Result<Self, StoreError> {
        let mut conns = Vec::with_capacity(size);
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI;
        for _ in 0..size {
            let conn = Connection::open_with_flags(path, flags)?;
            conn.pragma_update(None, "busy_timeout", 5000_i64)?;
            conn.pragma_update(None, "query_only", "ON")?;
            conns.push(conn);
        }
        Ok(Self {
            idle: Mutex::new(conns),
            available: Condvar::new(),
        })
    }

    fn with_conn<T, E>(&self, f: impl FnOnce(&Connection) -> Result<T, E>) -> Result<T, E>
    where
        E: From<StoreError>,
    {
        let conn = {
            let mut guard = self.idle.lock().map_err(|_| StoreError::Poisoned)?;
            loop {
                if let Some(c) = guard.pop() {
                    break c;
                }
                guard = self
                    .available
                    .wait(guard)
                    .map_err(|_| StoreError::Poisoned)?;
            }
        };
        let lease = ReturnGuard {
            pool: self,
            conn: Some(conn),
        };
        if let Some(c) = lease.conn.as_ref() {
            f(c)
        } else {
            Err(StoreError::Poisoned.into())
        }
    }
}

#[derive(Debug, Clone)]
pub struct StudioStore {
    path: Option<PathBuf>,
    writer: Arc<Mutex<Connection>>,
    readers: Option<Arc<ReadPool>>,
}

impl StudioStore {
    pub fn open(db_path: impl AsRef<Path>) -> Result<Self, StoreError> {
        let path = db_path.as_ref().to_path_buf();
        if path.to_str() == Some(":memory:") {
            return Self::open_in_memory();
        }
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(&path)?;
        configure_connection(&conn, true)?;
        initialize_schema(&conn)?;
        let readers = ReadPool::open(&path, READ_POOL_SIZE)?;
        Ok(Self {
            path: Some(path),
            writer: Arc::new(Mutex::new(conn)),
            readers: Some(Arc::new(readers)),
        })
    }

    pub fn open_in_memory() -> Result<Self, StoreError> {
        let conn = Connection::open_in_memory()?;
        configure_connection(&conn, false)?;
        initialize_schema(&conn)?;
        Ok(Self {
            path: None,
            writer: Arc::new(Mutex::new(conn)),
            readers: None,
        })
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    pub fn with_read<T, E>(&self, f: impl FnOnce(&Connection) -> Result<T, E>) -> Result<T, E>
    where
        E: From<StoreError>,
    {
        if let Some(pool) = &self.readers {
            return pool.with_conn(f);
        }
        let guard = self.writer.lock().map_err(|_| StoreError::Poisoned)?;
        f(&guard)
    }

    pub fn with_write<T, E>(&self, f: impl FnOnce(&Transaction<'_>) -> Result<T, E>) -> Result<T, E>
    where
        E: From<StoreError>,
    {
        let mut guard = self.writer.lock().map_err(|_| StoreError::Poisoned)?;
        let tx = guard
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(StoreError::from)?;
        let output = f(&tx)?;
        tx.commit().map_err(StoreError::from)?;
        Ok(output)
    }

    pub async fn with_read_async<T, E, F>(&self, f: F) -> Result<T, E>
    where
        T: Send + 'static,
        E: From<StoreError> + Send + 'static,
        F: FnOnce(&Connection) -> Result<T, E> + Send + 'static,
    {
        let store = self.clone();
        tokio::task::spawn_blocking(move || store.with_read(f))
            .await
            .map_err(|_| StoreError::Poisoned)?
    }

    pub async fn with_write_async<T, E, F>(&self, f: F) -> Result<T, E>
    where
        T: Send + 'static,
        E: From<StoreError> + Send + 'static,
        F: FnOnce(&Transaction<'_>) -> Result<T, E> + Send + 'static,
    {
        let store = self.clone();
        tokio::task::spawn_blocking(move || store.with_write(f))
            .await
            .map_err(|_| StoreError::Poisoned)?
    }

    pub fn load_settings_map(&self) -> Result<BTreeMap<String, String>, StoreError> {
        self.with_read(|conn| {
            let mut stmt = conn.prepare("SELECT key, value FROM settings ORDER BY key")?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows.into_iter().collect())
        })
    }

    pub fn upsert_settings(
        &self,
        entries: &[(&str, &str)],
        updated_at: &str,
    ) -> Result<(), StoreError> {
        self.with_write(|tx| {
            for (key, val) in entries {
                tx.execute(
                    "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3) \
                     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                    params![key, val, updated_at],
                )?;
            }
            Ok(())
        })
    }
}

fn configure_connection(conn: &Connection, enable_wal: bool) -> Result<(), StoreError> {
    if enable_wal {
        conn.pragma_update(None, "journal_mode", "WAL")?;
    }
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "busy_timeout", 5000_i64)?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    Ok(())
}

fn initialize_schema(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(SCHEMA_SQL)?;
    Ok(())
}
