use chrono::Utc;
use serde::{Deserialize, Serialize};
use workbench_contracts::TrainingProgressSnapshot;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedTrainProgress {
    pub resumed: bool,
    pub resume_base_step: u64,
    pub session_step: u64,
    pub cumulative_step: u64,
    pub total_steps: u64,
    pub current_epoch: Option<u32>,
    pub total_epochs: Option<u32>,
    pub percent: f64,
    pub sec_per_it: Option<f64>,
    pub avr_loss: Option<f64>,
    pub learning_rate: Option<f64>,
    pub eta_seconds: Option<u64>,
    pub latest_checkpoint: Option<String>,
}

fn parse_u64_prefix(s: &str) -> Option<(u64, &str)> {
    let end = s.bytes().take_while(u8::is_ascii_digit).count();
    if end == 0 {
        return None;
    }
    let val = s[..end].parse::<u64>().ok()?;
    Some((val, &s[end..]))
}

fn parse_f64_prefix(s: &str) -> Option<(f64, &str)> {
    let mut end = 0;
    let bytes = s.as_bytes();
    while end < bytes.len() {
        let b = bytes[end];
        if b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-') {
            end += 1;
        } else {
            break;
        }
    }
    if end == 0 {
        return None;
    }
    let val = s[..end].parse::<f64>().ok()?;
    val.is_finite().then_some((val, &s[end..]))
}

struct ResumingMeta {
    base_step: u64,
    base_epoch: u32,
    target_epochs: Option<u32>,
    target_steps: Option<u64>,
}

fn parse_resuming_line(line: &str) -> Option<ResumingMeta> {
    let rest = line.split("[run_train] Resuming ").nth(1)?;
    let before_step = rest.split("(step ").next().unwrap_or("");
    let parsed_epoch_pair = before_step.split("epoch ").nth(1).and_then(|ep_part| {
        let (ep, rem) = parse_u64_prefix(ep_part.trim_start())?;
        let ep_u32 = u32::try_from(ep).ok()?;
        let tot_u32 = rem
            .strip_prefix('/')
            .and_then(|r| parse_u64_prefix(r))
            .and_then(|(tot, _)| u32::try_from(tot).ok());
        Some((ep_u32, tot_u32))
    });

    let after_step = rest.split("(step ").nth(1)?;
    let (base_step, rem) = parse_u64_prefix(after_step)?;
    let target_steps = rem
        .strip_prefix('/')
        .and_then(parse_u64_prefix)
        .map(|(tot, _)| tot);

    let next_epoch = rem
        .split("->")
        .nth(1)
        .map(str::trim_start)
        .and_then(|s| s.strip_prefix("epoch "))
        .and_then(parse_u64_prefix)
        .and_then(|(ep, _)| u32::try_from(ep).ok());

    let (base_epoch, target_epochs) = match parsed_epoch_pair {
        Some((ep, tot)) => (ep, tot),
        None => (next_epoch?.saturating_sub(1), None),
    };
    Some(ResumingMeta {
        base_step,
        base_epoch,
        target_epochs,
        target_steps,
    })
}

fn parse_epoch_line(line: &str) -> Option<(u32, u32)> {
    let trimmed = line.trim_start();
    let rest = trimmed.strip_prefix("epoch ")?;
    let (cur, rem) = parse_u64_prefix(rest)?;
    let rem = rem.strip_prefix('/')?;
    let (tot, after) = parse_u64_prefix(rem)?;
    if after.is_empty() || !after.as_bytes()[0].is_ascii_alphanumeric() {
        Some((u32::try_from(cur).ok()?, u32::try_from(tot).ok()?))
    } else {
        None
    }
}

fn parse_total_opt_steps(line: &str) -> Option<u64> {
    let idx = line.find("total optimization steps")?;
    let after_colon = line[idx..].split(':').nth(1)?.trim_start();
    let (steps, _) = parse_u64_prefix(after_colon)?;
    Some(steps)
}

struct TqdmStep {
    step: u64,
    total: u64,
    sec_per_it: Option<f64>,
    avr_loss: Option<f64>,
    lr: Option<f64>,
}

fn parse_speed_from_bracket(inner: &str) -> Option<f64> {
    for part in inner.split([',', '<']) {
        let p = part.trim();
        if let Some((val, rem)) = parse_f64_prefix(p) {
            let unit = rem.trim();
            if unit.starts_with("s/it") {
                return Some(val);
            }
            if unit.starts_with("it/s") && val > 0.0 {
                return Some(1.0 / val);
            }
        }
    }
    None
}

