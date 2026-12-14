import { useMemo, useState } from "react";
import { Columns2, LayoutGrid, Maximize2 } from "lucide-react";
import type { RunOutputItem } from "@comfy-workbench/protocol";
import { mediaUrl } from "../../../infra/ipc";
import {
  Badge, Button, Dialog, DialogContent, DialogHeader, DialogTitle, SafeImage, SegmentedControl, Select,
  SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "../../../ui";
import {
  classifyOutputStageBucket, filterOutputsByStage, sortRunOutputs, useRunsText, type OutputStageFilter,
} from "../model/runModels";

export interface RunOutputCompareGalleryProps {
  readonly outputs: readonly RunOutputItem[];
  readonly livePreviewSha?: string;
  readonly stageFilter: OutputStageFilter;
  readonly onChangeStageFilter: (next: OutputStageFilter) => void;
}

export function RunOutputCompareGallery({
  outputs,
  livePreviewSha,
  stageFilter,
  onChangeStageFilter,
}: RunOutputCompareGalleryProps): React.JSX.Element | null {
  const { tr } = useRunsText();
  const [layoutMode, setLayoutMode] = useState<"gallery" | "compare">("gallery");
  const [leftIdx, setLeftIdx] = useState("0");
  const [rightIdx, setRightIdx] = useState("1");
  const [zoomItem, setZoomItem] = useState<{ src: string; title: string } | null>(null);
  const orderedAll = useMemo(() => sortRunOutputs(outputs).filter((o) => Boolean(o.assetSha256)), [outputs]);
  const filtered = useMemo(() => filterOutputsByStage(orderedAll, stageFilter), [orderedAll, stageFilter]);
  const stageCounts = useMemo(() => {
    const counts = { final: 0, hires: 0, base: 0 };
    for (const item of orderedAll) {
      const bucket = classifyOutputStageBucket(item.stage);
      counts[bucket] += 1;
    }
    return counts;
  }, [orderedAll]);
  if (orderedAll.length === 0 && !livePreviewSha) return null;
  const stageOptions: ReadonlyArray<{ readonly value: OutputStageFilter; readonly label: string }> = [
    { value: "all", label: `All (${orderedAll.length})` },
    { value: "final", label: `${tr("prompts.output.final", "Final")} (${stageCounts.final})` },
    { value: "hires", label: `${tr("prompts.output.refined", "Hires")} (${stageCounts.hires})` },
    { value: "base", label: `${tr("prompts.output.base", "Base")} (${stageCounts.base})` },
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
          aria-label="Output stage filter"
        />
        {orderedAll.length >= 2 ? (
          <div className="runs-gallery-card__mode">
            <Button
              size="sm"
              variant={layoutMode === "gallery" ? "secondary" : "ghost"}
              onClick={() => setLayoutMode("gallery")}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
              <span>Gallery</span>
            </Button>
            <Button
              size="sm"
              variant={layoutMode === "compare" ? "secondary" : "ghost"}
              onClick={() => setLayoutMode("compare")}
            >
              <Columns2 className="h-3.5 w-3.5" />
              <span>Side-by-Side</span>
            </Button>
          </div>
        ) : null}
      </div>
      {orderedAll.length === 0 && livePreviewSha ? (
        <div className="runs-live-preview-box">
          <SafeImage
            src={mediaUrl("blob", livePreviewSha)}
            alt="Live sampling preview"
            className="runs-hero-img"
          />
          <Badge variant="blue">Live Sampling Preview</Badge>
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
                  <SelectTrigger aria-label={`Compare slot ${slot}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {orderedAll.map((candidate, idx) => (
                      <SelectItem key={`${candidate.nodeId}:${candidate.position}`} value={String(idx)}>
                        [{candidate.stage}] {candidate.filename}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {item?.assetSha256 ? (
                <div className="runs-compare-pane__media">
                  <SafeImage
                    src={mediaUrl("blob", item.assetSha256)}
                    alt={`${item.stage} · ${item.filename}`}
                    safety={item.safety}
                    onClick={() =>
                      setZoomItem({
                        src: mediaUrl("blob", item.assetSha256!),
                        title: `[${item.stage}] ${item.filename}`,
                      })
                    }
                    className="runs-compare-pane__img"
                  />
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="runs-empty-stage">No outputs recorded for stage "{stageFilter}".</div>
      ) : (
        <div className="runs-gallery-layout">
          {hero?.assetSha256 ? (
            <figure className="runs-hero-figure">
              <div className="runs-hero-media">
                <SafeImage
                  src={mediaUrl("blob", hero.assetSha256)}
                  alt={`${hero.stage} · ${hero.filename}`}
                  safety={hero.safety}
                  onClick={() =>
                    setZoomItem({
                      src: mediaUrl("blob", hero.assetSha256!),
                      title: `[${hero.stage}] ${hero.filename}`,
                    })
                  }
                  className="runs-hero-img"
                />
                <button
                  type="button"
                  aria-label="Zoom output"
                  onClick={() =>
                    setZoomItem({
                      src: mediaUrl("blob", hero.assetSha256!),
                      title: `[${hero.stage}] ${hero.filename}`,
                    })
                  }
                  className="runs-zoom-btn"
                >
                  <Maximize2 className="h-3.5 w-3.5" />
                </button>
              </div>
              <figcaption className="runs-output-caption">
                <Badge variant={hero.stage === "final" ? "green" : "outline"}>{hero.stage}</Badge>
                <span className="font-mono text-xs">{hero.filename}</span>
                <span className="font-mono text-[10px] text-[var(--fg-muted)]">Node #{hero.nodeId}</span>
              </figcaption>
            </figure>
          ) : null}
          {secondary.length > 0 ? (
            <div className="runs-secondary-grid">
              {secondary.map((item) => {
                if (!item.assetSha256) return null;
                return (
                  <figure key={`${item.nodeId}:${item.position}`} className="runs-secondary-tile">
                    <button
                      type="button"
                      onClick={() =>
                        setZoomItem({
                          src: mediaUrl("blob", item.assetSha256!),
                          title: `[${item.stage}] ${item.filename}`,
                        })
                      }
                      className="runs-secondary-tile__btn"
                    >
                      <SafeImage allowReveal={false}
                        src={mediaUrl("thumb", item.assetSha256)}
                        alt={`${item.stage} · ${item.filename}`}
                        safety={item.safety}
                        loading="lazy"
                        className="h-full w-full object-cover"
                      />
                    </button>
                    <figcaption className="runs-secondary-tile__caption">
                      <Badge variant="outline">{item.stage}</Badge>
                      <span className="truncate font-mono text-[10px]">{item.filename}</span>
                    </figcaption>
                  </figure>
                );
              })}
            </div>
          ) : null}
        </div>
      )}
      <Dialog
        open={zoomItem !== null}
        onOpenChange={(open) => {
          if (!open) setZoomItem(null);
        }}
      >
        <DialogContent className="runs-lightbox">
          <DialogHeader>
            <DialogTitle>{zoomItem?.title ?? "Output"}</DialogTitle>
          </DialogHeader>
          {zoomItem ? (
            <div className="runs-lightbox__body">
              <SafeImage
                src={zoomItem.src}
                alt={zoomItem.title}
                className="max-h-[78dvh] w-auto rounded-lg object-contain"
              />
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}
