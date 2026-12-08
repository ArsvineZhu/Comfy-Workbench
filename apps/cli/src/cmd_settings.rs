use std::collections::BTreeMap;

use clap::Subcommand;
use workbench_contracts::{HealthResponse, SettingsMap, SettingsSchema};

use crate::client::DaemonClient;
use crate::error::CliError;
use crate::output::print_value;

#[derive(Debug, Subcommand)]
pub enum SettingsCmd {
    /// Print canonical Workbench settings schema
    Schema,
    /// Read current Workbench preference values
    Get,
    /// Update one preference key=value
    Set { key: String, value: String },
}

pub async fn run_health(client: &DaemonClient, as_json: bool) -> Result<(), CliError> {
    let health: HealthResponse = client.get_json("/health", &[]).await?;
    print_value(&health, as_json, |h| {
        format!(
            "ok={} version={} api_version={} pid={}",
            h.ok, h.version, h.api_version, h.pid
        )
    })
}

pub async fn run_settings(
    client: &DaemonClient,
    cmd: SettingsCmd,
    as_json: bool,
) -> Result<(), CliError> {
    match cmd {
        SettingsCmd::Schema => {
            let schema: SettingsSchema = client.get_json("/api/settings/schema", &[]).await?;
            print_value(&schema, as_json, |s| {
                s.categories
                    .iter()
                    .map(|(cat, items)| format!("[{cat}] {} keys", items.len()))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
        SettingsCmd::Get => {
            let map: SettingsMap = client.get_json("/api/settings", &[]).await?;
            print_value(&map, as_json, |m| {
                m.iter()
                    .map(|(k, v)| format!("{k} = {v}"))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
        SettingsCmd::Set { key, value } => {
            let mut patch = BTreeMap::new();
            patch.insert(key, value);
            let body = SettingsMap(patch);
            let updated: SettingsMap = client.put_json("/api/settings", &body).await?;
            print_value(&updated, as_json, |m| {
                format!("Updated settings ({} keys).", m.len())
            })
        }
    }
}
