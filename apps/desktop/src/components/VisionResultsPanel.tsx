import { useEffect, useMemo, useState } from "react";
import { ArrowUpRight, Copy, Eye, EyeOff, Filter, Loader2, Palette, RotateCcw, Search, Sparkles, X } from "lucide-react";
import type { HydratedAssetDetail, HydratedAssetTag } from "@/api/vision";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { InfoTip } from "@/components/ui/tooltip";
import { useShowTagTranslations } from "@/hooks/useTagTranslations";
import { type MessageKey, useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import "@/styles/components/VisionResultsPanel.css";

const CATEGORY_ORDER = ["character", "copyright", "artist", "style", "general", "meta", "rating"];
const CATEGORY_KEY_MAP: Record<string, MessageKey> = {
  all: "vision.cat.all",
  character: "vision.cat.character",
  copyright: "vision.cat.copyright",
  artist: "vision.cat.artist",
  style: "vision.cat.style",
  general: "vision.cat.general",
  meta: "vision.cat.meta",
  rating: "vision.cat.rating",
};

interface VisionResultsPanelProps {
  detail: HydratedAssetDetail | null;
  hasAsset: boolean;
  tagThreshold: number;
  analyzing: boolean;
  characterColors: string[] | null;
  extractingCharacterColors: boolean;
  characterColorsError: string;
  onExtractCharacterColors: () => void;
  onAnalyze: () => void;
  onCopy: (text: string, hint: string) => void;
  onSendToStudio?: (tags: string) => void;
}

function PaletteSwatches({ swatches, onCopy }: {
  swatches: readonly { hex: string; fraction?: number }[];
  onCopy: (hex: string) => void;
}) {
  return (
    <div className="vision-palette__grid">
      {swatches.map(({ hex, fraction }, index) => (
        <button key={`${hex}-${index}`} type="button" className="vision-palette__swatch" onClick={() => onCopy(hex)}>
          <div className="vision-palette__color" style={{ backgroundColor: hex }} />
          <div className="vision-palette__value tabular-mono">
            <span>{hex}</span>
            {fraction === undefined ? null : <span className="vision-palette__fraction">{Math.round(fraction * 100)}%</span>}
          </div>
        </button>
      ))}
    </div>
  );
}

export function VisionResultsPanel({
  detail,
  hasAsset,
  tagThreshold,
  analyzing,
  characterColors,
  extractingCharacterColors,
  characterColorsError,
  onExtractCharacterColors,
  onAnalyze,
  onCopy,
  onSendToStudio,
}: VisionResultsPanelProps) {
  const { t } = useI18n();
  const showZh = useShowTagTranslations();
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [tagQuery, setTagQuery] = useState("");
  const [showNsfw, setShowNsfw] = useState(false);
  const [excludeMeta, setExcludeMeta] = useState(true);
  const [omittedTags, setOmittedTags] = useState<string[]>([]);

  useEffect(() => {
    setOmittedTags([]);
  }, [detail?.asset.sha256]);

  const categories = useMemo(() => {
    const present = new Set((detail?.tags ?? []).map((tag) => tag.category));
    return [
      "all",
      ...CATEGORY_ORDER.filter((c) => present.has(c)),
      ...Array.from(present).filter((c) => !CATEGORY_ORDER.includes(c)),
    ];
  }, [detail]);

  const filteredTags = useMemo<HydratedAssetTag[]>(() => {
    const query = tagQuery.trim().toLowerCase();
    const omitted = new Set(omittedTags);
    return (detail?.tags ?? [])
      .filter((tag) => tag.score >= tagThreshold)
      .filter((tag) => showNsfw || !tag.isNsfw)
      .filter((tag) => !(excludeMeta && categoryFilter === "all" && (tag.category === "meta" || tag.category === "rating")))
      .filter((tag) => !omitted.has(tag.tag))
      .filter((tag) => categoryFilter === "all" || tag.category === categoryFilter)
      .filter((tag) => !query || tag.tag.toLowerCase().includes(query) || tag.chinese.toLowerCase().includes(query))
      .sort((a, b) => b.score - a.score);
  }, [detail, tagThreshold, showNsfw, excludeMeta, omittedTags, categoryFilter, tagQuery]);

  const colorSwatches = characterColors?.map((hex) => ({ hex })) ?? [];
  const hasCharacterColors = colorSwatches.length > 0;
  const copySwatch = (hex: string) => onCopy(hex, t("vision.toast.copiedHex", { hex }));
  const extractButton = (
    <Button size="sm" variant={hasCharacterColors ? "ghost" : "primary"}
      disabled={!hasAsset || extractingCharacterColors} onClick={onExtractCharacterColors}>
      {extractingCharacterColors ? <Loader2 className="animate-spin" /> : <Sparkles />}
      {t("vision.results.extractCharacterColors")}
    </Button>
  );
  const characterStatus = characterColorsError
    ? t("vision.results.characterColorsError", { error: characterColorsError })
    : t(extractingCharacterColors ? "vision.results.extractingCharacterColors" : "vision.results.noCharacterColors");

  return (
    <div className="space-y-4 min-w-0">
      <Card>
        <CardHeader className="vision-palette__header">
          <div className="vision-palette__heading">
            <Palette className="vision-palette__icon" />
            <CardTitle>{t("vision.results.characterColorsTitle")}</CardTitle>
            <InfoTip text={t("vision.results.characterColorsTip")} />
          </div>
          {hasCharacterColors ? extractButton : null}
        </CardHeader>
        <CardContent className="vision-palette__content">
          {hasCharacterColors ? <PaletteSwatches swatches={colorSwatches} onCopy={copySwatch} /> : null}
          {!hasCharacterColors || extractingCharacterColors || characterColorsError ? (
            <div className="vision-palette__status">
              <span role="status" className={cn(characterColorsError && "vision-palette__error")}>{characterStatus}</span>
              {hasCharacterColors ? null : extractButton}
            </div>
          ) : null}
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="vision-palette__header">
          <div className="vision-palette__heading">
            <Palette className="vision-palette__icon" />
            <CardTitle>{t("vision.results.paletteTitle")}</CardTitle>
            {detail?.palette ? (
              <Badge variant={detail.palette.isSubject ? "blue" : "default"}>
                {detail.palette.isSubject
                  ? t("vision.results.subjectCoverage", { pct: Math.round(detail.palette.coverage * 100) })
                  : t("vision.results.fullImageSample")}
              </Badge>
            ) : null}
          </div>
          {detail?.palette ? (
            <button
              type="button"
              onClick={() => onCopy(detail.palette?.selectedAverageHex ?? "", t("vision.toast.copiedAvg"))}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2 py-0.5 text-[11px] tabular-mono hover:border-[var(--border-strong)] cursor-pointer"
            >
              <span
                className="h-2.5 w-2.5 rounded-full border border-white/20"
                style={{ backgroundColor: detail.palette.selectedAverageHex }}
              />
              {detail.palette.selectedAverageHex}
            </button>
          ) : null}
        </CardHeader>
        <CardContent className="vision-palette__content">
          {detail?.palette ? (
            <PaletteSwatches swatches={detail.palette.swatches} onCopy={copySwatch} />
          ) : (
            <div className="vision-palette__status">
              <span>{t("vision.results.noPalette")}</span>
              <Button size="sm" variant="primary" disabled={analyzing} onClick={onAnalyze}>
                {analyzing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                {t("vision.results.analyzeNow")}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="py-2.5 border-b border-[var(--border-hairline)] flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <CardTitle>{t("vision.results.tagsTitle")}</CardTitle>
            <Badge variant="outline">{filteredTags.length}</Badge>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="relative w-40">
              <Search className="pointer-events-none absolute left-2 top-2 h-3.5 w-3.5 text-[var(--fg-muted)]" />
              <Input
                value={tagQuery}
                onChange={(e) => setTagQuery(e.target.value)}
                placeholder={t("vision.results.filterPlaceholder")}
                className="h-7 pl-7 text-[11px]"
              />
            </div>
            <Button
              size="sm"
              variant={excludeMeta ? "secondary" : "outline"}
              title={t("vision.results.hideMetaTip")}
              onClick={() => setExcludeMeta((v) => !v)}
            >
              <Filter className="h-3 w-3" />
              {t("vision.results.hideMeta")}
            </Button>
            <Button
              size="sm"
              variant={showNsfw ? "secondary" : "outline"}
              onClick={() => setShowNsfw((v) => !v)}
            >
              {showNsfw ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
              NSFW
            </Button>
            {omittedTags.length > 0 ? (
              <Button size="sm" variant="ghost" onClick={() => setOmittedTags([])}>
                <RotateCcw className="h-3 w-3" />
                {t("vision.results.restoreOmitted", { count: omittedTags.length })}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="secondary"
              disabled={filteredTags.length === 0}
              onClick={() =>
                onCopy(
                  filteredTags.map((tag) => tag.tag.replaceAll("_", " ")).join(", "),
                  t("vision.toast.copiedAllTags", { count: filteredTags.length }),
                )
              }
            >
              <Copy className="h-3 w-3" />
              {t("vision.results.copyAll")}
            </Button>
            {onSendToStudio ? (
              <Button
                size="sm"
                variant="primary"
                shape="pill"
                disabled={filteredTags.length === 0}
                onClick={() =>
                  onSendToStudio(filteredTags.map((tag) => tag.tag.replaceAll("_", " ")).join(", "))
                }
              >
                <ArrowUpRight className="h-3 w-3" />
                {t("vision.sendToStudio")}
              </Button>
            ) : null}
          </div>
        </CardHeader>

        <CardContent className="pt-3 space-y-2.5">
          <div className="flex flex-wrap gap-1">
            {categories.map((cat) => {
              const catKey = CATEGORY_KEY_MAP[cat];
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategoryFilter(cat)}
                  className={cn(
                    "rounded-full border px-2.5 py-0.5 text-[11px] transition-colors cursor-pointer",
                    categoryFilter === cat
                      ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                      : "border-[var(--border-hairline)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                  )}
                >
                  {catKey ? t(catKey) : cat}
                </button>
              );
            })}
          </div>

          {filteredTags.length === 0 ? (
            <div className="py-6 text-center text-xs text-[var(--fg-muted)]">
              {detail?.tags.length ? t("vision.results.noMatchingTags") : t("vision.results.noTagsYet")}
            </div>
          ) : (
            <div className="flex flex-wrap gap-1.5 max-h-[260px] overflow-y-auto pr-1">
              {filteredTags.map((item) => (
                <div
                  key={`${item.category}-${item.tag}`}
                  className={cn(
                    "font-tag inline-flex items-center rounded-md border transition-colors hover:border-[var(--border-strong)]",
                    item.isNsfw
                      ? "border-[var(--tag-nsfw-border)] bg-[var(--tag-nsfw-soft)]"
                      : "border-[var(--border-hairline)] bg-[var(--bg-app)]",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => onCopy(item.tag.replaceAll("_", " "), t("vision.toast.copiedTag", { tag: item.tag }))}
                    className="inline-flex items-center gap-1.5 py-1 pl-2 pr-1.5 cursor-pointer"
                  >
                    <span className={cn("font-medium", item.isNsfw ? "text-[var(--tag-nsfw)]" : "text-[var(--fg-primary)]")}>
                      {item.tag}
                    </span>
                    {showZh && item.chinese ? (
                      <span
                        className={cn(
                          "select-none",
                          item.isNsfw ? "text-[var(--tag-nsfw)] opacity-80" : "text-[var(--fg-secondary)]",
                        )}
                      >
                        {item.chinese}
                      </span>
                    ) : null}
                    <span className="tabular-mono text-[10px] text-[var(--fg-muted)]">
                      {item.score.toFixed(2)}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={item.tag}
                    title={t("vision.results.omitTagTip")}
                    onClick={() =>
                      setOmittedTags((prev) => (prev.includes(item.tag) ? prev : [...prev, item.tag]))
                    }
                    className="mr-1 rounded p-0.5 text-[var(--fg-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--fg-primary)] cursor-pointer"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
