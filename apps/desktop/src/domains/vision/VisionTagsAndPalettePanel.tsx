import { useMemo, useState } from "react";
import type {
  AssetPalette,
  AssetTagScore,
  AssetUserTag,
  CharacterColor,
} from "@comfy-workbench/protocol";
import { Check, Copy, Loader2, Palette, Plus, RefreshCw, RotateCcw, Sparkles, X } from "lucide-react";
import { useOpQuery } from "../../infra/query";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, Card, Input, SearchInput, Slider, Switch } from "../../ui";
import { TAG_CATEGORY_ORDER, mergeHydratedTags, parseRelativeLuminance, splitTagList, tx } from "./visionTypes";

interface VisionTagsAndPalettePanelProps {
  readonly sha256: string;
  readonly autoTags: readonly AssetTagScore[];
  readonly userTags: readonly AssetUserTag[];
  readonly effectiveTags: readonly string[];
  readonly palettes: readonly AssetPalette[];
  readonly characterColors: readonly CharacterColor[];
  readonly hasMask: boolean;
  readonly maskThreshold: number;
  readonly busy: boolean;
  readonly onAnalyze: () => Promise<void>;
  readonly onUpdateUserTags: (payload: {
    add?: readonly string[];
    remove?: readonly string[];
    clear?: readonly string[];
  }) => Promise<void>;
  readonly onRecomputePalette: (payload: {
    maskThreshold: number;
    colorCount: number;
    useSubjectMask: boolean;
  }) => Promise<void>;
  readonly onExtractCharacterColors: () => Promise<void>;
  readonly onCopyText: (value: string, label: string) => void;
}

