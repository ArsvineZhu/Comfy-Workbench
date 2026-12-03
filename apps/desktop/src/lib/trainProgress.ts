export interface ParsedTrainProgress {
  resumed: boolean;
  resumeBaseStep: number;
  sessionStep: number;
  cumulativeStep: number;
  totalSteps: number;
  currentEpoch: number | null;
  totalEpochs: number | null;
  percent: number;
  secPerIt: number | null;
  avrLoss: number | null;
  etaSeconds: number | null;
}

const RESUMING_RE = /\[run_train\] Resuming .*\(step (\d+)\/(\d+)\)\s*->\s*epoch (\d+)/;
const RESUMING_EPOCHS_RE = /\[run_train\] Resuming .*: epoch \d+\/(\d+)/;
const EPOCH_RE = /^\s*epoch (\d+)\/(\d+)\b/;
const EPOCH_INC_START_RE = /epoch is incremented\./;
const EPOCH_INC_VAL_RE = /\bepoch:\s*(\d+)/;
const TOTAL_OPT_RE = /total optimization steps[^:]*:\s*(\d+)/;
const STEPS_RE = /steps:\s*\d+%\|[^|]*\|\s*(\d+)\/(\d+)\s*\[([^\]]*)\]/;
const SPD_RE = /([0-9]+(?:\.[0-9]+)?)\s*(s\/it|it\/s)/;
const LOSS_RE = /avr_loss=([0-9.eE+-]+)/;

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) {
    return "--";
  }
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}h ${String(m).padStart(2, "0")}m`;
  }
  if (m > 0) {
    return `${m}m ${String(s).padStart(2, "0")}s`;
  }
  return `${s}s`;
}

export function parseTrainProgress(lines: string[]): ParsedTrainProgress | null {
  let resumed = false;
  let resumeBaseStep = 0;
  let sessionStep = 0;
  let totalSteps = 0;
  let currentEpoch: number | null = null;
  let totalEpochs: number | null = null;
  let secPerIt: number | null = null;
  let avrLoss: number | null = null;
  let incCountdown = 0;

  for (const rawLine of lines) {
    for (const seg of rawLine.split(/[\r\n]+/)) {
      if (!seg) continue;
      if (EPOCH_INC_START_RE.test(seg)) {
        incCountdown = 3;
      }
      if (incCountdown > 0) {
        const mInc = EPOCH_INC_VAL_RE.exec(seg);
        if (mInc && mInc[1]) {
          currentEpoch = Number(mInc[1]);
          incCountdown = 0;
        } else {
          incCountdown -= 1;
        }
      }
      const mRes = RESUMING_RE.exec(seg);
      if (mRes) {
        resumed = true;
        resumeBaseStep = Number(mRes[1]);
        currentEpoch = Number(mRes[3]);
      }
      const mResEp = RESUMING_EPOCHS_RE.exec(seg);
      if (mResEp && totalEpochs === null) {
        totalEpochs = Number(mResEp[1]);
      }
      const mEp = EPOCH_RE.exec(seg);
      if (mEp) {
        currentEpoch = Number(mEp[1]);
        totalEpochs = Number(mEp[2]);
      }
      const mTot = TOTAL_OPT_RE.exec(seg);
      if (mTot) {
        totalSteps = Number(mTot[1]);
      }
      const mSteps = STEPS_RE.exec(seg);
      if (mSteps) {
        sessionStep = Number(mSteps[1]);
        totalSteps = Number(mSteps[2]);
        const inner = mSteps[3] ?? "";
        const mSpd = SPD_RE.exec(inner);
        if (mSpd && mSpd[1]) {
          const val = Number(mSpd[1]);
          if (Number.isFinite(val) && val > 0) {
            secPerIt = mSpd[2] === "s/it" ? val : 1 / val;
          }
        }
        const mLoss = LOSS_RE.exec(inner);
        if (mLoss && mLoss[1]) {
          const lossVal = Number(mLoss[1]);
          if (Number.isFinite(lossVal)) {
            avrLoss = lossVal;
          }
        }
      }
    }
  }

  if (totalSteps <= 0 && currentEpoch === null && sessionStep <= 0) {
    return null;
  }
  const cumulativeStep =
    totalSteps > 0 ? Math.min(totalSteps, resumeBaseStep + sessionStep) : resumeBaseStep + sessionStep;
  const percent = totalSteps > 0 ? Math.min(100, Math.max(0, (100 * cumulativeStep) / totalSteps)) : 0;
  const etaSeconds =
    secPerIt !== null && totalSteps > 0 ? Math.max(0, Math.round((totalSteps - cumulativeStep) * secPerIt)) : null;

  return {
    resumed,
    resumeBaseStep,
    sessionStep,
    cumulativeStep,
    totalSteps,
    currentEpoch,
    totalEpochs,
    percent,
    secPerIt,
    avrLoss,
    etaSeconds,
  };
}
