"""Canonical training progress parser shared across backend job snapshots."""

from __future__ import annotations

import re
from collections.abc import Sequence
from typing import Any

_RESUMING_RE = re.compile(r"\[run_train\] Resuming .*\(step (\d+)/(\d+)\)\s*->\s*epoch (\d+)")
_EPOCH_LINE_RE = re.compile(r"^\s*epoch (\d+)/(\d+)\b")
_TOTAL_OPT_STEPS_RE = re.compile(r"total optimization steps[^:]*:\s*(\d+)")
_TQDM_STEP_RE = re.compile(r"steps:\s*\d+%\|[^|]*\|\s*(\d+)/(\d+)\s*\[([^\]]*)\]")
_SPEED_RE = re.compile(r"([0-9]+(?:\.[0-9]+)?)\s*(s/it|it/s)")
_AVR_LOSS_RE = re.compile(r"avr_loss=([0-9.eE+-]+)")
_EPOCH_INC_RE = re.compile(r"epoch is incremented\.[\s\S]{0,120}?\bepoch:\s*(\d+)")


def parse_train_progress(
    lines: Sequence[str],
    *,
    fallback_total_epochs: int | None = None,
) -> dict[str, Any] | None:
    """Parse kohya/sd-scripts training logs into the canonical `LoraRemoteTrainProgress` schema."""
    resumed = False
    resume_base = 0
    current_epoch: int | None = None
    total_epochs = fallback_total_epochs
    session_step = 0
    total_steps = 0
    sec_per_it: float | None = None
    avr_loss: float | None = None

    joined = "\n".join(lines)
    if m_res := _RESUMING_RE.search(joined):
        resumed = True
        resume_base = int(m_res.group(1))
        current_epoch = int(m_res.group(3))

    for seg in re.split(r"[\r\n]+", joined):
        if m_ep := _EPOCH_LINE_RE.match(seg):
            current_epoch = int(m_ep.group(1))
            total_epochs = int(m_ep.group(2))
        if m_tot := _TOTAL_OPT_STEPS_RE.search(seg):
            total_steps = int(m_tot.group(1))
        if m_st := _TQDM_STEP_RE.search(seg):
            session_step = int(m_st.group(1))
            total_steps = int(m_st.group(2))
            inner = m_st.group(3)
            if m_sp := _SPEED_RE.search(inner):
                val = float(m_sp.group(1))
                sec_per_it = val if m_sp.group(2) == "s/it" else (1.0 / val if val > 0 else None)
            if m_ls := _AVR_LOSS_RE.search(inner):
                avr_loss = float(m_ls.group(1))

    if ep_inc := _EPOCH_INC_RE.findall(joined):
        current_epoch = int(ep_inc[-1])

    if total_steps <= 0 and current_epoch is None and session_step <= 0:
        return None

    cumulative = min(total_steps, resume_base + session_step) if total_steps > 0 else (resume_base + session_step)
    percent = round(100.0 * cumulative / total_steps, 1) if total_steps > 0 else 0.0
    eta = round(max(0, total_steps - cumulative) * sec_per_it) if sec_per_it is not None and total_steps > 0 else None
    return {
        "resumed": resumed,
        "resumeBaseStep": resume_base,
        "sessionStep": session_step,
        "cumulativeStep": cumulative,
        "totalSteps": total_steps,
        "currentEpoch": current_epoch,
        "totalEpochs": total_epochs,
        "percent": percent,
        "secPerIt": round(sec_per_it, 3) if sec_per_it is not None else None,
        "avrLoss": avr_loss,
        "etaSeconds": eta,
    }
