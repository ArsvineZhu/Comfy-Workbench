import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Boxes, RefreshCw } from "lucide-react";
import { workbenchApi } from "@/api/http";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/search-input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { cn, errorMessage } from "@/lib/utils";
import { studioQueries } from "@/studio/queries";
import { useI18n } from "@/i18n";

interface NativeModelLibraryProps {
  activeInstanceUrl?: string;
  onBindModelToWorkflow: (target: "checkpoint" | "characterLora" | "styleLora", relativePath: string) => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

export function NativeModelLibrary({
  activeInstanceUrl,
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
  const online = catalog.data?.online ?? false;

  const refreshModels = async () => {
    await queryClient.fetchQuery({
      ...options,
      queryFn: ({ signal }) => workbenchApi.studioMedia.listModels({ kind, q: "", refresh: true, instance: activeInstanceUrl }, signal),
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
    return (allItems ?? []).filter((item) => item.name.toLowerCase().includes(q));
  }, [allItems, query]);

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

      {catalog.data ? (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/40 px-4 py-1.5 text-[11px] text-[var(--fg-muted)] shrink-0">
          <span>{t("studio.source")}</span>
          <Badge variant={online ? "green" : "default"}>
            {online ? `${t("studio.cloudOnline")} · ${catalog.data.items.length}` : t("studio.cloudOffline")}
          </Badge>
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
              const displayName = item.name.replace(/\.[^.]+$/, "");
              return (
                <div
                  key={`${item.kind}:${item.name}`}
                  className="flex flex-col justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)]"
                >
                  <div className="flex gap-3">
                    <div className="h-12 w-12 shrink-0 overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-stage)] flex items-center justify-center">
                      <Boxes className="h-5 w-5 text-white/40" />
                    </div>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="truncate text-xs font-semibold text-[var(--fg-primary)]">{displayName}</div>
                      <div className="truncate font-mono text-[10px] text-[var(--fg-muted)]" title={item.name}>
                        {item.name}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={online ? "green" : "default"}>{item.source}</Badge>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--border-hairline)] pt-2">
                    {item.kind === "checkpoint" ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          onBindModelToWorkflow("checkpoint", item.name);
                          onNotify(t("studio.checkpointSet"));
                        }}
                      >
                        {t("studio.setAsCheckpoint")}
                      </Button>
                    ) : (
                      <>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            onBindModelToWorkflow("characterLora", item.name);
                            onNotify(t("studio.characterLoraSet"));
                          }}
                        >
                          {t("studio.setAsCharacter")}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            onBindModelToWorkflow("styleLora", item.name);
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
