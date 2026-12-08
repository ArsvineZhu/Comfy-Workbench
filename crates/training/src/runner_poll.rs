use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio_util::sync::CancellationToken;
use workbench_compute::{ColabCallOptions, ColabRemoteOps};
use workbench_contracts::{ColabExecParams, JobId};
use workbench_platform::jobs::JobScheduler;

use crate::error::TrainingError;
use crate::progress::parse_train_progress;
use crate::remote_scripts::{build_poll_script, build_stop_train_script, parse_marker_json};

pub(crate) async fn poll_detached_training(
    jobs: &JobScheduler,
    colab: &Arc<dyn ColabRemoteOps>,
    job_id: &JobId,
    session: &str,
    project: &str,
    poll_interval: Duration,
    cancel: &CancellationToken,
) -> Result<(), TrainingError> {
    let mut offset: u64 = 0;
    let mut collected_lines: Vec<String> = Vec::new();
    let mut stop_sent = false;
    let mut idle_missing = 0_u32;

    loop {
        if cancel.is_cancelled() && !stop_sent {
            let _ = jobs.append_log(
                job_id,
                "warn",
                "Cancellation requested: sending SIGTERM to remote trainer",
            );
            let _ = colab
                .exec_script(
                    ColabExecParams {
                        session: session.to_owned(),
                        script: build_stop_train_script(project),
                        timeout_s: Some(20.0),
                        env: None,
                        max_retries: Some(1),
                        stream: Some(false),
                    },
                    ColabCallOptions::default(),
                )
                .await;
            stop_sent = true;
        }

        let poll_res = colab
            .exec_script(
                ColabExecParams {
                    session: session.to_owned(),
                    script: build_poll_script(project, offset, 16_384),
                    timeout_s: Some(30.0),
                    env: None,
                    max_retries: Some(2),
                    stream: Some(false),
                },
                ColabCallOptions::default(),
            )
            .await?;
        let state =
            parse_marker_json(&poll_res.output, "LORA_POLL_BEGIN", "LORA_POLL_END", "poll")?;

        if let Some(next_off) = state.get("nextOffset").and_then(Value::as_u64) {
            offset = next_off;
        }
        if let Some(chunk) = state.get("chunk").and_then(Value::as_str)
            && !chunk.is_empty()
        {
            for line in chunk.lines() {
                collected_lines.push(line.to_owned());
                let _ = jobs.append_log(job_id, "info", line);
            }
            if let Some(parsed) = parse_train_progress(&collected_lines, None) {
                let snap = parsed.to_snapshot("training");
                if let Ok(val) = serde_json::to_value(&snap) {
                    let _ = jobs.update_progress(job_id, &val);
                }
            }
        }

        if let Some(exit_code) = state.get("exitCode").and_then(Value::as_i64) {
            if stop_sent {
                return Err(TrainingError::Cancelled);
            }
            if exit_code != 0 {
                return Err(TrainingError::Internal(format!(
                    "Remote training exited with code {exit_code}"
                )));
            }
            return Ok(());
        }

        let running = state
            .get("running")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if running {
            idle_missing = 0;
        } else {
            idle_missing += 1;
            if idle_missing >= 4 {
                return Err(TrainingError::Internal(
                    "Remote training process disappeared without exit code".to_owned(),
                ));
            }
        }

        tokio::select! {
            () = tokio::time::sleep(poll_interval) => {}
            () = cancel.cancelled(), if !stop_sent => {}
        }
    }
}
