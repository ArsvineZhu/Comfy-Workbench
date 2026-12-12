use clap::Subcommand;
use workbench_contracts::CollectionSummary;
use workbench_workflows::{CompiledScenePrompt, StoredCollection};

use crate::client::DaemonClient;
use crate::error::CliError;
use crate::output::print_value;

#[derive(Debug, Subcommand)]
pub enum CollectionsCmd {
    /// List Prompt Studio collections visible to the caller
    List,
    /// Inspect a Prompt Studio collection by ID
    Get { id: String },
    /// Compile positive and negative prompts for a collection scene
    Compile {
        collection_id: String,
        scene_id: String,
    },
}

pub async fn run_collections(
    client: &DaemonClient,
    cmd: CollectionsCmd,
    as_json: bool,
) -> Result<(), CliError> {
    match cmd {
        CollectionsCmd::List => {
            let items: Vec<CollectionSummary> =
                client.get_json("/api/studio/collections", &[]).await?;
            print_value(&items, as_json, |list| {
                if list.is_empty() {
                    return "No collections visible.".to_owned();
                }
                list.iter()
                    .map(|c| {
                        format!(
                            "{} '{}' (scenes={}, active={}, workflow={:?})",
                            c.id, c.title, c.scene_count, c.active_scene_id, c.workflow_name
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
        CollectionsCmd::Get { id } => {
            let stored: StoredCollection = client
                .get_json(&format!("/api/studio/collections/{id}"), &[])
                .await?;
            print_value(&stored, as_json, |s| {
                format!(
                    "{} '{}' (rev={}, scenes={})",
                    s.collection.id,
                    s.collection.title,
                    s.revision,
                    s.collection.scenes.len()
                )
            })
        }
        CollectionsCmd::Compile {
            collection_id,
            scene_id,
        } => {
            let compiled: CompiledScenePrompt = client
                .post_json::<(), CompiledScenePrompt>(
                    &format!("/api/studio/collections/{collection_id}/scenes/{scene_id}/compile"),
                    None,
                )
                .await?;
            print_value(&compiled, as_json, |c| {
                format!("POSITIVE:\n{}\n\nNEGATIVE:\n{}", c.positive, c.negative)
            })
        }
    }
}
