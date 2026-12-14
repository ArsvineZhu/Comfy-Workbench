import { useState } from "react";
import type {
  LoraProjectItemView,
  QuickTagGroup,
  WatermarkRect,
} from "@comfy-workbench/protocol";
import { ArrowLeft, ArrowRight, Ban, CheckCircle2, Plus, Save, ScanSearch, X } from "lucide-react";
import { callOp, mediaUrl } from "../../infra/ipc";
import { useI18n } from "../../infra/i18n";
import { useOpQuery } from "../../infra/query";
import { Badge, Button, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, Input, SafeImage } from "../../ui";
import { DEFAULT_QUICK_TAG_GROUPS, itemDisplayCaption, splitCaptionTags, tx } from "./loraTypes";

interface LoraCaptionModalProps {
  readonly open: boolean;
  readonly projectName: string;
  readonly item: LoraProjectItemView | null;
  readonly itemIndex: number;
  readonly totalCount: number;
  readonly quickTagGroups: readonly QuickTagGroup[];
  readonly busy: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onNavigate: (delta: -1 | 1) => void;
  readonly onSaveItem: (payload: {
    sha256: string;
    groupFolder: string;
    captionOverride: string;
    excluded: boolean;
    maskRects: readonly WatermarkRect[];
  }) => Promise<void>;
}

interface CaptionItemDraft {
  readonly sha256: string;
  readonly captionText: string;
  readonly folderText: string;
  readonly excluded: boolean;
  readonly maskRects: readonly WatermarkRect[];
  readonly tagSearch: string;
}

function buildCaptionDraft(item: LoraProjectItemView): CaptionItemDraft {
  return {
    sha256: item.sha256,
    captionText: itemDisplayCaption(item),
    folderText: item.groupFolder || "default",
    excluded: item.excluded,
    maskRects: [...(item.maskRects ?? [])],
    tagSearch: "",
  };
}