export function VisionTagsAndPalettePanel({
  sha256,
  autoTags,
  userTags,
  effectiveTags,
  palettes,
  characterColors,
  hasMask,
  maskThreshold,
  busy,
  onAnalyze,
  onUpdateUserTags,
  onRecomputePalette,
  onExtractCharacterColors,
  onCopyText,
}: VisionTagsAndPalettePanelProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const [scoreFloor, setScoreFloor] = useState(0.26);
  const [activeCategory, setActiveCategory] = useState("all");
  const [tagSearch, setTagSearch] = useState("");
  const [hideMeta, setHideMeta] = useState(true);
  const [newTagText, setNewTagText] = useState("");
  const [colorCount, setColorCount] = useState(6);
  const [useSubjectMask, setUseSubjectMask] = useState(true);

  const lookupCandidates = useMemo(() => {
    const names = new Set<string>();
    for (const item of autoTags) {
      if (names.size >= 160) break;
      names.add(item.tag);
    }
    for (const item of userTags) {
      if (names.size >= 200) break;
      names.add(item.tag);
    }
    return [...names];
  }, [autoTags, userTags]);

  const lookupQuery = useOpQuery(
    "dictionary.lookup",
    { tags: lookupCandidates },
    { enabled: Boolean(sha256) && lookupCandidates.length > 0, staleTime: 60_000 },
  );

  const hydratedTags = useMemo(
    () =>
      mergeHydratedTags(
        autoTags,
        userTags,
        effectiveTags,
        lookupQuery.data?.entries ?? {},
      ),
    [autoTags, effectiveTags, lookupQuery.data?.entries, userTags],
  );

  const availableCategories = useMemo(() => {
    const present = new Set(hydratedTags.map((item) => item.category));
    const ordered = TAG_CATEGORY_ORDER.filter((cat) => present.has(cat));
    const extras = [...present].filter((cat) => !TAG_CATEGORY_ORDER.includes(cat));
    return ["all", ...ordered, ...extras];
  }, [hydratedTags]);

  const visibleTags = useMemo(() => {
    const needle = tagSearch.trim().toLowerCase();
    return hydratedTags.filter((item) => {
      if (item.userState !== "added" && item.score < scoreFloor) {
        return false;
      }
      if (hideMeta && activeCategory === "all" && (item.category === "meta" || item.category === "rating")) {
        return false;
      }
      if (activeCategory !== "all" && item.category !== activeCategory) {
        return false;
      }
      if (needle) {
        const hitEn = item.tag.toLowerCase().includes(needle);
        const hitZh = item.zh?.toLowerCase().includes(needle) ?? false;
        if (!hitEn && !hitZh) {
          return false;
        }
      }
      return true;
    });
  }, [activeCategory, hideMeta, hydratedTags, scoreFloor, tagSearch]);

  const primaryPalette = useMemo(
    () =>
      (useSubjectMask ? palettes.find((p) => p.isSubject) : palettes.find((p) => !p.isSubject)) ??
      palettes[0],
    [palettes, useSubjectMask],
  );

  const handleAddCustomTags = async () => {
    const parsed = splitTagList(newTagText);
    if (parsed.length === 0) {
      return;
    }
    await onUpdateUserTags({ add: parsed });
    setNewTagText("");
  };

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Palette className="h-4 w-4 text-[var(--fg-secondary)]" />
              <h3 className="text-xs font-semibold">{t("vision.results.paletteTitle")}</h3>
              {primaryPalette ? (
                <Badge variant={primaryPalette.isSubject ? "blue" : "outline"}>
                  {primaryPalette.isSubject
                    ? t("vision.results.subjectCoverage", { pct: Math.round(primaryPalette.coverage * 100) })
                    : t("vision.results.fullImageSample")}
                </Badge>
              ) : null}
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || !sha256}
              onClick={() =>
                void onRecomputePalette({
                  maskThreshold,
                  colorCount,
                  useSubjectMask: useSubjectMask && hasMask,
                })
              }
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              <span>{t("vision.inspector.repaletteOnly")}</span>
            </Button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-[var(--fg-secondary)]">
            <div className="flex items-center gap-2">
              <span>{t("vision.inspector.colorCount")}</span>
              <div className="w-24">
                <Slider
                  value={colorCount}
                  min={3}
                  max={10}
                  step={1}
                  aria-label={t("vision.inspector.colorCount")}
                  onValueChange={setColorCount}
                />
              </div>
              <span className="font-mono">{colorCount}</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span>{tx(locale, "仅采样主体蒙版", "Subject Mask Only")}</span>
              <Switch
                checked={useSubjectMask}
                disabled={!hasMask}
                aria-label="Sample subject mask only"
                onCheckedChange={setUseSubjectMask}
              />
            </div>
          </div>
          {primaryPalette ? (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <button
                  type="button"
                  onClick={() => onCopyText(primaryPalette.selectedAverageHex, primaryPalette.selectedAverageHex)}
                  className="inline-flex items-center gap-1.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2 py-0.5 font-mono hover:border-[var(--border-strong)]"
                >
                  <span
                    className="h-2.5 w-2.5 rounded-full border border-black/20"
                    style={{ backgroundColor: primaryPalette.selectedAverageHex }}
                  />
                  <span>Avg {primaryPalette.selectedAverageHex}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onCopyText(primaryPalette.averageHex, primaryPalette.averageHex)}
                  className="inline-flex items-center gap-1.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2 py-0.5 font-mono text-[var(--fg-secondary)] hover:border-[var(--border-strong)]"
                >
                  <span
                    className="h-2.5 w-2.5 rounded-full border border-black/20"
                    style={{ backgroundColor: primaryPalette.averageHex }}
                  />
                  <span>Global {primaryPalette.averageHex}</span>
                </button>
              </div>
              <div className="vision-swatch-grid">
                {primaryPalette.swatches.map((swatch, idx) => {
                  const lightText = parseRelativeLuminance(swatch.hex) < 0.48;
                  return (
                    <button
                      key={`${swatch.hex}-${idx}`}
                      type="button"
                      className="vision-swatch-btn"
                      onClick={() => onCopyText(swatch.hex, swatch.hex)}
                    >
                      <div
                        className="vision-swatch-btn__color"
                        style={{
                          backgroundColor: swatch.hex,
                          color: lightText ? "#ffffff" : "#111113",
                        }}
                      >
                        <span>Oklab</span>
                        <span>{Math.round(swatch.ratio * 100)}%</span>
                      </div>
                      <div className="vision-swatch-btn__meta">
                        <span>{swatch.hex}</span>
                        <Copy className="h-3 w-3 text-[var(--fg-muted)]" />
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between rounded-md border border-dashed border-[var(--border-hairline)] p-3 text-xs text-[var(--fg-muted)]">
              <span>{t("vision.results.noPalette")}</span>
              <Button size="sm" variant="primary" disabled={busy || !sha256} onClick={() => void onAnalyze()}>
                <Sparkles className="h-3.5 w-3.5" />
                <span>{t("vision.results.analyzeNow")}</span>
              </Button>
            </div>
          )}
        </Card>
        <Card className="p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Palette className="h-4 w-4 text-[var(--fg-secondary)]" />
              <h3 className="text-xs font-semibold">{t("vision.results.characterColorsTitle")}</h3>
              {characterColors.length > 0 ? (
                <Badge variant="outline">{characterColors.length}</Badge>
              ) : null}
            </div>
            <Button
              size="sm"
              variant={characterColors.length > 0 ? "secondary" : "primary"}
              disabled={busy || !sha256}
              onClick={() => void onExtractCharacterColors()}
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              <span>{t("vision.results.extractCharacterColors")}</span>
            </Button>
          </div>
          {characterColors.length > 0 ? (
            <div className="vision-swatch-grid">
              {characterColors.map((entry, idx) => {
                const lightText = parseRelativeLuminance(entry.hex) < 0.48;
                return (
                  <button
                    key={`${entry.role}-${entry.hex}-${idx}`}
                    type="button"
                    className="vision-swatch-btn"
                    onClick={() => onCopyText(entry.hex, `${entry.role}: ${entry.hex}`)}
                  >
                    <div
                      className="vision-swatch-btn__color"
                      style={{
                        backgroundColor: entry.hex,
                        color: lightText ? "#ffffff" : "#111113",
                      }}
                    >
                      <span>{entry.role}</span>
                      <span>{Math.round(entry.ratio * 100)}%</span>
                    </div>
                    <div className="vision-swatch-btn__meta">
                      <span>{entry.hex}</span>
                      <Copy className="h-3 w-3 text-[var(--fg-muted)]" />
                    </div>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="rounded-md border border-dashed border-[var(--border-hairline)] p-4 text-xs text-[var(--fg-muted)]">
              {t("vision.results.noCharacterColors")}
            </div>
          )}
        </Card>
      </div>
      <Card className="p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-semibold">{t("vision.results.tagsTitle")}</h3>
            <Badge variant="outline">{visibleTags.length}</Badge>
            {userTags.length > 0 ? (
              <Badge variant="green">
                {tx(locale, `人工修订 ${userTags.length}`, `${userTags.length} curated`)}
              </Badge>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">
              <span>{t("vision.inspector.tagThreshold")}</span>
              <div className="w-24">
                <Slider
                  value={scoreFloor}
                  min={0.05}
                  max={0.85}
                  step={0.02}
                  aria-label={t("vision.inspector.tagThreshold")}
                  onValueChange={setScoreFloor}
                />
              </div>
              <span className="font-mono text-[11px]">{scoreFloor.toFixed(2)}</span>
            </div>
            <Button
              size="sm"
              variant={hideMeta ? "secondary" : "outline"}
              onClick={() => setHideMeta((v) => !v)}
            >
              <span>{t("vision.results.hideMeta")}</span>
            </Button>
            {userTags.length > 0 ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void onUpdateUserTags({ clear: userTags.map((ut) => ut.tag) })}
              >
                <RotateCcw className="h-3 w-3" />
                <span>{tx(locale, "重置人工标签", "Clear Overrides")}</span>
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="secondary"
              disabled={visibleTags.length === 0}
              onClick={() => {
                const promptText = visibleTags
                  .filter((item) => item.userState !== "removed")
                  .map((item) => item.tag.replaceAll("_", " "))
                  .join(", ");
                onCopyText(promptText, tx(locale, "全部有效标签", "effective tags"));
              }}
            >
              <Copy className="h-3 w-3" />
              <span>{t("vision.results.copyAll")}</span>
            </Button>
          </div>
        </div>
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <SearchInput
            value={tagSearch}
            onValueChange={setTagSearch}
            placeholder={t("vision.results.filterPlaceholder")}
            aria-label={t("vision.results.filterPlaceholder")}
          />
          <div className="flex items-center gap-1.5">
            <Input
              value={newTagText}
              onChange={(e) => setNewTagText(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleAddCustomTags();
                }
              }}
              placeholder={tx(locale, "添加自定义用户标签 (如 1girl, masterpiece)…", "Add user tags (comma-separated)…")}
              aria-label="Add user tags"
            />
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !sha256 || !newTagText.trim()}
              onClick={() => void handleAddCustomTags()}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("common.add")}</span>
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap gap-1">
          {availableCategories.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setActiveCategory(cat)}
              className={`rounded-full border px-2.5 py-0.5 text-[11px] cursor-pointer ${
                activeCategory === cat
                  ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                  : "border-[var(--border-hairline)] text-[var(--fg-secondary)]"
              }`}
            >
              {cat}
            </button>
          ))}
        </div>
        {visibleTags.length === 0 ? (
          <div className="py-6 text-center text-xs text-[var(--fg-muted)]">
            {hydratedTags.length > 0 ? t("vision.results.noMatchingTags") : t("vision.results.noTagsYet")}
          </div>
        ) : (
          <div className="vision-tag-cloud">
            {visibleTags.map((item) => (
              <div
                key={`${item.category}-${item.tag}`}
                className="vision-tag-pill"
                data-state={item.userState}
                data-redacted={item.redacted}
              >
                <button
                  type="button"
                  onClick={() => onCopyText(item.tag.replaceAll("_", " "), item.tag)}
                  className="inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <span className="font-medium">{item.tag}</span>
                  {item.zh ? <span className="text-[var(--fg-secondary)]">{item.zh}</span> : null}
                  {item.category !== "user" ? (
                    <span className="font-mono text-[10px] text-[var(--fg-muted)]">
                      {item.score.toFixed(2)}
                    </span>
                  ) : null}
                </button>
                {item.userState === "removed" ? (
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Restore tag ${item.tag}`}
                    title={tx(locale, "恢复该标签", "Restore tag")}
                    onClick={() => void onUpdateUserTags({ clear: [item.tag] })}
                    className="text-[var(--geist-green)] hover:opacity-80 cursor-pointer"
                  >
                    <Check className="h-3 w-3" />
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Remove tag ${item.tag}`}
                    title={tx(locale, "在有效标签中屏蔽", "Suppress tag")}
                    onClick={() =>
                      void onUpdateUserTags(
                        item.userState === "added" ? { clear: [item.tag] } : { remove: [item.tag] },
                      )
                    }
                    className="text-[var(--fg-muted)] hover:text-[var(--geist-red)] cursor-pointer"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
