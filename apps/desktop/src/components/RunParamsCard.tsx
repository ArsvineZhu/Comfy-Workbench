import { Copy, Pin, RotateCcw, Sparkles } from "lucide-react";
import type { RunParamsSnapshot } from "@/api/history";
import { resolveBackendUrl } from "@/api/http";
import { SafeImage } from "@/components/SafeImage";
import { Badge } from "@/components/ui/badge";
import { Disclosure } from "@/components/ui/disclosure";
import { type MessageKey, useI18n } from "@/i18n";
import { nsfwCheckForAsset, nsfwCheckForStudioMedia } from "@/lib/nsfw";
import { cn, formatDurationMs, shortModelName } from "@/lib/utils";

interface RunParamsCardProps {
  params?: RunParamsSnapshot | null;
  fallbackParameters?: Record<string, string | number | boolean> | null;
  submissionId?: string;
  state?: string;
  instanceName?: string;
  onRestoreRun?: () => void;
  onPinSeed?: (seed: number) => void;
  onCopyText?: (text: string) => void;
  compact?: boolean;
  className?: string;
}

const SNAPSHOT_GRID = "grid grid-cols-1 gap-x-4 gap-y-1 pr-0.5 @[30rem]:grid-cols-2";

function cleanInputPath(raw: string): string {
  return raw.trim().replace(/\s*\[(?:input|output)\]$/i, "");
}

const STATE_BADGE: Record<string, { labelKey: MessageKey; variant: "blue" | "green" | "red" | "amber" }> = {
  running: { labelKey: "run.state.running", variant: "blue" },
  succeeded: { labelKey: "run.state.succeeded", variant: "green" },
  failed: { labelKey: "run.state.failed", variant: "red" },
  interrupted: { labelKey: "run.state.interrupted", variant: "amber" },
};

export function formatCompactParamsSummary(params?: RunParamsSnapshot | null): string {
  const s = params?.summary;
  if (!s) {
    return "";
  }
  const parts: string[] = [];
  if (s.width && s.height) {
    parts.push(`${s.width}×${s.height}`);
  }
  if (typeof s.steps === "number") {
    parts.push(`${s.steps} steps`);
  }
  if (typeof s.cfg === "number") {
    parts.push(`CFG ${s.cfg}`);
  }
  if (typeof params?.seedUsed === "number") {
    parts.push(`Seed ${params.seedUsed}`);
  }
  const dur = formatDurationMs(params?.durationMs);
  if (dur) {
    parts.push(dur);
  }
  return parts.join(" · ");
}