export function LoraCaptionModal({
  open,
  projectName,
  item,
  itemIndex,
  totalCount,
  quickTagGroups,
  busy,
  onOpenChange,
  onNavigate,
  onSaveItem,
}: LoraCaptionModalProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const [editedDraft, setEditedDraft] = useState<CaptionItemDraft | null>(null);
  const [boxCoord, setBoxCoord] = useState({ x: 75, y: 80, w: 20, h: 15 });
  const [detectingWm, setDetectingWm] = useState(false);

  const draft =
    item
      ? editedDraft?.sha256 === item.sha256
        ? editedDraft
        : buildCaptionDraft(item)
      : null;

  const patchDraft = (patch: Partial<Omit<CaptionItemDraft, "sha256">>) => {
    if (!draft) return;
    setEditedDraft({ ...draft, ...patch });
  };

  const tagSearch = draft?.tagSearch ?? "";
  const dictSearchQuery = useOpQuery(
    "dictionary.search",
    { query: tagSearch.trim(), limit: 8 },
    { enabled: open && tagSearch.trim().length >= 2 },
  );

  if (!item || !draft) {
    return <Dialog open={false} onOpenChange={onOpenChange}><span /></Dialog>;
  }

  const currentTags = splitCaptionTags(draft.captionText);
  const currentLower = new Set(currentTags.map((tok) => tok.toLowerCase()));
  const groups = quickTagGroups.length > 0 ? quickTagGroups : DEFAULT_QUICK_TAG_GROUPS;

  const toggleCaptionTag = (tag: string) => {
    const clean = tag.trim();
    if (!clean) return;
    const low = clean.toLowerCase();
    const next = currentLower.has(low)
      ? currentTags.filter((tok) => tok.toLowerCase() !== low)
      : [...currentTags, clean];
    patchDraft({ captionText: next.join(", ") });
  };

  const handleDetectWatermark = async () => {
    setDetectingWm(true);
    try {
      const detected = await callOp("vision.watermarks.detect", {
        sha256: item.sha256,
        preferGpu: true,
      });
      patchDraft({ maskRects: [...draft.maskRects, ...detected.candidates].slice(0, 32) });
    } finally {
      setDetectingWm(false);
    }
  };

  const handleAddCoordBox = () => {
    const { x, y, w, h } = boxCoord;
    if (w <= 0 || h <= 0 || x < 0 || y < 0 || x + w > 100 || y + h > 100) return;
    patchDraft({
      maskRects: [
        ...draft.maskRects,
        {
          x: Number((x / 100).toFixed(4)),
          y: Number((y / 100).toFixed(4)),
          w: Number((w / 100).toFixed(4)),
          h: Number((h / 100).toFixed(4)),
        },
      ],
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl space-y-3">
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <DialogTitle className="flex items-center gap-2 text-sm">
              <span>{projectName}</span>
              <Badge variant="outline">
                {itemIndex + 1} / {Math.max(1, totalCount)}
              </Badge>
              <code className="font-mono text-xs text-[var(--fg-muted)]">
                {item.sha256.slice(0, 12)}
              </code>
            </DialogTitle>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                disabled={itemIndex <= 0}
                onClick={() => onNavigate(-1)}
              >
                <ArrowLeft className="h-3.5 w-3.5" />
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={itemIndex < 0 || itemIndex >= totalCount - 1}
                onClick={() => onNavigate(1)}
              >
                <ArrowRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </DialogHeader>
        <div className="grid gap-4 md:grid-cols-[240px_minmax(0,1fr)] text-xs">
          <div className="space-y-2">
            <div className="relative overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-stage)]">
              <SafeImage
                src={mediaUrl("blob", item.sha256)}
                alt={item.sha256}
                className="max-h-60 w-full object-contain"
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <Input
                value={draft.folderText}
                onChange={(e) => patchDraft({ folderText: e.currentTarget.value })}
                aria-label="Item group folder"
                className="font-mono"
              />
              <Button
                size="sm"
                variant={draft.excluded ? "secondary" : "outline"}
                onClick={() => patchDraft({ excluded: !draft.excluded })}
              >
                {draft.excluded ? <CheckCircle2 className="h-3.5 w-3.5" /> : <Ban className="h-3.5 w-3.5" />}
                <span>{draft.excluded ? tx(locale, "已排除", "Excluded") : tx(locale, "训练启用", "Active")}</span>
              </Button>
            </div>
            <div className="space-y-1.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold">
                  RGBA Masks ({draft.maskRects.length})
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={detectingWm || busy}
                  onClick={() => void handleDetectWatermark()}
                >
                  <ScanSearch className="h-3 w-3" />
                  <span>{tx(locale, "自动框选", "Detect")}</span>
                </Button>
              </div>
              <div className="grid grid-cols-5 gap-1">
                {(["x", "y", "w", "h"] as const).map((k) => (
                  <Input
                    key={k}
                    type="number"
                    value={boxCoord[k]}
                    aria-label={`Mask ${k} percent`}
                    onChange={(e) =>
                      setBoxCoord((prev) => ({ ...prev, [k]: Number(e.currentTarget.value) }))
                    }
                    className="px-1 font-mono text-[11px]"
                  />
                ))}
                <Button size="sm" variant="outline" onClick={handleAddCoordBox}>
                  <Plus className="h-3 w-3" />
                </Button>
              </div>
              {draft.maskRects.length > 0 ? (
                <div className="flex flex-wrap gap-1 pt-1">
                  {draft.maskRects.map((r, i) => (
                    <button
                      key={`${i}-${r.x}-${r.y}`}
                      type="button"
                      onClick={() => patchDraft({ maskRects: draft.maskRects.filter((_, idx) => idx !== i) })}
                      className="inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px]"
                    >
                      <span>#{i + 1}</span>
                      <X className="h-2.5 w-2.5" />
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
          <div className="space-y-2.5">
            <label className="block space-y-1">
              <span className="font-semibold text-[var(--fg-secondary)]">
                {tx(locale, "样本训练标注 (Caption Override)", "Training Caption Override")}
              </span>
              <textarea
                rows={4}
                value={draft.captionText}
                onChange={(e) => patchDraft({ captionText: e.currentTarget.value })}
                aria-label="Sample caption override"
                className="ui-input w-full p-2 font-mono text-xs"
              />
            </label>
            <div className="space-y-1">
              <Input
                value={draft.tagSearch}
                onChange={(e) => patchDraft({ tagSearch: e.currentTarget.value })}
                placeholder={tx(locale, "检索 Danbooru 双语词库补全标签…", "Search bilingual tag dictionary…")}
                aria-label="Dictionary autocomplete"
              />
              {(dictSearchQuery.data?.items ?? []).length > 0 ? (
                <div className="flex flex-wrap gap-1 pt-1">
                  {(dictSearchQuery.data?.items ?? []).map((entry) => (
                    <button
                      key={entry.tag}
                      type="button"
                      onClick={() => toggleCaptionTag(entry.tag)}
                      className="rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2 py-0.5 text-[11px] hover:border-[var(--geist-blue)] cursor-pointer"
                    >
                      +{entry.tag} {entry.zh ? `(${entry.zh})` : ""}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            <div className="space-y-1.5">
              {groups.map((grp) => (
                <div key={grp.name} className="flex flex-wrap items-center gap-1">
                  <span className="font-semibold text-[var(--fg-secondary)]">{grp.name}:</span>
                  {grp.tags.map((tag) => {
                    const active = currentLower.has(tag.toLowerCase());
                    return (
                      <button
                        key={`${grp.name}-${tag}`}
                        type="button"
                        onClick={() => toggleCaptionTag(tag)}
                        className={`rounded border px-2 py-0.5 text-[11px] cursor-pointer ${
                          active
                            ? "border-[var(--geist-green)] bg-[var(--geist-green-soft)] text-[var(--geist-green)]"
                            : "border-[var(--border-hairline)] bg-[var(--bg-app)]"
                        }`}
                      >
                        {tag}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
        <DialogFooter className="flex justify-end gap-2">
          <Button size="sm" variant="outline" onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() =>
              void onSaveItem({
                sha256: item.sha256,
                groupFolder: draft.folderText.trim() || "default",
                captionOverride: draft.captionText.trim(),
                excluded: draft.excluded,
                maskRects: draft.maskRects,
              })
            }
          >
            <Save className="h-3.5 w-3.5" />
            <span>{tx(locale, "保存标注与遮罩", "Save Caption & Masks")}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