fn parse_kv_float(inner: &str, key: &str) -> Option<f64> {
    let idx = inner.find(key)?;
    let rest = &inner[idx + key.len()..];
    let (val, _) = parse_f64_prefix(rest.trim_start())?;
    Some(val)
}

fn parse_tqdm_step(line: &str) -> Option<TqdmStep> {
    let idx = line.find("steps:")?;
    let after_steps = &line[idx + "steps:".len()..];
    let first_pipe = after_steps.find('|')?;
    let after_first = &after_steps[first_pipe + 1..];
    let second_pipe = after_first.find('|')?;
    let after_bar = after_first[second_pipe + 1..].trim_start();
    let (step, rem) = parse_u64_prefix(after_bar)?;
    let rem = rem.strip_prefix('/')?;
    let (total, rem) = parse_u64_prefix(rem)?;
    let bracket_start = rem.find('[')?;
    let bracket_rest = &rem[bracket_start + 1..];
    let bracket_end = bracket_rest.find(']')?;
    let inner = &bracket_rest[..bracket_end];

    let sec_per_it = parse_speed_from_bracket(inner);
    let avr_loss = parse_kv_float(inner, "avr_loss=").or_else(|| parse_kv_float(inner, "loss="));
    let lr = parse_kv_float(inner, "lr=");
    Some(TqdmStep {
        step,
        total,
        sec_per_it,
        avr_loss,
        lr,
    })
}

fn parse_epoch_incremented_segment(seg: &str) -> Option<u32> {
    let idx = seg.find("epoch is incremented.")?;
    let after_marker = &seg[idx + "epoch is incremented.".len()..];
    let ep_idx = after_marker.find("epoch:")?;
    let after = after_marker[ep_idx + "epoch:".len()..].trim_start();
    let (ep, _) = parse_u64_prefix(after)?;
    u32::try_from(ep).ok()
}

fn parse_epoch_incremented(joined: &str) -> Option<u32> {
    let mut last_ep = None;
    let needle = "epoch is incremented.";
    let mut start = 0;
    while let Some(pos) = joined[start..].find(needle) {
        let window_start = start + pos + needle.len();
        let mut window_end = (window_start + 120).min(joined.len());
        while window_end > window_start && !joined.is_char_boundary(window_end) {
            window_end -= 1;
        }
        let window = &joined[window_start..window_end];
        if let Some(ep_idx) = window.find("epoch:") {
            let after = window[ep_idx + "epoch:".len()..].trim_start();
            if let Some((ep, _)) = parse_u64_prefix(after)
                && let Ok(ep_u32) = u32::try_from(ep)
            {
                last_ep = Some(ep_u32);
            }
        }
        start = window_start;
    }
    last_ep
}

fn parse_checkpoint_name(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if !trimmed.contains(".safetensors") {
        return None;
    }
    for token in trimmed.split_whitespace() {
        let cleaned = token.trim_matches(|c: char| matches!(c, '"' | '\'' | ',' | ':' | '(' | ')'));
        if cleaned.ends_with(".safetensors") {
            let file_name = cleaned.rsplit(['/', '\\']).next().unwrap_or(cleaned);
            if !file_name.is_empty() {
                return Some(file_name.to_owned());
            }
        }
    }
    None
}

#[derive(Default)]
struct ScanState {
    resumed: bool,
    resume_base_step: u64,
    resume_base_epoch: u32,
    total_epochs: Option<u32>,
    first_session_epoch: Option<u32>,
    session_epoch: Option<u32>,
    first_session_step: Option<u64>,
    session_step: u64,
    total_steps: u64,
    resume_target_steps: Option<u64>,
    sec_per_it: Option<f64>,
    avr_loss: Option<f64>,
    learning_rate: Option<f64>,
    latest_checkpoint: Option<String>,
}

impl ScanState {
    fn record_epoch(&mut self, ep: u32) {
        if self.first_session_epoch.is_none() {
            self.first_session_epoch = Some(ep);
        }
        self.session_epoch = Some(ep);
    }

