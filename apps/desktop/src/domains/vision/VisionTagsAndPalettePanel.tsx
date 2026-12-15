import { useMemo, useState } from "react";
import {
  ArrowUpRight,
  Copy,
  Palette,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Tags,
  UserSquare2,
  X,
} from "lucide-react";
import type {
  AssetPalette,
  AssetTagScore,
  AssetUserTag,
  CharacterColor,
} from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import { useOpQuery } from "../../infra/query";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  SearchInput,
  TagChip,
} from "../../ui";
import {
  TAG_CATEGORY_ORDER,
  mergeHydratedTags,
  parseRelativeLuminance,
  splitTagList,
} from "./visionTypes";

export interface VisionTagsAndPalettePanelProps {
  readonly section: "tags" | "colors";
  readonly autoTags: readonly AssetTagScore[];
  readonly userTags: readonly AssetUserTag[];
  readonly effectiveTags: readonly string[];
  readonly palettes: readonly AssetPalette[];
  readonly characterColors: readonly CharacterColor[];
  readonly hasMask: boolean;
  readonly maskThreshold: number;
  readonly tagThreshold: number;
  readonly hideMeta: boolean;
  readonly colorCount: number;
  readonly useSubjectMask: boolean;
  readonly redactNsfwTags: boolean;
  readonly busy: boolean;
  readonly onAnalyzeNow: () => Promise<void>;
  readonly onSendToStudio: (tags: string[]) => void;
  readonly onRecomputePalette: (
    maskThreshold: number,
    colorCount: number,
    useSubjectMask: boolean,
  ) => Promise<void>;
  readonly onExtractCharacterColors: () => Promise<void>;
  readonly onUpdateTags: (
    addTags: string[],
    removeTags: string[],
    clearTags: string[],
  ) => Promise<void>;
  readonly onCopyText: (value: string, label?: string) => Promise<void>;
}

