import { useMemo, useState } from "react";
import { Columns2, Eye, LayoutGrid, ZoomIn } from "lucide-react";
import type { RunOutputItem, SafetyView } from "@comfy-workbench/protocol";
import { mediaUrl } from "../../../infra/ipc";
import {
  Badge,
  Button,
  ImageLightbox,
  SafeImage,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../../ui";
import {
  classifyOutputStageBucket,
  filterOutputsByStage,
  outputStageMessageKey,
  resolveLivePreviewUrl,
  sortRunOutputs,
  useRunsText,
  type OutputStageFilter,
} from "../model/runModels";

export interface RunOutputCompareGalleryProps {
  readonly outputs: readonly RunOutputItem[];
  readonly livePreviewSha?: string;
  readonly stageFilter: OutputStageFilter;
  readonly onChangeStageFilter: (next: OutputStageFilter) => void;
  readonly onSendToVision: (sha256: string) => void;
}

export function RunOutputCompareGallery({
  outputs,
  livePreviewSha,
  stageFilter,
  onChangeStageFilter,
  onSendToVision,
}: RunOutputCompareGalleryProps): React.JSX.Element | null {
  const { t } = useRunsText();
  const [layoutMode, setLayoutMode] = useState<"gallery" | "compare">("gallery");
  const [leftIdx, setLeftIdx] = useState("0");
  const [rightIdx, setRightIdx] = useState("1");
  const [zoomItem, setZoomItem] = useState<{
    src: string;
    title: string;
    sha256?: string;
    safety?: SafetyView;
  } | null>(null);

  const openZoom = (item: RunOutputItem) => {
    if (!item.assetSha256) return;
    setZoomItem({
      src: mediaUrl("blob", item.assetSha256),
      title: `[${t(outputStageMessageKey(item.stage))}] ${item.filename}`,
      sha256: item.assetSha256,
      safety: item.safety,
    });
  };

  const orderedAll = useMemo(
    () => sortRunOutputs(outputs).filter((o) => Boolean(o.assetSha256)),
    [outputs],
  );
  const filtered = useMemo(
    () => filterOutputsByStage(orderedAll, stageFilter),
    [orderedAll, stageFilter],
  );
  const stageCounts = useMemo(() => {
    const counts = { final: 0, hires: 0, base: 0 };
    for (const item of orderedAll) {
      const bucket = classifyOutputStageBucket(item.stage);
      counts[bucket] += 1;
    }
    return counts;
  }, [orderedAll]);

  const livePreviewUrl = useMemo(
    () => resolveLivePreviewUrl(livePreviewSha, "blob"),
    [livePreviewSha],
  );

  if (orderedAll.length === 0 && !livePreviewUrl) return null;

  const stageOptions: ReadonlyArray<{ readonly value: OutputStageFilter; readonly label: string }> =
    [
      { value: "all", label: t("run.stage.all", { count: orderedAll.length }) },
      { value: "final", label: t("run.stage.final", { count: stageCounts.final }) },
      { value: "hires", label: t("run.stage.hires", { count: stageCounts.hires }) },
      { value: "base", label: t("run.stage.base", { count: stageCounts.base }) },
    ];

  const hero = filtered[0] ?? null;
  const secondary = filtered.slice(1);
  const leftCompare = orderedAll[Number(leftIdx)] ?? orderedAll[0] ?? null;
  const rightCompare = orderedAll[Number(rightIdx)] ?? orderedAll[1] ?? orderedAll[0] ?? null;

  return (
    <section className="runs-gallery-card">
      <div className="runs-gallery-card__toolbar">
        <SegmentedControl
          size="sm"
          value={stageFilter}
          onValueChange={onChangeStageFilter}
          options={stageOptions}
          aria-label={t("run.filter.stageAria")}
        />
        {orderedAll.length >= 2 ? (
          <SegmentedControl<"gallery" | "compare">
            size="sm"
            value={layoutMode}
            onValueChange={setLayoutMode}
            aria-label={t("run.gallery.modeGallery")}
            options={[
              {
                value: "gallery",
                label: t("run.gallery.modeGallery"),
                icon: <LayoutGrid className="h-3.5 w-3.5" />,
              },
              {
                value: "compare",
                label: t("run.gallery.modeCompare"),
                icon: <Columns2 className="h-3.5 w-3.5" />,
              },
            ]}
          />
        ) : null}
      </div>

      {orderedAll.length === 0 && livePreviewUrl ? (
        <div className="runs-live-preview-box">
          <SafeImage
            src={livePreviewUrl}
            alt={t("run.gallery.liveSamplingAlt")}
            className="runs-hero-img"
          />
          <Badge variant="blue">{t("run.gallery.liveSamplingBadge")}</Badge>
        </div>
      ) : layoutMode === "compare" && orderedAll.length >= 2 ? (
        <div className="runs-compare-grid">
          {[
            { slot: "A", value: leftIdx, onChange: setLeftIdx, item: leftCompare },
            { slot: "B", value: rightIdx, onChange: setRightIdx, item: rightCompare },
          ].map(({ slot, value, onChange, item }) => (
            <div key={slot} className="runs-compare-pane">
              <div className="runs-compare-pane__head">
                <Badge variant="blue">{slot}</Badge>
                <Select value={value} onValueChange={onChange}>
                  <SelectTrigger aria-label={t("run.gallery.compareSlotAria", { slot })}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {orderedAll.map((candidate, idx) => (
                      <SelectItem
                        key={`${candidate.nodeId}:${candidate.position}`}
                        value={String(idx)}
                      >
                        [{t(outputStageMessageKey(candidate.stage))}] {candidate.filename}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {item?.assetSha256 ? (
                <div className="runs-compare-pane__media">
                  <SafeImage
                    src={mediaUrl("blob", item.assetSha256)}
                    alt={`${t(outputStageMessageKey(item.stage))} · ${item.filename}`}
                    safety={item.safety}
                    allowReveal
                    onClick={() => openZoom(item)}
                    className="runs-compare-pane__img"
                  />
                  <div className="runs-output-caption px-2 pb-1">
                    <span className="truncate font-mono text-[11px]">{item.filename}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => onSendToVision(item.assetSha256!)}
                    >
                      <Eye className="h-3 w-3" />
                      <span>{t("studio.sendToVision")}</span>
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="runs-empty-stage">
          {t("run.gallery.emptyStage", { stage: stageFilter })}
        </div>
      ) : (
        <div className="runs-gallery-layout">
          {hero?.assetSha256 ? (
            <figure className="runs-hero-figure">
              <div className="run-output-featured runs-hero-media">
                <SafeImage
                  src={mediaUrl("blob", hero.assetSha256)}
                  alt={`${t(outputStageMessageKey(hero.stage))} · ${hero.filename}`}
                  safety={hero.safety}
                  allowReveal
                  presentation="featured"
                  wrapperClassName="w-fit max-w-full"
                  onClick={() => openZoom(hero)}
                  className="run-output-featured__image runs-hero-img"
                />
                <div className="safe-media__top-right">
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t("run.gallery.zoomAria")}
                    onClick={() => openZoom(hero)}
                  >
                    <ZoomIn className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
              <figcaption className="runs-output-caption">
                <Badge variant={hero.stage === "final" ? "green" : "outline"}>
                  {t(outputStageMessageKey(hero.stage))}
                </Badge>
                <span className="font-mono text-xs">{hero.filename}</span>
                <span className="font-mono text-[10px] text-[var(--fg-muted)]">
                  {t("run.gallery.nodeBadge", { id: hero.nodeId })}
                </span>
                <Button size="sm" variant="ghost" onClick={() => onSendToVision(hero.assetSha256!)}>
                  <Eye className="h-3 w-3" />
                  <span>{t("studio.sendToVision")}</span>
                </Button>
              </figcaption>
            </figure>
          ) : null}

          {secondary.length > 0 ? (
            <div className="space-y-2">
              {hero ? (
                <h3 className="text-xs font-medium text-[var(--fg-secondary)]">
                  {t("prompts.otherOutputs")}
                </h3>
              ) : null}
              <div className="runs-secondary-grid">
                {secondary.map((item) => {
                  if (!item.assetSha256) return null;
                  const stageLabel = t(outputStageMessageKey(item.stage));
                  return (
                    <figure key={`${item.nodeId}:${item.position}`} className="runs-secondary-tile">
                      <div
                        role="button"
                        tabIndex={0}
                        aria-label={`${stageLabel} · ${item.filename}`}
                        onClick={() => openZoom(item)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            openZoom(item);
                          }
                        }}
                        className="runs-secondary-tile__btn"
                      >
                        <SafeImage
                          allowReveal
                          src={mediaUrl("thumb", item.assetSha256)}
                          alt={`${stageLabel} · ${item.filename}`}
                          safety={item.safety}
                          loading="lazy"
                          className="h-full w-full object-cover"
                        />
                      </div>
                      <figcaption className="runs-secondary-tile__caption">
                        <Badge variant="outline">{stageLabel}</Badge>
                        <span className="truncate font-mono text-[10px]" title={item.filename}>
                          {item.filename}
                        </span>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="ml-auto h-6 px-1.5"
                          aria-label={t("studio.sendToVision")}
                          title={t("studio.sendToVision")}
                          onClick={() => onSendToVision(item.assetSha256!)}
                        >
                          <Eye className="h-3 w-3" />
                        </Button>
                      </figcaption>
                    </figure>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      )}

      <ImageLightbox
        open={zoomItem !== null}
        onOpenChange={(open) => {
          if (!open) setZoomItem(null);
        }}
        src={zoomItem?.src ?? ""}
        alt={zoomItem?.title ?? t("studio.sourceOutput")}
        title={zoomItem?.title ?? t("studio.sourceOutput")}
        sha256={zoomItem?.sha256}
        safety={zoomItem?.safety}
        actions={
          zoomItem?.sha256 ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                const target = zoomItem.sha256!;
                setZoomItem(null);
                onSendToVision(target);
              }}
            >
              <Eye className="h-3.5 w-3.5" />
              <span>{t("studio.sendToVision")}</span>
            </Button>
          ) : null
        }
      />
    </section>
  );
}
