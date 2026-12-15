import { useState } from "react";
import type { ConfigDescriptor, ModelEntry } from "@comfy-workbench/protocol";
import { useI18n, type MessageKey } from "@/infra/i18n";
import { Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Slider } from "@/ui";

export type DurationUnit = "s" | "m" | "h" | "d";
type ByteUnit = "MiB" | "GiB" | "TiB";

const DURATION_SECONDS: Record<DurationUnit, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
};

const DURATION_UNIT_KEY: Record<DurationUnit, MessageKey> = {
  s: "cfg.unit.s",
  m: "cfg.unit.m",
  h: "cfg.unit.h",
  d: "cfg.unit.d",
};

const BYTE_UNITS: Record<ByteUnit, number> = {
  MiB: 1024 ** 2,
  GiB: 1024 ** 3,
  TiB: 1024 ** 4,
};

const PRESET_NUMBERS: Readonly<
  Record<string, { readonly values: readonly number[]; readonly unitKey: MessageKey }>
> = {
  "lora.train.resolution": { values: [512, 768, 1024, 1280, 1536], unitKey: "cfg.unit.px" },
  "lora.audit.minShortSideWarn": {
    values: [256, 384, 512, 640, 768, 1024],
    unitKey: "cfg.unit.px",
  },
  "lora.audit.recommendedShortSide": {
    values: [512, 640, 768, 896, 1024, 1280],
    unitKey: "cfg.unit.px",
  },
  "lora.audit.maxLongSide": {
    values: [1024, 1280, 1536, 2048, 2560, 3072, 4096],
    unitKey: "cfg.unit.px",
  },
  "ui.gallery.pageSize": { values: [20, 40, 60, 80, 100, 120, 200], unitKey: "cfg.unit.items" },
  "studio.referenceGallery.limit": {
    values: [12, 16, 24, 36, 48, 64, 96],
    unitKey: "cfg.unit.images",
  },
};

const EXACT_INPUT_UNITS: Readonly<Record<string, MessageKey | null>> = {
  "compute.local.port": null,
  "lora.train.seed": null,
  "lora.train.textEncoderLr": null,
  "generation.batchProtectedThreshold": "cfg.unit.jobs",
  "lora.audit.cleanedTagMin": "cfg.unit.tags",
  "lora.audit.cleanedTagMax": "cfg.unit.tags",
};

const SLIDER_UNITS: Readonly<Record<string, MessageKey>> = {
  "appearance.monoFontSize": "cfg.unit.px",
  "appearance.tagFontSize": "cfg.unit.px",
  "vision.colors.maxColors": "cfg.unit.colors",
  "lora.audit.charQuotaWarnPct": "cfg.unit.percent",
  "lora.calibration.targetLMean": "cfg.unit.lStar",
  "lora.calibration.lTolerance": "cfg.unit.deltaL",
  "lora.calibration.abCastWarn": "cfg.unit.deltaE",
};

function parseGoDurationSeconds(raw: string): number {
  const tokenRe = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g;
  const factors: Record<string, number> = {
    ns: 1e-9,
    us: 1e-6,
    µs: 1e-6,
    ms: 1e-3,
    s: 1,
    m: 60,
    h: 3600,
  };
  let total = 0;
  let matched = false;
  for (const m of raw.trim().matchAll(tokenRe)) {
    const n = Number.parseFloat(m[1] ?? "");
    const f = factors[m[2] ?? ""];
    if (Number.isFinite(n) && f) {
      total += n * f;
      matched = true;
    }
  }
  return matched ? total : 0;
}

function serializeGoDuration(
  amount: number,
  unit: DurationUnit,
  minSec?: number,
  maxSec?: number,
): string {
  const safeAmount = Number.isFinite(amount) && amount > 0 ? amount : 0;
  let seconds = safeAmount * DURATION_SECONDS[unit];
  if (minSec !== undefined && seconds < minSec) seconds = minSec;
  if (maxSec !== undefined && seconds > maxSec) seconds = maxSec;
  if (unit === "d") {
    const hours = seconds / 3600;
    if (Number.isInteger(hours)) return `${hours}h`;
    const mins = Math.round(seconds / 60);
    return mins > 0 ? `${mins}m` : `${Math.round(seconds)}s`;
  }
  const scaled = seconds / DURATION_SECONDS[unit];
  const rounded = Math.round(scaled * 1000) / 1000;
  return `${rounded}${unit}`;
}

