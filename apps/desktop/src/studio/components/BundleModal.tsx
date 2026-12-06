import { useRef, useState } from "react";
import { Download, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { errorMessage } from "@/lib/utils";
import type { CollectionBundle, CollectionSummary, ImportBundleResult, PresetSummary } from "@/studio/contracts/document";
import { downloadBundleJson, parseBundleJsonText } from "@/studio/document/bundle";
import { useI18n } from "@/i18n";

interface BundleModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  collections: CollectionSummary[];
  presets: PresetSummary[];
  onExportBundle: (presetIds: string[], collectionIds: string[]) => Promise<CollectionBundle>;
  onImportBundle: (bundle: CollectionBundle, collisions: "copy" | "skip") => Promise<ImportBundleResult>;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

export function BundleModal({
  open,
  onOpenChange,
  collections,
  presets,
  onExportBundle,
  onImportBundle,
  onNotify,
}: BundleModalProps) {
  const { t } = useI18n();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [collisions, setCollisions] = useState<"copy" | "skip">("copy");
  const [busy, setBusy] = useState(false);

  const handleExportAll = async () => {
    setBusy(true);
    try {
      const bundle = await onExportBundle(
        presets.map((p) => p.id),
        collections.map((c) => c.id),
      );
      downloadBundleJson(bundle);
      onNotify(t("studio.bundleExported", { collections: collections.length, presets: presets.length }));
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const handleFile = async (file: File) => {
    setBusy(true);
    try {
      const text = await file.text();
      const bundle = parseBundleJsonText(text);
      const res = await onImportBundle(bundle, collisions);
      onNotify(t("studio.bundleImported", { added: res.imported.length, skipped: res.skipped.length }));
      onOpenChange(false);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md space-y-4">
        <div>
          <DialogTitle>{t("studio.bundleTitle")}</DialogTitle>
          <DialogDescription>{t("studio.bundleDescription")}</DialogDescription>
        </div>

        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3.5 space-y-2">
          <div className="text-xs font-semibold text-[var(--fg-primary)]">{t("studio.exportAll")}</div>
          <div className="text-[11px] text-[var(--fg-muted)]">
            {t("studio.bundleIncludes")} {collections.length} {t("studio.bundleCollections")} {presets.length} {t("studio.bundlePresets")}
          </div>
          <Button size="sm" variant="primary" shape="pill" disabled={busy} onClick={() => void handleExportAll()}>
            <Download className="h-3.5 w-3.5" />
            {t("studio.downloadBundle")}
          </Button>
        </div>

        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3.5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[var(--fg-primary)]">{t("studio.importFromFile")}</span>
            <SegmentedControl
              size="sm"
              value={collisions}
              onValueChange={setCollisions}
              options={[
                { value: "copy", label: t("studio.keepBundleCopy") },
                { value: "skip", label: t("studio.skipBundleExisting") },
              ]}
            />
          </div>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) {
                void handleFile(file);
              }
              e.target.value = "";
            }}
          />
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => fileRef.current?.click()}>
            <Upload className="h-3.5 w-3.5" />
            {t("studio.selectBundle")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
