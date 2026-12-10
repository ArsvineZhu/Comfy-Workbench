import { useMemo, useState } from "react";
import { Search } from "lucide-react";
import type { DatasetAuditReport, LoraProjectItemDto } from "@/api/lora";
import type { TagGroupId } from "@comfy-workbench/protocol";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useTagTranslations } from "@/hooks/useTagTranslations";
import { useI18n } from "@/i18n";
import {
  NEUTRAL_TAG_PILL_CLASS,
  NSFW_TAG_PILL_CLASS,
  TAG_GROUP_LABEL_KEYS,
  TAG_GROUP_ORDER,
  resolveTagGroup,
} from "@/lib/tagGroups";
import { splitTags } from "@/lib/tagNormalize";
import { cn } from "@/lib/utils";

interface LoraAuditTagStatsCardProps {
  auditData: DatasetAuditReport;
  items: LoraProjectItemDto[];
}

interface ComputedTagStat {
  name: string;
  count: number;
  percent: number;
}

interface AnnotatedTagStat extends ComputedTagStat {
  chinese: string;
  isNsfw: boolean;
  group: TagGroupId;
}

const GROUP_CHIP_LIMIT = 48;
const FLAT_CHIP_LIMIT = 80;

export function LoraAuditTagStatsCard({ auditData, items }: LoraAuditTagStatsCardProps) {
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  const [folderFilter, setFolderFilter] = useState("all");
  const [groupFilter, setGroupFilter] = useState<TagGroupId | "all">("all");
  const [viewMode, setViewMode] = useState<"grouped" | "freq">("grouped");
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [freqExpanded, setFreqExpanded] = useState(false);

  const activeTaggedItems = useMemo(
    () => items
      .filter((item) => !item.excluded)
      .map((item) => ({ item, tags: splitTags(item.effectiveCaption) }))
      .filter(({ tags }) => tags.length > 0),
    [items],
  );

  const folders = useMemo(() => {
    const set = new Set<string>();
    for (const { item } of activeTaggedItems) {
      if (item.groupFolder) {
        set.add(item.groupFolder);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [activeTaggedItems]);

  const activeFolder = folderFilter !== "all" && folders.includes(folderFilter) ? folderFilter : "all";

  const { baseStats, avgTags } = useMemo(() => {
    if (activeTaggedItems.length === 0) {
      return {
        baseStats: auditData.tagStats,
        avgTags: auditData.summary.avgTagsPerImage,
      };
    }

    const scoped =
      activeFolder === "all"
        ? activeTaggedItems
        : activeTaggedItems.filter(({ item }) => item.groupFolder === activeFolder);

    if (scoped.length === 0) {
      return { baseStats: [] as ComputedTagStat[], avgTags: 0 };
    }

    const counts = new Map<string, { name: string; count: number }>();
    let totalInstances = 0;

    for (const { tags } of scoped) {
      const seenInImage = new Set<string>();
      for (const raw of tags) {
        const trimmed = raw.trim();
        if (!trimmed) {
          continue;
        }
        const key = trimmed.toLowerCase();
        if (seenInImage.has(key)) {
          continue;
        }
        seenInImage.add(key);
        totalInstances += 1;
        const existing = counts.get(key);
        if (existing) {
          existing.count += 1;
        } else {
          counts.set(key, { name: trimmed, count: 1 });
        }
      }
    }

    const totalImgs = scoped.length;
    const stats: ComputedTagStat[] = Array.from(counts.values())
      .map((entry) => ({
        name: entry.name,
        count: entry.count,
        percent: Math.round((entry.count / totalImgs) * 1000) / 10,
      }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

    return {
      baseStats: stats,
      avgTags: Math.round((totalInstances / totalImgs) * 10) / 10,
    };
  }, [activeTaggedItems, activeFolder, auditData.tagStats, auditData.summary.avgTagsPerImage]);

  const tagNames = useMemo(() => baseStats.map((entry) => entry.name), [baseStats]);
  const getTagTranslation = useTagTranslations(tagNames, true);

  const annotatedStats = useMemo<AnnotatedTagStat[]>(
    () =>
      baseStats.map((entry) => {
        const tr = getTagTranslation(entry.name);
        return {
          ...entry,
          chinese: tr?.chinese ?? "",
          isNsfw: tr?.isNsfw ?? false,
          group: resolveTagGroup(tr),
        };
      }),
    [baseStats, getTagTranslation],
  );

  const groupCounts = useMemo(() => {
    const map = new Map<TagGroupId, number>();
    for (const gid of TAG_GROUP_ORDER) {
      map.set(gid, 0);
    }
    for (const entry of annotatedStats) {
      map.set(entry.group, (map.get(entry.group) ?? 0) + 1);
    }
    return map;
  }, [annotatedStats]);

  const nsfwCount = groupCounts.get("nsfw") ?? 0;

  const queryLower = search.trim().toLowerCase();
  const searchedStats = useMemo(() => {
    if (!queryLower) {
      return annotatedStats;
    }
    return annotatedStats.filter(
      (entry) =>
        entry.name.toLowerCase().includes(queryLower) || entry.chinese.toLowerCase().includes(queryLower),
    );
  }, [annotatedStats, queryLower]);

  const visibleStats = useMemo(
    () => (groupFilter === "all" ? searchedStats : searchedStats.filter((entry) => entry.group === groupFilter)),
    [searchedStats, groupFilter],
  );

  const groupedBuckets = useMemo(() => {
    const buckets = new Map<TagGroupId, AnnotatedTagStat[]>();
    for (const gid of TAG_GROUP_ORDER) {
      buckets.set(gid, []);
    }
    for (const entry of visibleStats) {
      buckets.get(entry.group)?.push(entry);
    }
    return TAG_GROUP_ORDER.map((gid) => ({
      id: gid,
      items: buckets.get(gid) ?? [],
    })).filter((bucket) => bucket.items.length > 0);
  }, [visibleStats]);

  const renderChip = (entry: AnnotatedTagStat) => (
    <span
      key={entry.name}
      className={cn(
        "font-tag inline-flex items-center gap-1.5 rounded border px-2 py-0.5",
        entry.isNsfw ? NSFW_TAG_PILL_CLASS : NEUTRAL_TAG_PILL_CLASS,
      )}
    >
      <span className="font-medium">{entry.name}</span>
      {entry.chinese ? (
        <span className={entry.isNsfw ? "opacity-80" : "text-[var(--fg-secondary)]"}>{entry.chinese}</span>
      ) : null}
      <span
        className={cn(
          "tabular-mono text-[10px]",
          entry.isNsfw ? "opacity-85" : "text-[var(--fg-muted)]",
        )}
      >
        {entry.count} ({entry.percent}%)
      </span>
    </span>
  );

  return (
    <Card>
      <CardHeader className="py-3 flex-wrap gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <CardTitle>{t("lora.audit.tagStatsTitle")}</CardTitle>
          {baseStats.length > 0 ? (
            <span className="tabular-mono text-[11px] text-[var(--fg-muted)]">
              {t("lora.audit.tagStatsUnique", { count: baseStats.length })} ·{" "}
              {t("lora.audit.tagStatsAvg", { avg: avgTags.toFixed(1) })}
            </span>
          ) : null}
          {nsfwCount > 0 ? (
            <span className="inline-flex items-center rounded-full border border-[var(--tag-nsfw-border)] bg-[var(--tag-nsfw-soft)] px-2 py-0.5 text-[11px] font-medium tabular-mono text-[var(--tag-nsfw)]">
              {t("lora.audit.tagStatsNsfw", { count: nsfwCount })}
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="relative w-40">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--fg-muted)]" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("lora.audit.tagStatsSearch")}
              className="h-7 pl-6 text-[11px]"
            />
          </div>

          {folders.length > 1 ? (
            <div className="w-36 shrink-0">
              <Select value={activeFolder} onValueChange={setFolderFilter}>
                <SelectTrigger className="h-7 text-[11px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t("lora.audit.tagStatsAllFolders")}</SelectItem>
                  {folders.map((folder) => (
                    <SelectItem key={folder} value={folder}>
                      {folder}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}

          <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5 text-[11px]">
            {(
              [
                ["grouped", t("lora.audit.tagStatsViewGrouped")],
                ["freq", t("lora.audit.tagStatsViewFreq")],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                onClick={() => setViewMode(mode)}
                className={cn(
                  "rounded px-2 py-0.5 font-medium transition-colors cursor-pointer",
                  viewMode === mode
                    ? "bg-[var(--bg-surface)] text-[var(--geist-blue)]"
                    : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-3 text-xs">
        {baseStats.length === 0 ? (
          <div className="text-[var(--fg-muted)]">{t("lora.audit.noTagData")}</div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={() => setGroupFilter("all")}
                className={cn(
                  "rounded-full border px-2.5 py-0.5 text-[11px] transition-colors cursor-pointer",
                  groupFilter === "all"
                    ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                    : "border-[var(--border-hairline)] bg-[var(--bg-app)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                )}
              >
                {t("lora.audit.tagStatsAllGroups")} ({annotatedStats.length})
              </button>
              {TAG_GROUP_ORDER.map((gid) => {
                const count = groupCounts.get(gid) ?? 0;
                if (count === 0) {
                  return null;
                }
                const active = groupFilter === gid;
                const isNsfw = gid === "nsfw";
                return (
                  <button
                    key={gid}
                    type="button"
                    onClick={() => setGroupFilter(gid)}
                    className={cn(
                      "rounded-full border px-2.5 py-0.5 text-[11px] transition-colors cursor-pointer",
                      isNsfw
                        ? active
                          ? "border-[var(--tag-nsfw)] bg-[var(--tag-nsfw-soft)] text-[var(--tag-nsfw)] font-medium"
                          : "border-[var(--tag-nsfw-border)] bg-[var(--tag-nsfw-soft)]/60 text-[var(--tag-nsfw)] hover:bg-[var(--tag-nsfw-soft)]"
                        : active
                          ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                          : "border-[var(--border-hairline)] bg-[var(--bg-app)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                    )}
                  >
                    {t(TAG_GROUP_LABEL_KEYS[gid])} ({count})
                  </button>
                );
              })}
            </div>

            {visibleStats.length === 0 ? (
              <div className="py-4 text-center text-[var(--fg-muted)]">{t("lora.audit.tagStatsNoMatch")}</div>
            ) : viewMode === "grouped" && groupFilter === "all" ? (
              <div className="space-y-3">
                {groupedBuckets.map((bucket) => {
                  const isExpanded = Boolean(expandedGroups[bucket.id]);
                  const shown = isExpanded ? bucket.items : bucket.items.slice(0, GROUP_CHIP_LIMIT);
                  const hiddenCount = bucket.items.length - shown.length;
                  const isNsfwGroup = bucket.id === "nsfw";
                  return (
                    <div
                      key={bucket.id}
                      className="space-y-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5"
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span
                          className={cn(
                            "font-medium",
                            isNsfwGroup ? "text-[var(--tag-nsfw)]" : "text-[var(--fg-secondary)]",
                          )}
                        >
                          {t(TAG_GROUP_LABEL_KEYS[bucket.id])}
                        </span>
                        <span className="tabular-mono text-[var(--fg-muted)]">{bucket.items.length}</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">{shown.map(renderChip)}</div>
                      {hiddenCount > 0 ? (
                        <button
                          type="button"
                          onClick={() => setExpandedGroups((prev) => ({ ...prev, [bucket.id]: true }))}
                          className="text-[11px] font-medium text-[var(--geist-blue)] hover:underline cursor-pointer"
                        >
                          {t("lora.audit.tagStatsExpand", { count: hiddenCount })}
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="space-y-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5">
                <div className="flex flex-wrap gap-1.5">
                  {(freqExpanded ? visibleStats : visibleStats.slice(0, FLAT_CHIP_LIMIT)).map(renderChip)}
                </div>
                {!freqExpanded && visibleStats.length > FLAT_CHIP_LIMIT ? (
                  <button
                    type="button"
                    onClick={() => setFreqExpanded(true)}
                    className="text-[11px] font-medium text-[var(--geist-blue)] hover:underline cursor-pointer"
                  >
                    {t("lora.audit.tagStatsExpand", { count: visibleStats.length - FLAT_CHIP_LIMIT })}
                  </button>
                ) : null}
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
