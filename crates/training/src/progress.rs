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

fn parse_resuming_line(line: &str) -> Option<(u64, u32)> {
    let rest = line.split("[run_train] Resuming ").nth(1)?;
    let after_step = rest.split("(step ").nth(1)?;
    let (resume_base, rem) = parse_u64_prefix(after_step)?;
    let after_arrow = rem.split("->").nth(1)?.trim_start();
    let after_epoch = after_arrow.strip_prefix("epoch ")?;
    let (ep, _) = parse_u64_prefix(after_epoch)?;
    let ep_u32 = u32::try_from(ep).ok()?;
    Some((resume_base, ep_u32))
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
    let bar_end = after_steps.find("| ")?;
    let after_bar = after_steps[bar_end + 2..].trim_start();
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
    let mut resumed = false;
    let mut resume_base: u64 = 0;
    let mut current_epoch: Option<u32> = None;
    let mut total_epochs = fallback_total_epochs;
    let mut session_step: u64 = 0;
    let mut total_steps: u64 = 0;
    let mut sec_per_it: Option<f64> = None;
    let mut avr_loss: Option<f64> = None;
    let mut learning_rate: Option<f64> = None;
    let mut latest_checkpoint: Option<String> = None;

    let joined = lines.join("\n");
    for seg in joined.split(['\r', '\n']) {
        if let Some((base, ep)) = parse_resuming_line(seg) {
            resumed = true;
            resume_base = base;
            current_epoch = Some(ep);
        }
        if let Some((cur, tot)) = parse_epoch_line(seg) {
            current_epoch = Some(cur);
            total_epochs = Some(tot);
        }
        if let Some(tot) = parse_total_opt_steps(seg) {
            total_steps = tot;
        }
        if let Some(st) = parse_tqdm_step(seg) {
            session_step = st.step;
            total_steps = st.total;
            if st.sec_per_it.is_some() {
                sec_per_it = st.sec_per_it;
            }
            if st.avr_loss.is_some() {
                avr_loss = st.avr_loss;
            }
            if st.lr.is_some() {
                learning_rate = st.lr;
            }
        }
        if let Some(ckpt) = parse_checkpoint_name(seg) {
            latest_checkpoint = Some(ckpt);
        }
    }

    if let Some(ep) = parse_epoch_incremented(&joined) {
        current_epoch = Some(ep);
    }

    if total_steps == 0 && current_epoch.is_none() && session_step == 0 {
        return None;
    }

    let sum_steps = resume_base.saturating_add(session_step);
    let cumulative = if total_steps > 0 {
        sum_steps.min(total_steps)
    } else {
        sum_steps
    };
    let percent = if total_steps > 0 {
        ((100.0 * cumulative as f64 / total_steps as f64) * 10.0).round() / 10.0
    } else {
        0.0
    };
    let eta_seconds = sec_per_it.and_then(|spi| {
        if total_steps > 0 && spi >= 0.0 && spi.is_finite() {
            let rem = total_steps.saturating_sub(cumulative) as f64;
            Some((rem * spi).round() as u64)
        } else {
            None
        }
    });

    Some(ParsedTrainProgress {
        resumed,
        resume_base_step: resume_base,
        session_step,
        cumulative_step: cumulative,
        total_steps,
        current_epoch,
        total_epochs,
        percent,
        sec_per_it: sec_per_it.map(|v| (v * 1000.0).round() / 1000.0),
        avr_loss,
        learning_rate,
        eta_seconds,
        latest_checkpoint,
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
