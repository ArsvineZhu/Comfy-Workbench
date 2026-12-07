import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Boxes, Plus, RefreshCw, Sparkles } from "lucide-react";
import { resolveBackendUrl } from "@/api/http";
import { SafeImage } from "@/components/SafeImage";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/search-input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { InfoTip } from "@/components/ui/tooltip";
import { nsfwCheckForModel } from "@/lib/nsfw";
import { cn, errorMessage, formatBytes } from "@/lib/utils";
import { studioApi } from "@/studio/api";
import type { ModelSourceKind } from "@/studio/contracts/media";
import { studioQueries } from "@/studio/queries";
import { type MessageKey, useI18n } from "@/i18n";

interface NativeModelLibraryProps {
  activeInstanceUrl?: string;
  onInsertTags: (tags: string[]) => void;
  onBindModelToWorkflow: (target: "checkpoint" | "characterLora" | "styleLora", relativePath: string) => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

function sourceSummaryBadge(sources: ModelSourceKind[] | undefined): { label: MessageKey; variant: "default" | "blue" | "green" | "amber" } | null {
  if (!sources || sources.length === 0) {
    return null;
  }
  const hasLocal = sources.includes("local");
  const hasRemote = sources.includes("remote");
  const hasCached = sources.includes("remote_cached");
  const hasOut = sources.includes("lora_output");
  if (hasLocal && hasRemote) {
    return { label: "studio.localAndCloud", variant: "green" };
  }
  if (hasRemote) {
    return { label: "studio.cloudOnline", variant: "green" };
  }
  if (hasLocal && hasCached) {
    return { label: "studio.localAndSynced", variant: "blue" };
  }
  if (hasLocal) {
    return { label: "studio.localSource", variant: "default" };
  }
  if (hasCached && hasOut) {
    return { label: "studio.trainingAndCached", variant: "blue" };
  }
  if (hasCached) {
    return { label: "studio.cloudCache", variant: "amber" };
  }
  if (hasOut) {
    return { label: "studio.trainingOutput", variant: "amber" };
  }
  return null;
}

export function NativeModelLibrary({
  activeInstanceUrl,
  onInsertTags,
  onBindModelToWorkflow,
  onNotify,
}: NativeModelLibraryProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [kind, setKind] = useState<"lora" | "checkpoint">("lora");
  const [query, setQuery] = useState("");
  const options = studioQueries.models(kind, activeInstanceUrl);
  const catalog = useQuery(options);
  const loading = catalog.isFetching;
  const allItems = catalog.data?.items;
  const sourceInfo = catalog.data?.sourceInfo;

  const refreshModels = async () => {
    await queryClient.fetchQuery({
      ...options,
      queryFn: () => studioApi.listModels(kind, "", true, activeInstanceUrl),
      staleTime: 0,
    }).catch(() => undefined);
  };

  const catalogError = catalog.error;
  useEffect(() => {
    if (catalogError) {
      onNotify(errorMessage(catalogError), "error");
    }
  }, [catalogError, onNotify]);

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      return allItems ?? [];
    }
    return (allItems ?? []).filter((item) => {
      const text = `${item.name} ${item.relativePath} ${item.triggerWords.join(" ")}`.toLowerCase();
      return text.includes(q);
    });
  }, [allItems, query]);

  const originTip = useMemo(() => {
    const parts: string[] = [];
    if (sourceInfo?.localDir) {
      parts.push(t("studio.localFolder", { path: sourceInfo.localDir }));
    }
    if (sourceInfo?.activeInstance) {
      parts.push(
        t("studio.activeBackend", {
          name: sourceInfo.activeInstance.name,
          state: t(sourceInfo.activeInstance.online ? "env.online" : "env.offline"),
        }),
      );
    }
    if (sourceInfo?.remoteCache?.instanceName) {
      parts.push(t("studio.lastCloudSnapshot", { name: sourceInfo.remoteCache.instanceName }));
    }
    parts.push(t("studio.trainingOutputHelp"));
    return parts.join("\n");
  }, [sourceInfo, t]);

  return (
    <div className="flex h-full flex-col min-h-0">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-4 py-2.5 shrink-0">
        <SegmentedControl
          size="sm"
          value={kind}
          onValueChange={setKind}
          options={[
            { value: "lora", label: t("studio.loraLibrary") },
            { value: "checkpoint", label: t("studio.checkpoints") },
          ]}
        />
        <div className="flex items-center gap-2 flex-1 max-w-sm">
          <SearchInput value={query} onValueChange={setQuery} placeholder={t("studio.filterModels")} />
          <Button
            size="icon-sm"
            variant="ghost"
            title={t("studio.refreshModels")}
            onClick={() => void refreshModels()}
            disabled={loading}
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </Button>
        </div>
      </div>

      {sourceInfo ? (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/40 px-4 py-1.5 text-[11px] text-[var(--fg-muted)] shrink-0">
          <span>{t("studio.source")}</span>
          <Badge>{t("studio.localSource")} {sourceInfo.localCount}</Badge>
          {kind === "lora" && sourceInfo.loraOutputCount > 0 ? (
            <Badge variant="amber">{t("studio.trainingOutput")} {sourceInfo.loraOutputCount}</Badge>
          ) : null}
          {sourceInfo.activeInstance?.online ? (
            <Badge variant="green">
              {sourceInfo.activeInstance.name} {t("studio.modelOnlinePrefix")} {sourceInfo.activeInstance.count}
            </Badge>
          ) : sourceInfo.remoteCache && sourceInfo.remoteCache.count > 0 ? (
            <Badge variant="blue">
              {t("studio.cachedCloudPrefix")}{sourceInfo.remoteCache.instanceName || "Colab"}) · {sourceInfo.remoteCache.count}
            </Badge>
          ) : (
            <Badge>{t("studio.cloudOffline")}</Badge>
          )}
          <InfoTip text={originTip} />
        </div>
      ) : null}

      <div className="flex-1 overflow-y-auto p-4">
        {items.length === 0 ? (
          <div className="py-12 text-center text-xs text-[var(--fg-muted)]">
            {loading ? t("studio.loadingModels") : t("studio.noModels")}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {items.map((item) => {
              const srcBadge = sourceSummaryBadge(item.sources);
              const undeployedOutputOnly =
                item.sources?.length === 1 && item.sources[0] === "lora_output" && !item.availableOnActive;
              return (
                <div
                  key={item.id}
                  className="flex flex-col justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)]"
                >
                  <div className="flex gap-3">
                    <div className="h-16 w-16 shrink-0 overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-stage)] flex items-center justify-center">
                      {item.previewUrl ? (
                        <SafeImage
                          src={resolveBackendUrl(item.previewUrl)}
                          alt={item.name}
                          nsfwKey={nsfwCheckForModel(item.kind, item.relativePath).id}
                          check={nsfwCheckForModel(item.kind, item.relativePath)}
                          knownVerdict={item.nsfw ?? null}
                          loading="lazy"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <Boxes className="h-5 w-5 text-white/40" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="truncate text-xs font-semibold text-[var(--fg-primary)]">{item.name}</div>
                      <div className="truncate font-mono text-[10px] text-[var(--fg-muted)]" title={item.relativePath}>
                        {item.relativePath}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {item.baseModel ? <Badge variant="blue">{item.baseModel}</Badge> : null}
                        {srcBadge ? <Badge variant={srcBadge.variant}>{t(srcBadge.label)}</Badge> : null}
                        {item.sizeBytes > 0 ? <Badge>{formatBytes(item.sizeBytes)}</Badge> : null}
                      </div>
                    </div>
                  </div>

                  {item.triggerWords.length > 0 || item.topTags.length > 0 ? (
                    <div className="flex flex-wrap gap-1">
                      {item.triggerWords.map((word) => (
                        <button
                          key={`tr:${word}`}
                          type="button"
                          onClick={() => onInsertTags([word])}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--geist-blue)]/35 bg-[var(--geist-blue-soft)] px-2 py-0.5 text-[10px] font-mono text-[var(--geist-blue)] hover:brightness-110 cursor-pointer"
                        >
                          <Sparkles className="h-2.5 w-2.5" />
                          {word}
                        </button>
                      ))}
                      {item.topTags.slice(0, 8).map((top) => (
                        <button
                          key={`top:${top.tag}`}
                          type="button"
                          onClick={() => onInsertTags([top.tag])}
                          className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] font-mono text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)] cursor-pointer"
                        >
                          + {top.tag}
                        </button>
                      ))}
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--border-hairline)] pt-2">
                    {item.triggerWords.length > 0 ? (
                      <Button size="sm" variant="ghost" onClick={() => onInsertTags(item.triggerWords)}>
                        <Plus className="h-3 w-3" />
                        {t("studio.insertTriggers")}
                      </Button>
                    ) : null}
                    {item.kind === "checkpoint" ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={undeployedOutputOnly}
                        title={undeployedOutputOnly ? t("studio.notDeployed") : undefined}
                        onClick={() => {
                          onBindModelToWorkflow("checkpoint", item.relativePath);
                          onNotify(t("studio.checkpointSet"));
                        }}
                      >
                        {undeployedOutputOnly ? t("studio.trainingOnly") : t("studio.setAsCheckpoint")}
                      </Button>
                    ) : (
                      <>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={undeployedOutputOnly}
                          title={undeployedOutputOnly ? t("studio.notDeployed") : undefined}
                          onClick={() => {
                            onBindModelToWorkflow("characterLora", item.relativePath);
                            onNotify(t("studio.characterLoraSet"));
                          }}
                        >
                          {undeployedOutputOnly ? t("studio.trainingOnly") : t("studio.setAsCharacter")}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={undeployedOutputOnly}
                          title={undeployedOutputOnly ? t("studio.notDeployed") : undefined}
                          onClick={() => {
                            onBindModelToWorkflow("styleLora", item.relativePath);
                            onNotify(t("studio.styleLoraSet"));
                          }}
                        >
                          {t("studio.setAsStyle")}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