function splitDurationForDisplay(raw: string): { amount: number; unit: DurationUnit } {
  const secs = parseGoDurationSeconds(raw);
  if (secs <= 0) return { amount: 0, unit: "s" };
  if (secs >= 86400 && Math.abs(secs % 86400) < 1e-6) return { amount: secs / 86400, unit: "d" };
  if (secs >= 3600 && Math.abs(secs % 3600) < 1e-6) return { amount: secs / 3600, unit: "h" };
  if (secs >= 60 && Math.abs(secs % 60) < 1e-6) return { amount: secs / 60, unit: "m" };
  return { amount: Math.round(secs * 1000) / 1000, unit: "s" };
}

export function DurationControl({
  descriptor,
  value,
  label,
  disabled,
  onCommit,
}: {
  descriptor: ConfigDescriptor;
  value: unknown;
  label: string;
  disabled: boolean;
  onCommit: (next: string) => void;
}) {
  const { t } = useI18n();
  const strVal = typeof value === "string" ? value : String(descriptor.default ?? "0s");
  const parsed = splitDurationForDisplay(strVal);
  const [prevValue, setPrevValue] = useState(strVal);
  const [draftAmount, setDraftAmount] = useState(String(parsed.amount));
  const [unit, setUnit] = useState<DurationUnit>(parsed.unit);

  if (prevValue !== strVal) {
    setPrevValue(strVal);
    setDraftAmount(String(parsed.amount));
    setUnit(parsed.unit);
  }

  const availableUnits = (["s", "m", "h", "d"] as const).filter((u) => {
    if (u === "d") return descriptor.max === undefined || descriptor.max >= 86400;
    if (u === "h") return descriptor.max === undefined || descriptor.max >= 3600;
    if (u === "m") return descriptor.max === undefined || descriptor.max >= 60;
    return true;
  });

  const commit = (rawAmt: string, nextUnit: DurationUnit) => {
    const n = Number.parseFloat(rawAmt);
    if (!Number.isFinite(n)) {
      setDraftAmount(String(parsed.amount));
      return;
    }
    const serialized = serializeGoDuration(n, nextUnit, descriptor.min, descriptor.max);
    if (serialized !== strVal) onCommit(serialized);
  };

  return (
    <div className="settings-compound-control">
      <Input
        type="number"
        min={0}
        step="any"
        aria-label={label}
        disabled={disabled}
        value={draftAmount}
        onChange={(e) => setDraftAmount(e.target.value)}
        onBlur={() => commit(draftAmount, unit)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit(draftAmount, unit);
          }
        }}
        className="w-24"
      />
      <Select
        value={unit}
        disabled={disabled}
        onValueChange={(next) => {
          const nextUnit = next as DurationUnit;
          setUnit(nextUnit);
          commit(draftAmount, nextUnit);
        }}
      >
        <SelectTrigger aria-label={`${label} ${t("cfg.unit.label")}`} className="w-24">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {availableUnits.map((u) => (
            <SelectItem key={u} value={u}>
              {t(DURATION_UNIT_KEY[u])}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function splitBytesForDisplay(raw: number): { amount: number; unit: ByteUnit } {
  const bytes = Number.isFinite(raw) && raw >= 0 ? raw : 0;
  if (bytes >= BYTE_UNITS.TiB && bytes % BYTE_UNITS.TiB === 0)
    return { amount: bytes / BYTE_UNITS.TiB, unit: "TiB" };
  if (bytes >= BYTE_UNITS.GiB && bytes % BYTE_UNITS.GiB === 0)
    return { amount: bytes / BYTE_UNITS.GiB, unit: "GiB" };
  if (bytes === 0) return { amount: 0, unit: "GiB" };
  return { amount: Math.round((bytes / BYTE_UNITS.MiB) * 100) / 100, unit: "MiB" };
}

export function BytesControl({
  descriptor,
  value,
  label,
  disabled,
  onCommit,
}: {
  descriptor: ConfigDescriptor;
  value: unknown;
  label: string;
  disabled: boolean;
  onCommit: (next: number) => void;
}) {
  const { t } = useI18n();
  const numVal = typeof value === "number" ? value : Number(descriptor.default ?? 0);
  const parsed = splitBytesForDisplay(numVal);
  const [prevBytes, setPrevBytes] = useState(numVal);
  const [draftAmount, setDraftAmount] = useState(String(parsed.amount));
  const [unit, setUnit] = useState<ByteUnit>(parsed.unit);

  if (prevBytes !== numVal) {
    setPrevBytes(numVal);
    setDraftAmount(String(parsed.amount));
    setUnit(parsed.unit);
  }

  const commit = (rawAmt: string, nextUnit: ByteUnit) => {
    const n = Number.parseFloat(rawAmt);
    if (!Number.isFinite(n) || n < 0) {
      setDraftAmount(String(parsed.amount));
      return;
    }
    let nextBytes = Math.round(n * BYTE_UNITS[nextUnit]);
    if (descriptor.min !== undefined && nextBytes < descriptor.min) nextBytes = descriptor.min;
    if (descriptor.max !== undefined && nextBytes > descriptor.max) nextBytes = descriptor.max;
    if (nextBytes !== numVal) onCommit(nextBytes);
  };

  return (
    <div className="settings-compound-control">
      <Input
        type="number"
        min={0}
        step="any"
        aria-label={label}
        disabled={disabled}
        value={draftAmount}
        onChange={(e) => setDraftAmount(e.target.value)}
        onBlur={() => commit(draftAmount, unit)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit(draftAmount, unit);
          }
        }}
        className="w-24"
      />
      <Select
        value={unit}
        disabled={disabled}
        onValueChange={(next) => {
          const nextUnit = next as ByteUnit;
          setUnit(nextUnit);
          commit(draftAmount, nextUnit);
        }}
      >
        <SelectTrigger aria-label={`${label} ${t("cfg.unit.label")}`} className="w-24">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {(["MiB", "GiB", "TiB"] as const).map((u) => (
            <SelectItem key={u} value={u}>
              {u}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function MultiChoiceControl({
  choices,
  selected,
  disabled,
  resolveChoice,
  onChange,
}: {
  choices: readonly string[];
  selected: readonly string[];
  disabled: boolean;
  resolveChoice: (choice: string) => string;
  onChange: (next: string[]) => void;
}) {
  const activeSet = new Set(selected);
  const toggle = (choice: string) => {
    const next = new Set(activeSet);
    if (next.has(choice)) next.delete(choice);
    else next.add(choice);
    onChange(choices.filter((c) => next.has(c)));
  };

  return (
    <div className="settings-chip-list">
      {choices.map((choice) => {
        const isActive = activeSet.has(choice);
        return (
          <button
            key={choice}
            type="button"
            disabled={disabled}
            aria-pressed={isActive}
            data-active={isActive ? "true" : "false"}
            className="settings-chip"
            onClick={() => toggle(choice)}
          >
            {resolveChoice(choice)}
          </button>
        );
      })}
    </div>
  );
}

export function ModelExtrasPicker({
  models,
  selected,
  loading,
  disabled,
  onChange,
}: {
  models: readonly ModelEntry[];
  selected: readonly string[];
  loading: boolean;
  disabled: boolean;
  onChange: (next: string[]) => void;
}) {
  const { t } = useI18n();
  const activeSet = new Set(selected);
  const optionalModels = models.filter(
    (m) => m.spec.tier === "optionalExtra" || activeSet.has(m.spec.id),
  );
  const knownIds = new Set(optionalModels.map((m) => m.spec.id));
  const orphanIds = selected.filter((id) => !knownIds.has(id));

  if (loading && optionalModels.length === 0 && orphanIds.length === 0) {
    return <span className="text-[11px] text-[var(--fg-muted)]">{t("cfg.extras.loading")}</span>;
  }
  if (optionalModels.length === 0 && orphanIds.length === 0) {
    return <span className="text-[11px] text-[var(--fg-muted)]">{t("cfg.extras.empty")}</span>;
  }

  const toggle = (id: string) => {
    const next = new Set(activeSet);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(Array.from(next));
  };

  return (
    <div className="settings-chip-list">
      {optionalModels.map((entry) => {
        const isActive = activeSet.has(entry.spec.id);
        return (
          <button
            key={entry.spec.id}
            type="button"
            disabled={disabled}
            aria-pressed={isActive}
            data-active={isActive ? "true" : "false"}
            className="settings-chip"
            title={entry.spec.id}
            onClick={() => toggle(entry.spec.id)}
          >
            {entry.spec.saveAs || entry.spec.id}
          </button>
        );
      })}
      {orphanIds.map((id) => (
        <button
          key={id}
          type="button"
          disabled={disabled}
          aria-pressed={true}
          data-active="true"
          className="settings-chip"
          onClick={() => toggle(id)}
        >
          {id}
        </button>
      ))}
    </div>
  );
}

export function NumericSettingControl({
  descriptor,
  value,
  label,
  disabled,
  onCommit,
}: {
  descriptor: ConfigDescriptor;
  value: unknown;
  label: string;
  disabled: boolean;
  onCommit: (next: number) => void;
}) {
  const { t } = useI18n();
  const numVal =
    typeof value === "number" ? value : Number(descriptor.default ?? descriptor.min ?? 0);
  const [prevVal, setPrevVal] = useState(numVal);
  const [draft, setDraft] = useState(String(numVal));

  if (prevVal !== numVal) {
    setPrevVal(numVal);
    setDraft(String(numVal));
  }

  const presetSpec = PRESET_NUMBERS[descriptor.key];
  if (presetSpec) {
    const options = presetSpec.values.includes(numVal)
      ? presetSpec.values
      : [...presetSpec.values, numVal].sort((a, b) => a - b);
    const unitText = t(presetSpec.unitKey);
    return (
      <div className="settings-compound-control">
        <Select
          value={String(numVal)}
          disabled={disabled}
          onValueChange={(next) => {
            const parsed = Number.parseFloat(next);
            if (Number.isFinite(parsed)) onCommit(parsed);
          }}
        >
          <SelectTrigger aria-label={label} className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {options.map((n) => (
              <SelectItem key={n} value={String(n)}>
                {n} {unitText}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    );
  }

  const step = descriptor.step ?? (descriptor.kind === "float" ? 0.05 : 1);
  const useExactInput =
    descriptor.key in EXACT_INPUT_UNITS ||
    descriptor.min === undefined ||
    descriptor.max === undefined ||
    (descriptor.max - descriptor.min) / step > 200;

  if (useExactInput) {
    const unitKey = EXACT_INPUT_UNITS[descriptor.key] ?? null;
    const commitExact = () => {
      const parsed =
        descriptor.kind === "int" ? Number.parseInt(draft, 10) : Number.parseFloat(draft);
      if (!Number.isFinite(parsed)) {
        setDraft(String(numVal));
        return;
      }
      let next = parsed;
      if (descriptor.min !== undefined && next < descriptor.min) next = descriptor.min;
      if (descriptor.max !== undefined && next > descriptor.max) next = descriptor.max;
      if (next !== numVal) onCommit(next);
    };
    return (
      <div className="settings-compound-control">
        <Input
          type="number"
          min={descriptor.min}
          max={descriptor.max}
          step={step}
          aria-label={label}
          disabled={disabled}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitExact}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitExact();
            }
          }}
          className="w-32"
        />
        {unitKey ? <span className="settings-unit-tag">{t(unitKey)}</span> : null}
      </div>
    );
  }

  const sliderUnitKey = SLIDER_UNITS[descriptor.key];
  const unitText = sliderUnitKey ? t(sliderUnitKey) : "";
  const unitSuffix = unitText ? (unitText === "%" ? "%" : ` ${unitText}`) : "";
  return (
    <div className="flex w-56 items-center gap-2">
      <Slider
        aria-label={label}
        value={numVal}
        min={descriptor.min}
        max={descriptor.max}
        step={step}
        disabled={disabled}
        onValueChange={onCommit}
      />
      <span className="tabular-mono w-16 text-right text-[11px] text-[var(--fg-secondary)]">
        {numVal}
        {unitSuffix}
      </span>
    </div>
  );
}
