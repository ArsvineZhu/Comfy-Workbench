use workbench_contracts::SavedColabTunnel;
use workbench_platform::store::{StudioStore, runtime_state};

use crate::provider::ComputeError;

pub const RUNTIME_KEY_LAST_COLAB_TUNNEL: &str = "last_colab_tunnel";
pub const RUNTIME_KEY_ACTIVE_URL: &str = "active_instance_url";

pub fn save_last_colab_tunnel(
    store: &StudioStore,
    saved: &SavedColabTunnel,
) -> Result<(), ComputeError> {
    store.with_write(|tx| {
        runtime_state::set_json(tx, RUNTIME_KEY_LAST_COLAB_TUNNEL, saved)?;
        Ok::<_, ComputeError>(())
    })
}

pub fn load_last_colab_tunnel(
    store: &StudioStore,
) -> Result<Option<SavedColabTunnel>, ComputeError> {
    match store.with_read(|conn| {
        Ok::<_, ComputeError>(runtime_state::get_json::<Option<SavedColabTunnel>>(
            conn,
            RUNTIME_KEY_LAST_COLAB_TUNNEL,
        ))
    })? {
        Ok(Some(val)) => Ok(val),
        Ok(None) => Ok(None),
        Err(err) => {
            tracing::warn!(
                key = RUNTIME_KEY_LAST_COLAB_TUNNEL,
                "ignoring non-canonical saved colab tunnel state: {err}"
            );
            Ok(None)
        }
    }
}

pub fn clear_last_colab_tunnel(store: &StudioStore) -> Result<(), ComputeError> {
    store.with_write(|tx| {
        let _ = runtime_state::delete(tx, RUNTIME_KEY_LAST_COLAB_TUNNEL)?;
        Ok::<_, ComputeError>(())
    })
}

pub(crate) fn save_active_url(store: &StudioStore, url: &str) -> Result<(), ComputeError> {
    store.with_write(|tx| {
        runtime_state::set_json(tx, RUNTIME_KEY_ACTIVE_URL, &url)?;
        Ok::<_, ComputeError>(())
    })
}

pub(crate) fn clear_active_url(store: &StudioStore) -> Result<(), ComputeError> {
    store.with_write(|tx| {
        let _ = runtime_state::delete(tx, RUNTIME_KEY_ACTIVE_URL)?;
        Ok::<_, ComputeError>(())
    })
}

pub(crate) fn load_active_url(store: &StudioStore) -> Result<Option<String>, ComputeError> {
    match store.with_read(|conn| {
        Ok::<_, ComputeError>(runtime_state::get_json::<Option<String>>(
            conn,
            RUNTIME_KEY_ACTIVE_URL,
        ))
    })? {
        Ok(Some(Some(url))) => {
            let trimmed = url.trim().trim_end_matches('/').to_owned();
            Ok((!trimmed.is_empty()).then_some(trimmed))
        }
        Ok(Some(None) | None) => Ok(None),
        Err(err) => {
            tracing::warn!(
                key = RUNTIME_KEY_ACTIVE_URL,
                "ignoring malformed active instance url state: {err}"
            );
            Ok(None)
        }
    }
}
