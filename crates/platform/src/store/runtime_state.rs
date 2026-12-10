use chrono::Utc;
use serde::Serialize;
use serde::de::DeserializeOwned;

use super::{Connection, OptionalExtension, StoreError, Transaction, params};

pub fn get_json<T: DeserializeOwned>(
    conn: &Connection,
    key: &str,
) -> Result<Option<T>, StoreError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM runtime_state WHERE key = ?1",
            params![key],
            |row| row.get(0),
        )
        .optional()?;
    let Some(json) = raw else {
        return Ok(None);
    };
    serde_json::from_str::<T>(&json)
        .map(Some)
        .map_err(|err| StoreError::InvalidData(format!("runtime_state['{key}']: {err}")))
}

pub fn set_json<T: Serialize>(
    tx: &Transaction<'_>,
    key: &str,
    value: &T,
) -> Result<(), StoreError> {
    let encoded = serde_json::to_string(value).map_err(|err| {
        StoreError::InvalidData(format!("serialize runtime_state['{key}']: {err}"))
    })?;
    let now_str = Utc::now().to_rfc3339();
    tx.execute(
        "INSERT INTO runtime_state (key, value_json, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        params![key, &encoded, &now_str],
    )?;
    Ok(())
}

pub fn delete(tx: &Transaction<'_>, key: &str) -> Result<usize, StoreError> {
    Ok(tx.execute("DELETE FROM runtime_state WHERE key = ?1", params![key])?)
}

pub fn delete_prefix(tx: &Transaction<'_>, prefix: &str) -> Result<usize, StoreError> {
    Ok(tx.execute(
        "DELETE FROM runtime_state WHERE substr(key, 1, length(?1)) = ?1",
        params![prefix],
    )?)
}
