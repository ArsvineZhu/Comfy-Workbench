use std::process::ExitCode;

use clap::Parser;
use workbench_cli::{Cli, execute};

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    let as_json = cli.json;
    match execute(cli).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            if as_json {
                let encoded = serde_json::to_string_pretty(&err.to_json_value())
                    .unwrap_or_else(|_| "{\"ok\":false}".to_owned());
                eprintln!("{encoded}");
            } else {
                eprintln!("{}", err.format_human());
            }
            ExitCode::FAILURE
        }
    }
}
