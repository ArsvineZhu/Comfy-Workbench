use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio_util::sync::CancellationToken;
use workbench_compute::{ColabCallOptions, ColabRemoteOps};
use workbench_contracts::{ColabExecParams, JobId, JobProgressSnapshot};
use workbench_platform::jobs::JobScheduler;

use crate::error::TrainingError;
use crate::progress::parse_train_progress;
use crate::remote_scripts::{build_poll_script, build_stop_train_script, parse_marker_json};

const MAX_PROGRESS_HEAD_LINES: usize = 100;
const MAX_PROGRESS_TAIL_LINES: usize = 2_000;

fn fold_carriage_return(raw: &str) -> String {
    raw.split('\r')
        .rfind(|seg| !seg.trim().is_empty())
        .map_or_else(String::new, |seg| seg.trim_end().to_owned())
}

fn has_epoch_number(line: &str) -> bool {
    let mut start = 0;
    while let Some(pos) = line[start..].find("epoch:") {
        let after = line[start + pos + "epoch:".len()..].trim_start();
        if after.as_bytes().first().is_some_and(u8::is_ascii_digit) {
            return true;
        }
        start += pos + "epoch:".len();
    }
    false
}

fn is_epoch_continuation(trimmed: &str) -> bool {
    let starts_with_digits = trimmed.as_bytes().first().is_some_and(u8::is_ascii_digit);
    (starts_with_digits || trimmed.starts_with("epoch:")) && has_epoch_number(trimmed)
}

fn is_tqdm_step_line(line: &str) -> bool {
    line.contains("steps:") && line.contains('|') && line.contains('[')
}

fn dedup_key(line: &str) -> &str {
    if let Some(idx) = line.find("epoch is incremented.") {
        &line[idx..]
    } else {
        line
    }
}

/// Normalizes raw polled stdout/stderr chunks across poll boundaries:
/// buffers partial lines, folds terminal `\r` overwrites, rejoins Rich-wrapped
/// `epoch is incremented` lines, deduplicates worker noise, and coalesces tqdm bursts.
#[derive(Debug, Default)]
pub(crate) struct PollLogNormalizer {
    pending_partial: String,
    pending_epoch_prefix: Option<String>,
    last_dedup_key: Option<String>,
}

impl PollLogNormalizer {
    pub(crate) fn push_chunk(&mut self, chunk: &str, flush_tail: bool) -> Vec<String> {
        if !chunk.is_empty() {
            self.pending_partial.push_str(chunk);
        }

        let mut raw_lines = Vec::new();
        while let Some(nl_idx) = self.pending_partial.find('\n') {
            let line = self.pending_partial[..nl_idx].to_owned();
            self.pending_partial.drain(..=nl_idx);
            raw_lines.push(line);
        }

        if flush_tail {
            if !self.pending_partial.is_empty() {
                raw_lines.push(std::mem::take(&mut self.pending_partial));
            }
        } else {
            let trimmed_tail = self.pending_partial.trim_end();
            if trimmed_tail.ends_with(']') && is_tqdm_step_line(trimmed_tail) {
                raw_lines.push(std::mem::take(&mut self.pending_partial));
            } else if let Some(last_cr) = self.pending_partial.rfind('\r') {
                let prefix = self.pending_partial[..last_cr].to_owned();
                self.pending_partial.drain(..=last_cr);
                if !prefix.trim().is_empty() {
                    raw_lines.push(prefix);
                }
            }
        }

        let mut rejoined = Vec::new();
        for raw in raw_lines {
            let folded = fold_carriage_return(&raw);
            if folded.trim().is_empty() {
                continue;
            }
            if let Some(prefix) = self.pending_epoch_prefix.take() {
                let trimmed = folded.trim();
                if is_epoch_continuation(trimmed) {
                    rejoined.push(format!("{prefix} ({trimmed})"));
                    continue;
                }
                rejoined.push(prefix);
            }
            if folded.contains("epoch is incremented.") && !has_epoch_number(&folded) {
                self.pending_epoch_prefix = Some(folded);
                continue;
            }
            rejoined.push(folded);
        }

        if flush_tail && let Some(prefix) = self.pending_epoch_prefix.take() {
            rejoined.push(prefix);
        }

        let mut batch_out: Vec<String> = Vec::new();
        for line in rejoined {
            let key = dedup_key(&line);
            if self.last_dedup_key.as_deref() == Some(key) {
                continue;
            }
            self.last_dedup_key = Some(key.to_owned());
            if is_tqdm_step_line(&line)
                && batch_out.last().is_some_and(|prev| is_tqdm_step_line(prev))
                && let Some(slot) = batch_out.last_mut()
            {
                *slot = line;
                continue;
            }
            batch_out.push(line);
        }
        batch_out
    }
}

fn format_remote_exit_error(code: i64, collected_lines: &[String]) -> String {
    if code == 2
        && let Some(summary) = collected_lines
            .iter()
            .rev()
            .find_map(|line| line.split("[run_train] ").nth(1))
            .map(|rest| rest.trim().trim_end_matches('.'))
            .filter(|rest| rest.starts_with("Already completed"))
    {
        return format!(
            "续训已达目标步数（{summary}）：可调高目标总步数后续训、关闭「从断点续训」重训，或直接部署现有权重"
        );
    }
    format!("Remote training exited with code {code}")
}

