use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use thiserror::Error;

pub const SCHEMA_SQL: &str = include_str!("schema.sql");
pub const SCHEMA_USER_VERSION: i64 = 2;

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
    #[error(
        "database schema at '{}' is incompatible (user_version={found}, expected={expected}); run `workbench import-v1 <legacy_dir> <new_v2_dir>` for v1 data or point data_dir to an empty directory",
        path.display()
    )]
    IncompatibleSchema {
        path: PathBuf,
        found: i64,
        expected: i64,
    },
}

#[derive(Debug, Clone)]
pub struct StudioStore {
    path: Option<PathBuf>,
    conn: Arc<Mutex<Connection>>,
}

impl StudioStore {
    pub fn open(db_path: impl AsRef<Path>) -> Result<Self, StoreError> {
        let path = db_path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(&path)?;
        configure_connection(&conn, true)?;
        initialize_schema(&conn, Some(&path))?;
        Ok(Self {
            path: Some(path),
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn open_in_memory() -> Result<Self, StoreError> {
        let conn = Connection::open_in_memory()?;
        configure_connection(&conn, false)?;
        initialize_schema(&conn, None)?;
        Ok(Self {
            path: None,
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    pub fn with_read<T, E>(&self, f: impl FnOnce(&Connection) -> Result<T, E>) -> Result<T, E>
    where
        E: From<StoreError>,
    {
        let guard = self.conn.lock().map_err(|_| StoreError::Poisoned)?;
        f(&guard)
    }

    pub fn with_write<T, E>(&self, f: impl FnOnce(&Transaction<'_>) -> Result<T, E>) -> Result<T, E>
    where
        E: From<StoreError>,
    {
        let mut guard = self.conn.lock().map_err(|_| StoreError::Poisoned)?;
        let tx = guard
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(StoreError::from)?;
        let output = f(&tx)?;
        tx.commit().map_err(StoreError::from)?;
        Ok(output)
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

fn initialize_schema(conn: &Connection, path: Option<&Path>) -> Result<(), StoreError> {
    let version: i64 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    let existing_tables: i64 = conn.query_row(
        "SELECT COUNT(1) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        [],
        |row| row.get(0),
    )?;
    if existing_tables > 0 && version != SCHEMA_USER_VERSION {
        return Err(StoreError::IncompatibleSchema {
            path: path.unwrap_or_else(|| Path::new(":memory:")).to_path_buf(),
            found: version,
            expected: SCHEMA_USER_VERSION,
        });
    }
    conn.execute_batch(SCHEMA_SQL)?;
    if version != SCHEMA_USER_VERSION {
        conn.pragma_update(None, "user_version", SCHEMA_USER_VERSION)?;
    }
    Ok(())
}
