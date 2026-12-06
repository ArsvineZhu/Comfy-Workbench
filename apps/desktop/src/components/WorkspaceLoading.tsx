import { Loader2 } from "lucide-react";
import { useI18n } from "@/i18n";

export function WorkspaceLoading() {
  const { t } = useI18n();
  return (
    <div role="status" className="flex h-full min-h-0 flex-1 items-center justify-center gap-2 text-xs text-[var(--fg-muted)]">
      <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
      <span>{t("studio.loading")}</span>
    </div>
  );
}