export function VisionTagsAndPalettePanel({
  section,
  autoTags,
  userTags,
  effectiveTags,
  palettes,
  characterColors,
  hasMask,
  maskThreshold,
  tagThreshold,
  hideMeta,
  colorCount,
  useSubjectMask,
  redactNsfwTags,
  busy,
  onAnalyzeNow,
  onSendToStudio,
  onRecomputePalette,
  onExtractCharacterColors,
  onUpdateTags,
  onCopyText,
}: VisionTagsAndPalettePanelProps) {
  const { t } = useI18n();
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [newTagText, setNewTagText] = useState("");

  const lookupKeys = useMemo(() => {
    const names = new Set<string>();
    for (const item of autoTags) names.add(item.tag);
    for (const item of userTags) names.add(item.tag);
    for (const tag of effectiveTags) names.add(tag);
    return [...names].slice(0, 250);
  }, [autoTags, effectiveTags, userTags]);

  const dictQuery = useOpQuery(
    "dictionary.lookup",
    { tags: lookupKeys },
    { enabled: lookupKeys.length > 0 },
  );

  const hydratedTags = useMemo(
    () => mergeHydratedTags(autoTags, userTags, effectiveTags, dictQuery.data?.entries ?? {}),
    [autoTags, dictQuery.data?.entries, effectiveTags, userTags],
  );

  const filteredTags = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return hydratedTags.filter((row) => {
      if (row.userState === "none" && row.score < tagThreshold) return false;
      if (hideMeta && (row.category === "meta" || row.category === "rating")) return false;
      if (categoryFilter !== "all" && row.category !== categoryFilter) return false;
      if (needle) {
        return (
          row.tag.toLowerCase().includes(needle) ||
          Boolean(row.zh && row.zh.toLowerCase().includes(needle))
        );
      }
      return true;
    });
  }, [categoryFilter, hideMeta, hydratedTags, searchQuery, tagThreshold]);

  const activeExportTags = useMemo(
    () =>
      filteredTags
        .filter((item) => item.effective && (!redactNsfwTags || !item.redacted))
        .map((item) => item.tag),
    [filteredTags, redactNsfwTags],
  );

  const activePalette =
    palettes.find((pal) => pal.isSubject === (hasMask && useSubjectMask)) ?? palettes[0] ?? null;

  const handleAddCustomTags = async () => {
    const parsed = splitTagList(newTagText);
    if (parsed.length === 0) return;
    await onUpdateTags(parsed, [], []);
    setNewTagText("");
  };

  if (section === "tags") {
    return (
      <Card>
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-xs">
              <Tags className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
              <span>{t("vision.results.tagsTitle")}</span>
              <Badge variant="outline">{activeExportTags.length}</Badge>
            </CardTitle>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                disabled={activeExportTags.length === 0}
                onClick={() =>
                  void onCopyText(
                    activeExportTags.join(", "),
                    t("vision.toast.copiedAllTags", { count: activeExportTags.length }),
                  )
                }
              >
                <Copy className="h-3.5 w-3.5" />
                <span>{t("vision.results.copyAll")}</span>
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={activeExportTags.length === 0}
                data-testid="vision-send-to-studio"
                onClick={() => onSendToStudio(activeExportTags)}
              >
                <ArrowUpRight className="h-3.5 w-3.5" />
                <span>{t("vision.sendToStudio")}</span>
              </Button>
              {userTags.length > 0 ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    void onUpdateTags(
                      [],
                      [],
                      userTags.map((ut) => ut.tag),
                    )
                  }
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>{t("common.reset")}</span>
                </Button>
              ) : null}
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <SearchInput
              value={searchQuery}
              onValueChange={setSearchQuery}
              placeholder={t("vision.results.filterPlaceholder")}
              aria-label={t("vision.results.filterPlaceholder")}
              className="min-w-[10rem] flex-1"
            />
            <div className="flex flex-1 items-center gap-2 min-w-[12rem]">
              <Input
                value={newTagText}
                onChange={(e) => setNewTagText(e.currentTarget.value)}
                placeholder={t("vision.userTagPlaceholder")}
                aria-label={t("vision.userTagPlaceholder")}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleAddCustomTags();
                  }
                }}
              />
              <Button
                size="sm"
                variant="secondary"
                disabled={busy || !newTagText.trim()}
                onClick={() => void handleAddCustomTags()}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t("common.add")}</span>
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap gap-1">
            {["all", ...TAG_CATEGORY_ORDER].map((cat) => (
              <Button
                key={cat}
                size="sm"
                variant={categoryFilter === cat ? "secondary" : "ghost"}
                onClick={() => setCategoryFilter(cat)}
              >
                <span>{cat === "all" ? t("vision.cat.all") : cat}</span>
              </Button>
            ))}
          </div>

          {hydratedTags.length === 0 ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-[var(--border-hairline)] p-3 text-xs text-[var(--fg-muted)]">
              <span>{t("vision.results.noTagsYet")}</span>
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                onClick={() => void onAnalyzeNow()}
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>{t("vision.results.analyzeNow")}</span>
              </Button>
            </div>
          ) : filteredTags.length === 0 ? (
            <p className="text-xs text-[var(--fg-muted)]">{t("vision.results.noMatchingTags")}</p>
          ) : (
            <div className="vision-tag-cloud">
              {filteredTags.map((row) => {
                const isRemoved = row.userState === "removed";
                return (
                  <TagChip
                    key={row.tag}
                    label={row.tag}
                    zh={row.zh}
                    meta={row.userState !== "added" ? `${Math.round(row.score * 100)}%` : undefined}
                    nsfw={row.redacted}
                    redacted={redactNsfwTags && row.redacted}
                    tone={row.userState === "added" ? "added" : "default"}
                    muted={isRemoved}
                    onLabelClick={() =>
                      void onCopyText(row.tag, t("vision.toast.copiedTag", { tag: row.tag }))
                    }
                    trailing={
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={isRemoved ? t("common.add") : t("vision.results.omitTagTip")}
                        className="text-[var(--fg-muted)] hover:text-[var(--fg-primary)]"
                        onClick={() =>
                          void onUpdateTags(
                            isRemoved ? [row.tag] : [],
                            isRemoved ? [] : [row.tag],
                            [],
                          )
                        }
                      >
                        {isRemoved ? <Plus className="h-3 w-3" /> : <X className="h-3 w-3" />}
                      </button>
                    }
                  />
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-xs">
            <Palette className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
            <span>{t("vision.results.paletteTitle")}</span>
            {activePalette ? (
              <Badge variant="outline">
                {activePalette.isSubject
                  ? t("vision.results.subjectCoverage", {
                      pct: Math.round(activePalette.coverage * 100),
                    })
                  : t("vision.results.fullImageSample")}
              </Badge>
            ) : null}
          </CardTitle>
          <div className="flex flex-wrap items-center gap-1.5">
            {activePalette ? (
              <button
                type="button"
                aria-label={activePalette.selectedAverageHex || activePalette.averageHex}
                className="inline-flex items-center gap-1.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2 py-1 font-mono text-[11px]"
                onClick={() =>
                  void onCopyText(
                    activePalette.selectedAverageHex || activePalette.averageHex,
                    t("vision.toast.copiedAvg"),
                  )
                }
              >
                <span
                  className="inline-block h-3 w-3 rounded-sm border border-[var(--border-hairline)]"
                  style={{
                    backgroundColor: activePalette.selectedAverageHex || activePalette.averageHex,
                  }}
                />
                <span>{activePalette.selectedAverageHex || activePalette.averageHex}</span>
              </button>
            ) : null}
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void onRecomputePalette(maskThreshold, colorCount, hasMask && useSubjectMask)
              }
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{t("vision.recomputePalette")}</span>
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="vision-palette__content space-y-3">
        {!activePalette || activePalette.swatches.length === 0 ? (
          <p className="text-xs text-[var(--fg-muted)]">{t("vision.results.noPalette")}</p>
        ) : (
          <div className="vision-palette__grid">
            {activePalette.swatches.map((swatch, idx) => {
              const darkText = parseRelativeLuminance(swatch.hex) > 0.56;
              return (
                <button
                  key={`${swatch.hex}-${idx}`}
                  type="button"
                  aria-label={swatch.hex}
                  className="vision-palette__swatch"
                  onClick={() =>
                    void onCopyText(swatch.hex, t("vision.toast.copiedHex", { hex: swatch.hex }))
                  }
                >
                  <span
                    className="vision-palette__color"
                    style={{
                      backgroundColor: swatch.hex,
                      color: darkText ? "#111827" : "#f9fafb",
                    }}
                  >
                    <span>{Math.round(swatch.ratio * 100)}%</span>
                    <Copy className="h-3 w-3 opacity-80" />
                  </span>
                  <span className="vision-palette__value">
                    <span>{swatch.hex}</span>
                    <span className="vision-palette__fraction">
                      {(swatch.ratio * 100).toFixed(1)}%
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        )}

        <div className="border-t border-[var(--border-hairline)] pt-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold">
              <UserSquare2 className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
              <span>{t("vision.results.characterColorsTitle")}</span>
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void onExtractCharacterColors()}
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>{t("vision.results.extractCharacterColors")}</span>
            </Button>
          </div>
          {characterColors.length === 0 ? (
            <p className="text-xs text-[var(--fg-muted)]">
              {t("vision.results.noCharacterColors")}
            </p>
          ) : (
            <div className="vision-palette__grid">
              {characterColors.map((item, idx) => {
                const darkText = parseRelativeLuminance(item.hex) > 0.56;
                return (
                  <button
                    key={`${item.role}-${item.hex}-${idx}`}
                    type="button"
                    aria-label={`${item.role} ${item.hex}`}
                    className="vision-palette__swatch"
                    onClick={() =>
                      void onCopyText(item.hex, t("vision.toast.copiedHex", { hex: item.hex }))
                    }
                  >
                    <span
                      className="vision-palette__color"
                      style={{
                        backgroundColor: item.hex,
                        color: darkText ? "#111827" : "#f9fafb",
                      }}
                    >
                      <span className="capitalize">{item.role}</span>
                      <span>{Math.round(item.ratio * 100)}%</span>
                    </span>
                    <span className="vision-palette__value">
                      <span>{item.hex}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
