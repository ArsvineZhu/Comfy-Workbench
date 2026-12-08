use chrono::Utc;
use workbench_contracts::SavedColabTunnel;
use workbench_platform::store::{OptionalExtension, StoreError, StudioStore, params};

use crate::provider::ComputeError;

pub const RUNTIME_KEY_LAST_COLAB_TUNNEL: &str = "last_colab_tunnel";
pub const RUNTIME_KEY_ACTIVE_URL: &str = "active_instance_url";

pub fn save_last_colab_tunnel(
    store: &StudioStore,
    saved: &SavedColabTunnel,
) -> Result<(), ComputeError> {
    let encoded =
        serde_json::to_string(saved).map_err(|err| ComputeError::Internal(err.to_string()))?;
    let now_str = saved.updated_at.to_rfc3339();
    store.with_write(|tx| {
        tx.execute(
            "INSERT INTO runtime_state (key, value_json, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            params![RUNTIME_KEY_LAST_COLAB_TUNNEL, &encoded, &now_str],
        )
        .map_err(StoreError::from)?;
        Ok::<_, ComputeError>(())
    })
}

pub fn load_last_colab_tunnel(
    store: &StudioStore,
) -> Result<Option<SavedColabTunnel>, ComputeError> {
    let raw: Option<String> = store.with_read(|conn| {
        conn.query_row(
            "SELECT value_json FROM runtime_state WHERE key = ?1",
            params![RUNTIME_KEY_LAST_COLAB_TUNNEL],
            |row| row.get(0),
        )
        .optional()
        .map_err(StoreError::from)
    })?;
    raw.map(|json| {
        serde_json::from_str(&json).map_err(|err| ComputeError::Internal(err.to_string()))
    })
    .transpose()
}

pub fn clear_last_colab_tunnel(store: &StudioStore) -> Result<(), ComputeError> {
    store.with_write(|tx| {
        tx.execute(
            "DELETE FROM runtime_state WHERE key = ?1",
            params![RUNTIME_KEY_LAST_COLAB_TUNNEL],
        )
        .map_err(StoreError::from)?;
        Ok::<_, ComputeError>(())
    })
}

pub(crate) fn save_active_url(store: &StudioStore, url: &str) -> Result<(), ComputeError> {
    let encoded =
        serde_json::to_string(url).map_err(|err| ComputeError::Internal(err.to_string()))?;
    let now_str = Utc::now().to_rfc3339();
    store.with_write(|tx| {
        tx.execute(
            "INSERT INTO runtime_state (key, value_json, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            params![RUNTIME_KEY_ACTIVE_URL, &encoded, &now_str],
        )
        .map_err(StoreError::from)?;
        Ok::<_, ComputeError>(())
    })
}

pub(crate) fn load_active_url(store: &StudioStore) -> Result<Option<String>, ComputeError> {
    let raw: Option<String> = store.with_read(|conn| {
        conn.query_row(
            "SELECT value_json FROM runtime_state WHERE key = ?1",
            params![RUNTIME_KEY_ACTIVE_URL],
            |row| row.get(0),
        )
        .optional()
        .map_err(StoreError::from)
    })?;
    raw.map(|json| {
        serde_json::from_str(&json).map_err(|err| ComputeError::Internal(err.to_string()))
    })
    .transpose()
}