fn push_bounded_lines(collected: &mut Vec<String>, new_lines: &[String]) {
    collected.extend(new_lines.iter().cloned());
    let max_total = MAX_PROGRESS_HEAD_LINES + MAX_PROGRESS_TAIL_LINES;
    if collected.len() > max_total {
        let drop_end = collected.len() - MAX_PROGRESS_TAIL_LINES;
        collected.drain(MAX_PROGRESS_HEAD_LINES..drop_end);
    }
}

fn ingest_poll_output(
    jobs: &JobScheduler,
    job_id: &JobId,
    state: &Value,
    exit_code: Option<i64>,
    normalizer: &mut PollLogNormalizer,
    collected_lines: &mut Vec<String>,
) {
    let head = state.get("head").and_then(Value::as_str).unwrap_or("");
    if !head.is_empty() && collected_lines.is_empty() {
        let head_lines = PollLogNormalizer::default().push_chunk(head, true);
        if !head_lines.is_empty() {
            push_bounded_lines(collected_lines, &head_lines);
        }
    }
    let chunk = state.get("chunk").and_then(Value::as_str).unwrap_or("");
    if !chunk.is_empty() || exit_code.is_some() {
        let batch_lines = normalizer.push_chunk(chunk, exit_code.is_some());
        if !batch_lines.is_empty() {
            for line in &batch_lines {
                let _ = jobs.append_log(job_id, "info", line);
            }
            push_bounded_lines(collected_lines, &batch_lines);
            if let Some(parsed) = parse_train_progress(collected_lines, None) {
                let snap = parsed.to_snapshot("training");
                let _ = jobs.update_progress(job_id, &JobProgressSnapshot::TrainingMetrics(snap));
            }
        }
    }
}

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
    let mut normalizer = PollLogNormalizer::default();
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
        let exit_code = state.get("exitCode").and_then(Value::as_i64);
        ingest_poll_output(
            jobs,
            job_id,
            &state,
            exit_code,
            &mut normalizer,
            &mut collected_lines,
        );

        if let Some(code) = exit_code {
            if stop_sent {
                return Err(TrainingError::Cancelled);
            }
            if code != 0 {
                return Err(TrainingError::Internal(format_remote_exit_error(
                    code,
                    &collected_lines,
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

#[cfg(test)]
mod tests {
    use super::{PollLogNormalizer, format_remote_exit_error};

    #[test]
    fn formats_already_completed_exit_code_2_clearly() {
        let lines = vec![
            "[run_train] Already completed step 2295/2000 (epoch 85/200) in FemmeSoule_LoCon_locon-000085-state.".to_owned(),
        ];
        let msg = format_remote_exit_error(2, &lines);
        assert!(msg.contains("Already completed step 2295/2000 (epoch 85/200)"));
        assert!(msg.contains("续训已达目标步数"));
        assert_eq!(
            format_remote_exit_error(1, &lines),
            "Remote training exited with code 1"
        );
    }

    #[test]
    fn folds_carriage_returns_coalesces_tqdm_and_dedups_epoch_wraps() {
        let mut norm = PollLogNormalizer::default();
        let chunk1 = concat!(
            "\rsteps:  39%|████| 2107/5400 [1:13:45<1:55:16, 2.10s/it, avr_loss=0.0527]",
            "\rsteps:  39%|████| 2108/5400 [1:13:47<1:55:14, 2.10s/it, avr_loss=0.0536]\n",
            "2026-12-10 11:04:14 INFO     epoch is incremented. current_epoch: dataset.py:551\n",
            "                               79, epoch: 80\n",
            "2026-12-10 11:04:14 INFO     epoch is incremented. current_epoch: dataset.py:551\n",
            "                               79, epoch: 80\n",
            "steps:  40%|████| 2134/5400 [1:14:40<1:54:17, 2.10s/it, avr_loss=0.0510]\r",
            "steps:  40%|████| 2137/5400 [1:14:46<1:54:10, 2.10s/it, avr_loss=0.0530]",
        );
        let out1 = norm.push_chunk(chunk1, false);
        assert_eq!(out1.len(), 3);
        assert!(out1[0].contains("2108/5400"));
        assert!(!out1[0].contains("2107/5400"));
        assert_eq!(
            out1[1],
            "2026-12-10 11:04:14 INFO     epoch is incremented. current_epoch: dataset.py:551 (79, epoch: 80)"
        );
        assert!(out1[2].contains("2137/5400"));

        // Partial chunk split mid-line across polls waits until completion.
        let out2 = norm.push_chunk("steps:  40%|██", false);
        assert!(out2.is_empty());
        let out3 = norm.push_chunk(
            "██| 2140/5400 [1:14:50<1:54:00, 2.10s/it, avr_loss=0.0501]",
            false,
        );
        assert_eq!(out3.len(), 1);
        assert!(out3[0].contains("2140/5400"));
    }
}
