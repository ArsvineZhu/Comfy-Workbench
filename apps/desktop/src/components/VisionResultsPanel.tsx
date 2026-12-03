import { useEffect, useMemo, useState } from "react";
import { Copy, Eye, EyeOff, Filter, Loader2, Palette, RotateCcw, Search, Sparkles, X } from "lucide-react";
import type { AssetDetail, AssetTag } from "@/api/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const CATEGORY_ORDER = ["character", "copyright", "artist", "style", "general", "meta", "rating"];
const CATEGORY_LABELS: Record<string, string> = {
  all: "全部",
  character: "角色",
  copyright: "作品",
  artist: "画师",
  style: "风格",
  general: "通用",
  meta: "规格",
  rating: "分级",
};

interface VisionResultsPanelProps {
  detail: AssetDetail | null;
  tagThreshold: number;
  analyzing: boolean;
  onAnalyze: () => void;
  onCopy: (text: string, hint: string) => void;
}

export function VisionResultsPanel({
  detail,
  tagThreshold,
  analyzing,
  onAnalyze,
  onCopy,
}: VisionResultsPanelProps) {
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [tagQuery, setTagQuery] = useState("");
  const [showNsfw, setShowNsfw] = useState(false);
  const [excludeMeta, setExcludeMeta] = useState(true);
  const [omittedTags, setOmittedTags] = useState<string[]>([]);

  useEffect(() => {
    setOmittedTags([]);
  }, [detail?.asset.sha256]);

  const categories = useMemo(() => {
    const present = new Set((detail?.tags ?? []).map((t) => t.category));
    return [
      "all",
      ...CATEGORY_ORDER.filter((c) => present.has(c)),
      ...Array.from(present).filter((c) => !CATEGORY_ORDER.includes(c)),
    ];
  }, [detail]);

  const filteredTags = useMemo<AssetTag[]>(() => {
    const query = tagQuery.trim().toLowerCase();
    const omitted = new Set(omittedTags);
    return (detail?.tags ?? [])
      .filter((t) => t.score >= tagThreshold)
      .filter((t) => showNsfw || !t.isNsfw)
      .filter((t) => !(excludeMeta && categoryFilter === "all" && (t.category === "meta" || t.category === "rating")))
      .filter((t) => !omitted.has(t.tag))
      .filter((t) => categoryFilter === "all" || t.category === categoryFilter)
      .filter((t) => !query || t.tag.toLowerCase().includes(query) || t.chinese.toLowerCase().includes(query))
      .sort((a, b) => b.score - a.score);
  }, [detail, tagThreshold, showNsfw, excludeMeta, omittedTags, categoryFilter, tagQuery]);

  return (
    <div className="space-y-4 min-w-0">
      <Card>
        <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
          <div className="flex items-center gap-2">
            <Palette className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
            <CardTitle>Oklab 主体色板</CardTitle>
            {detail?.palette ? (
              <Badge variant={detail.palette.isSubject ? "blue" : "default"}>
                {detail.palette.isSubject
                  ? `主体占比 ${Math.round(detail.palette.coverage * 100)}%`
                  : "全图采样"}
              </Badge>
            ) : null}
          </div>
          {detail?.palette ? (
            <button
              type="button"
              onClick={() => onCopy(detail.palette?.selectedAverageHex ?? "", "已复制主体均色")}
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
        <CardContent className="pt-3">
          {detail?.palette ? (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
              {detail.palette.swatches.map((swatch, idx) => (
                <button
                  key={`${swatch.hex}-${idx}`}
                  type="button"
                  onClick={() => onCopy(swatch.hex, `已复制色值 ${swatch.hex}`)}
                  className="group flex flex-col overflow-hidden rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] text-left transition-colors hover:border-[var(--border-strong)] cursor-pointer"
                >
                  <div className="h-10 w-full" style={{ backgroundColor: swatch.hex }} />
                  <div className="flex items-center justify-between px-2 py-1 text-[11px] tabular-mono">
                    <span className="font-medium text-[var(--fg-primary)]">{swatch.hex}</span>
                    <span className="text-[var(--fg-muted)]">{Math.round(swatch.fraction * 100)}%</span>
                  </div>
                </button>
              ))}
            </div>
          ) : (
            <div className="flex items-center justify-between gap-3 py-3 text-xs text-[var(--fg-muted)]">
              <span>当前素材尚未提取色板</span>
              <Button size="sm" variant="primary" disabled={analyzing} onClick={onAnalyze}>
                {analyzing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                立即分析
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="py-2.5 border-b border-[var(--border-hairline)] flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <CardTitle>双语视觉标签</CardTitle>
            <Badge variant="outline">{filteredTags.length}</Badge>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="relative w-40">
              <Search className="pointer-events-none absolute left-2 top-2 h-3.5 w-3.5 text-[var(--fg-muted)]" />
              <Input
                value={tagQuery}
                onChange={(e) => setTagQuery(e.target.value)}
                placeholder="筛选标签"
                className="h-7 pl-7 text-[11px]"
              />
            </div>
            <Button
              size="sm"
              variant={excludeMeta ? "secondary" : "outline"}
              title="在全部视图和复制全部时自动隐藏 meta 与 rating 标签"
              onClick={() => setExcludeMeta((v) => !v)}
            >
              <Filter className="h-3 w-3" />
              隐藏元信息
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
                恢复 ({omittedTags.length})
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="secondary"
              disabled={filteredTags.length === 0}
              onClick={() =>
                onCopy(
                  filteredTags.map((t) => t.tag.replaceAll("_", " ")).join(", "),
                  `已复制 ${filteredTags.length} 个标签`,
                )
              }
            >
              <Copy className="h-3 w-3" />
              复制全部
            </Button>
          </div>
        </CardHeader>

        <CardContent className="pt-3 space-y-2.5">
          <div className="flex flex-wrap gap-1">
            {categories.map((cat) => (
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
                {CATEGORY_LABELS[cat] ?? cat}
              </button>
            ))}
          </div>

          {filteredTags.length === 0 ? (
            <div className="py-6 text-center text-xs text-[var(--fg-muted)]">
              {detail?.tags.length ? "当前阈值或过滤条件下无匹配标签" : "点击右侧「分析图像」提取标签与主体抠图"}
            </div>
          ) : (
            <div className="flex flex-wrap gap-1.5 max-h-[260px] overflow-y-auto pr-1">
              {filteredTags.map((item) => (
                <div
                  key={`${item.category}-${item.tag}`}
                  className={cn(
                    "inline-flex items-center rounded-md border text-[11px] transition-colors hover:border-[var(--border-strong)]",
                    item.isNsfw
                      ? "border-[var(--geist-amber)]/40 bg-[var(--geist-amber-soft)]"
                      : "border-[var(--border-hairline)] bg-[var(--bg-app)]",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => onCopy(item.tag.replaceAll("_", " "), `已复制 ${item.tag}`)}
                    className="inline-flex items-center gap-1.5 py-1 pl-2 pr-1.5 cursor-pointer"
                  >
                    <span className="font-medium text-[var(--fg-primary)]">{item.tag}</span>
                    {item.chinese ? <span className="text-[var(--fg-secondary)]">{item.chinese}</span> : null}
                    <span className="tabular-mono text-[10px] text-[var(--fg-muted)]">
                      {item.score.toFixed(2)}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={`移除 ${item.tag}`}
                    title="本次结果中屏蔽此标签"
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