    fn scan_lines(&mut self, joined: &str) {
        for seg in joined.split(['\r', '\n']) {
            if let Some(meta) = parse_resuming_line(seg) {
                self.resumed = true;
                self.resume_base_step = meta.base_step;
                self.resume_base_epoch = meta.base_epoch;
                if self.total_epochs.is_none() {
                    self.total_epochs = meta.target_epochs;
                }
                if meta.target_steps.is_some() {
                    self.resume_target_steps = meta.target_steps;
                }
            }
            if let Some((cur, tot)) = parse_epoch_line(seg) {
                self.record_epoch(cur);
                self.total_epochs = Some(tot);
            }
            if let Some(ep) = parse_epoch_incremented_segment(seg) {
                self.record_epoch(ep);
            }
            if let Some(tot) = parse_total_opt_steps(seg) {
                self.total_steps = tot;
            }
            if let Some(st) = parse_tqdm_step(seg) {
                if self.first_session_step.is_none() {
                    self.first_session_step = Some(st.step);
                }
                self.session_step = st.step;
                self.total_steps = st.total;
                if st.sec_per_it.is_some() {
                    self.sec_per_it = st.sec_per_it;
                }
                if st.avr_loss.is_some() {
                    self.avr_loss = st.avr_loss;
                }
                if st.lr.is_some() {
                    self.learning_rate = st.lr;
                }
            }
            if let Some(ckpt) = parse_checkpoint_name(seg) {
                self.latest_checkpoint = Some(ckpt);
            }
        }
    }
}

#[must_use]
#[allow(
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss
)]
pub fn parse_train_progress(
    lines: &[String],
    fallback_total_epochs: Option<u32>,
) -> Option<ParsedTrainProgress> {
    let mut state = ScanState {
        total_epochs: fallback_total_epochs,
        ..ScanState::default()
    };
    let joined = lines.join("\n");
    state.scan_lines(&joined);
    if let Some(ep) = parse_epoch_incremented(&joined) {
        state.record_epoch(ep);
    }
    if state.total_steps == 0
        && let Some(rt) = state.resume_target_steps
    {
        state.total_steps = rt;
    }
    if state.total_steps == 0
        && state.session_epoch.is_none()
        && state.session_step == 0
        && !state.resumed
    {
        return None;
    }

    let current_epoch = if state.resumed {
        match state.session_epoch {
            None => Some(state.resume_base_epoch.saturating_add(1)),
            Some(se)
                if state
                    .first_session_epoch
                    .is_some_and(|first| first <= state.resume_base_epoch) =>
            {
                let raw = state.resume_base_epoch.saturating_add(se);
                Some(state.total_epochs.map_or(raw, |tot| raw.min(tot)))
            }
            Some(se) => Some(se),
        }
    } else {
        state.session_epoch
    };

    let sum_steps = if state.resumed
        && state
            .first_session_step
            .is_none_or(|first| first < state.resume_base_step)
    {
        state.resume_base_step.saturating_add(state.session_step)
    } else {
        state.session_step
    };
    let cumulative = if state.total_steps > 0 {
        sum_steps.min(state.total_steps)
    } else {
        sum_steps
    };
    let percent = if state.total_steps > 0 {
        ((100.0 * cumulative as f64 / state.total_steps as f64) * 10.0).round() / 10.0
    } else {
        0.0
    };
    let eta_seconds = state.sec_per_it.and_then(|spi| {
        if state.total_steps > 0 && spi >= 0.0 && spi.is_finite() {
            let rem = state.total_steps.saturating_sub(cumulative) as f64;
            Some((rem * spi).round() as u64)
        } else {
            None
        }
    });

    Some(ParsedTrainProgress {
        resumed: state.resumed,
        resume_base_step: state.resume_base_step,
        session_step: state.session_step,
        cumulative_step: cumulative,
        total_steps: state.total_steps,
        current_epoch,
        total_epochs: state.total_epochs,
        percent,
        sec_per_it: state.sec_per_it.map(|v| (v * 1000.0).round() / 1000.0),
        avr_loss: state.avr_loss,
        learning_rate: state.learning_rate,
        eta_seconds,
        latest_checkpoint: state.latest_checkpoint,
    })
}

impl ParsedTrainProgress {
    #[must_use]
    pub fn to_snapshot(&self, stage: impl Into<String>) -> TrainingProgressSnapshot {
        TrainingProgressSnapshot {
            stage: stage.into(),
            resumed: self.resumed,
            resume_base_step: u32::try_from(self.resume_base_step).unwrap_or(u32::MAX),
            epoch: self.current_epoch,
            total_epochs: self.total_epochs,
            step: u32::try_from(self.cumulative_step).ok(),
            total_steps: u32::try_from(self.total_steps).ok(),
            loss: self.avr_loss,
            learning_rate: self.learning_rate,
            sec_per_it: self.sec_per_it,
            eta_seconds: self.eta_seconds,
            latest_checkpoint: self.latest_checkpoint.clone(),
            updated_at: Utc::now(),
        }
    }
}