export function RunParamsCard({
  params,
  fallbackParameters,
  submissionId,
  state,
  instanceName,
  onRestoreRun,
  onPinSeed,
  onCopyText,
  compact = false,
  className,
}: RunParamsCardProps) {
  const { locale, t } = useI18n();
  const labelFor = (item: { label: string; labelEn?: string }) => locale === "en-US" ? item.labelEn ?? item.label : item.label;
  const summary = params?.summary;
  const fallbackEntries = fallbackParameters ? Object.entries(fallbackParameters) : [];
  if (!params && fallbackEntries.length === 0) {
    return null;
  }

  const stateEntry = state ? STATE_BADGE[state] : undefined;
  const durationLabel = formatDurationMs(params?.durationMs);
  const seedUsed = params?.seedUsed;
  const controls = params?.controls ?? [];
  const inputImages = summary?.inputImages ?? [];
  const activeFlags = summary?.activeFlags ?? [];
  const loras = summary?.loras ?? [];

  const gridRows: Array<{ label: string; value: string; mono?: boolean }> = [];
  if (summary?.checkpoint) {
    gridRows.push({ label: t("run.params.checkpoint"), value: shortModelName(summary.checkpoint), mono: true });
  }
  if (summary?.width && summary?.height) {
    gridRows.push({ label: t("run.params.resolution"), value: `${summary.width}×${summary.height}`, mono: true });
  }
  if (summary?.steps !== undefined && summary.steps !== null) {
    const cfgPart = summary.cfg !== undefined && summary.cfg !== null ? ` · CFG ${summary.cfg}` : "";
    gridRows.push({
      label: t("run.params.steps"),
      value: `${t("run.params.stepsUnit", { steps: summary.steps })}${cfgPart}`,
      mono: true,
    });
  } else if (summary?.cfg !== undefined && summary.cfg !== null) {
    gridRows.push({ label: "CFG", value: String(summary.cfg), mono: true });
  }
  if (summary?.sampler || summary?.scheduler) {
    gridRows.push({
      label: t("run.params.sampler"),
      value: [summary.sampler, summary.scheduler].filter(Boolean).join(" / "),
      mono: true,
    });
  }
  if (params?.batchSize || (summary?.denoise !== undefined && summary.denoise !== null)) {
    const bits: string[] = [];
    if (params?.batchSize) {
      bits.push(t("run.params.batch", { count: params.batchSize }));
    }
    if (summary?.denoise !== undefined && summary.denoise !== null) {
      bits.push(`Denoise ${summary.denoise}`);
    }
    gridRows.push({ label: t("run.params.settings"), value: bits.join(" · "), mono: true });
  }

  return (
    <div
      className={cn(
        "rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-elevated)]/65 p-3 space-y-2.5 text-xs",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--geist-blue)]" />
          <span className="font-semibold text-[var(--fg-primary)]">{t("run.params.title")}</span>
          {submissionId ? (
            <Badge variant="outline" className="tabular-mono text-[10px]">
              #{submissionId.slice(0, 8)}
            </Badge>
          ) : null}
          {state ? (
            <Badge variant={stateEntry?.variant ?? "default"}>
              {stateEntry ? t(stateEntry.labelKey) : state}
            </Badge>
          ) : null}
          {durationLabel ? (
            <Badge variant="default" className="tabular-mono">
              {durationLabel}
            </Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-2 min-w-0">
          {params?.workflowName || instanceName ? (
            <span className="truncate font-mono text-[10px] text-[var(--fg-muted)]">
              {[params?.workflowName?.replace(/\.json$/i, ""), instanceName].filter(Boolean).join(" · ")}
            </span>
          ) : null}
          {onRestoreRun ? (
            <button
              type="button"
              onClick={onRestoreRun}
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--geist-blue)] hover:border-[var(--geist-blue)]/50 cursor-pointer"
            >
              <RotateCcw className="h-2.5 w-2.5" />
              {t("run.params.restore")}
            </button>
          ) : null}
        </div>
      </div>

      {params?.collectionTitle || params?.sceneTitle ? (
        <div className="truncate text-[11px] text-[var(--fg-secondary)]">
          {t("run.params.source", {
            source: [params.collectionTitle, params.sceneTitle].filter(Boolean).join(" · "),
          })}
        </div>
      ) : null}

      {params?.errorMessage ? (
        <div className="rounded-lg border border-[var(--geist-red)]/35 bg-[var(--geist-red-soft)] px-2.5 py-1.5 text-[11px] text-[var(--geist-red)] break-all">
          {params.errorMessage}
        </div>
      ) : null}

      {typeof seedUsed === "number" || gridRows.length > 0 ? (
        <div className={cn("grid gap-2", compact ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-2 sm:grid-cols-3")}>
          {typeof seedUsed === "number" ? (
            <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1.5 space-y-0.5">
              <div className="flex items-center justify-between text-[10px] text-[var(--fg-muted)]">
                <span>
                  Seed · {params?.randomSeed ? t("run.params.seedRandom") : t("run.params.seedFixed")}
                </span>
                <div className="flex items-center gap-1">
                  {onCopyText ? (
                    <button
                      type="button"
                      onClick={() => onCopyText(String(seedUsed))}
                      title={t("run.params.copySeed")}
                      className="text-[var(--fg-muted)] hover:text-[var(--fg-primary)] cursor-pointer"
                    >
                      <Copy className="h-3 w-3" />
                    </button>
                  ) : null}
                  {onPinSeed ? (
                    <button
                      type="button"
                      onClick={() => onPinSeed(seedUsed)}
                      title={t("run.params.pinSeed")}
                      className="text-[var(--geist-blue)] hover:brightness-110 cursor-pointer"
                    >
                      <Pin className="h-3 w-3" />
                    </button>
                  ) : null}
                </div>
              </div>
              <div className="truncate font-mono text-[11px] font-medium text-[var(--fg-primary)]">
                {seedUsed}
              </div>
            </div>
          ) : null}

          {gridRows.map((row) => (
            <div
              key={row.label}
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1.5 space-y-0.5 min-w-0"
            >
              <div className="text-[10px] text-[var(--fg-muted)]">{row.label}</div>
              <div
                title={row.value}
                className={cn(
                  "truncate text-[11px] font-medium text-[var(--fg-primary)]",
                  row.mono && "font-mono",
                )}
              >
                {row.value}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {loras.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[10px] text-[var(--fg-muted)]">LoRA</span>
          {loras.map((item) => (
            <Badge key={item} variant="blue" className="font-mono text-[10px]">
              {item}
            </Badge>
          ))}
        </div>
      ) : null}

      {inputImages.some((img) => Boolean(img.sha256 || img.value.trim())) ? (
        <div className="space-y-1.5">
          <div className="text-[10px] text-[var(--fg-muted)]">{t("run.params.refImages")}</div>
          <div className="flex flex-wrap gap-1.5">
            {inputImages
              .filter((img) => Boolean(img.sha256 || img.value.trim()))
              .map((img) => {
                const path = cleanInputPath(img.value);
                const sha = img.sha256?.trim() || "";
                const thumbSrc = sha
                  ? resolveBackendUrl(`/api/assets/${encodeURIComponent(sha)}/thumb?w=160`)
                  : resolveBackendUrl(`/api/studio/media/thumb?scope=input&path=${encodeURIComponent(path)}&w=160`);
                const check = sha ? nsfwCheckForAsset(sha) : nsfwCheckForStudioMedia("input", path);
                const disabled = img.enabled === false;
                return (
                  <div
                    key={img.key}
                    title={`${labelFor(img)}: ${path || sha}`}
                    className={cn(
                      "inline-flex max-w-[200px] items-center gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-1 pr-2",
                      disabled && "opacity-55",
                    )}
                  >
                    <div className="h-10 w-10 shrink-0 overflow-hidden rounded-md border border-[var(--border-hairline)] bg-[var(--bg-stage)]">
                      <SafeImage
                        src={thumbSrc}
                        alt={labelFor(img)}
                        nsfwKey={check.id}
                        check={check}
                        showBadge={false}
                        loading="lazy"
                        className="h-full w-full object-cover"
                      />
                    </div>
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-1 text-[10px] font-medium text-[var(--fg-primary)]">
                        <span className="truncate">{labelFor(img)}</span>
                        {disabled ? (
                          <span className="shrink-0 rounded bg-[var(--bg-elevated)] px-1 text-[9px] text-[var(--fg-muted)]">
                            {t("run.params.disabled")}
                          </span>
                        ) : null}
                      </div>
                      <div className="truncate font-mono text-[10px] text-[var(--fg-muted)]">
                        {shortModelName(path) || (sha ? sha.slice(0, 8) : "")}
                      </div>
                    </div>
                  </div>
                );
              })}
          </div>
        </div>
      ) : null}

      {activeFlags.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1">
          {activeFlags.map((flag) => (
            <Badge key={flag.key} variant="default" className="text-[10px]">
              {labelFor(flag)}
            </Badge>
          ))}
        </div>
      ) : null}

      {controls.length > 0 ? (
        <Disclosure
          defaultOpen={false}
          title={t("run.params.controlsSnapshot")}
          contentClassName="@container"
          badge={
            <span className="tabular-mono text-[10px] text-[var(--fg-muted)]">
              {t("run.params.itemCount", { count: controls.length })}
            </span>
          }
        >
          <dl className={cn(SNAPSHOT_GRID, compact && "max-h-48 overflow-y-auto")}>
            {controls.map((ctrl) => (
              <div
                key={ctrl.key}
                className="flex min-w-0 items-center justify-between gap-2 rounded bg-[var(--bg-app)]/35 px-1.5 py-0.5 text-[11px]"
              >
                <dt
                  className={cn(
                    "truncate",
                    ctrl.changed ? "font-medium text-[var(--geist-blue)]" : "text-[var(--fg-secondary)]",
                  )}
                  title={ctrl.key}
                >
                  {labelFor(ctrl)}
                </dt>
                <dd
                  className="max-w-[55%] truncate font-mono text-[10px] text-[var(--fg-primary)]"
                  title={String(ctrl.value)}
                >
                  {String(ctrl.value)}
                </dd>
              </div>
            ))}
          </dl>
        </Disclosure>
      ) : fallbackEntries.length > 0 ? (
        <Disclosure
          defaultOpen={false}
          title={t("run.params.pngMetadata")}
          contentClassName="@container"
          badge={
            <span className="tabular-mono text-[10px] text-[var(--fg-muted)]">
              {t("run.params.itemCount", { count: fallbackEntries.length })}
            </span>
          }
        >
          <dl className={cn(SNAPSHOT_GRID, compact && "max-h-48 overflow-y-auto")}>
            {fallbackEntries.map(([k, v]) => (
              <div
                key={k}
                className="flex min-w-0 items-center justify-between gap-2 rounded bg-[var(--bg-app)]/35 px-1.5 py-0.5 text-[11px]"
              >
                <dt className="truncate text-[var(--fg-secondary)]">{k}</dt>
                <dd
                  className="max-w-[55%] truncate font-mono text-[10px] text-[var(--fg-primary)]"
                  title={String(v)}
                >
                  {String(v)}
                </dd>
              </div>
            ))}
          </dl>
        </Disclosure>
      ) : null}
    </div>
  );
}
