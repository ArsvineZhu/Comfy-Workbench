use clap::Subcommand;
use workbench_contracts::{
    DictionaryLintRequest, DictionaryLookupRequest, DictionarySearchResult, LintDiagnostic,
    TagLookupResult,
};

use crate::client::DaemonClient;
use crate::error::CliError;
use crate::output::print_value;

#[derive(Debug, Subcommand)]
pub enum DictCmd {
    /// Search bilingual tag dictionary
    Search {
        query: String,
        #[arg(long, default_value_t = 20)]
        limit: usize,
        #[arg(long)]
        category: Option<String>,
    },
    /// Batch lookup tag translations, groups, and canonical NSFW flags
    Lookup {
        #[arg(required = true)]
        tags: Vec<String>,
    },
    /// Lint a prompt string against built-in and custom rules
    Lint {
        prompt: String,
        #[arg(long)]
        negative: Option<String>,
    },
}

pub async fn run_dict(client: &DaemonClient, cmd: DictCmd, as_json: bool) -> Result<(), CliError> {
    match cmd {
        DictCmd::Search {
            query,
            limit,
            category,
        } => {
            let mut params = vec![("q", query), ("limit", limit.to_string())];
            if let Some(cat) = category {
                params.push(("category", cat));
            }
            let res: DictionarySearchResult =
                client.get_json("/api/dictionary/search", &params).await?;
            print_value(&res, as_json, |r| {
                if r.entries.is_empty() {
                    return "No matching tags.".to_owned();
                }
                r.entries
                    .iter()
                    .map(|item| {
                        format!(
                            "{} [{}] ({}) nsfw={} {}",
                            item.tag, item.category, item.post_count, item.is_nsfw, item.zh
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
        DictCmd::Lookup { tags } => {
            let body = DictionaryLookupRequest { tags };
            let res: TagLookupResult = client
                .post_json("/api/dictionary/lookup", Some(&body))
                .await?;
            print_value(&res, as_json, |r| {
                r.items
                    .iter()
                    .map(|item| {
                        format!(
                            "{} -> {} (group={}, nsfw={}, zh={})",
                            item.query,
                            item.canonical.as_deref().unwrap_or("-"),
                            item.group,
                            item.is_nsfw,
                            item.zh
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
        DictCmd::Lint { prompt, negative } => {
            let body = DictionaryLintRequest { prompt, negative };
            let res: Vec<LintDiagnostic> = client
                .post_json("/api/dictionary/lint", Some(&body))
                .await?;
            print_value(&res, as_json, |items| {
                if items.is_empty() {
                    return "No lint diagnostics.".to_owned();
                }
                items
                    .iter()
                    .map(|d| format!("[{:?}] {}: {}", d.severity, d.rule_id, d.message))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
    }
}
