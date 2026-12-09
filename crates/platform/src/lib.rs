pub mod config;
pub mod events;
pub mod files;
pub mod jobs;
pub mod network;
pub mod process;
pub mod secrets;
pub mod store;
pub mod transfer;

/// Logs a structured warning when a persisted historical JSON column cannot be
/// deserialized into its current typed contract and falls back safely.
pub fn warn_legacy_json(table: &str, column: &str, record_id: &str, reason: &str) {
    tracing::warn!(
        table,
        column,
        record_id,
        reason,
        "falling back to default for legacy persisted JSON column"
    );
}
