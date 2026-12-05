import { useRef, useState } from "react";
import { Download, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { errorMessage } from "@/lib/utils";
import type { CollectionBundle, CollectionSummary, ImportBundleResult, PresetSummary } from "@/studio/contracts/document";
import { downloadBundleJson, parseBundleJsonText } from "@/studio/document/bundle";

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
      onNotify(`已导出 ${collections.length} 个合集与 ${presets.length} 个预设`);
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
      onNotify(`导入完成：新增 ${res.imported.length} 项，跳过 ${res.skipped.length} 项`);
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
          <DialogTitle>导入与导出数据包</DialogTitle>
          <DialogDescription>将全部提示词合集与基底预设打包备份为标准 v2 JSON 文件。</DialogDescription>
        </div>

        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3.5 space-y-2">
          <div className="text-xs font-semibold text-[var(--fg-primary)]">导出全部资产</div>
          <div className="text-[11px] text-[var(--fg-muted)]">
            包含当前 {collections.length} 个创作合集与 {presets.length} 个基底预设。
          </div>
          <Button size="sm" variant="primary" shape="pill" disabled={busy} onClick={() => void handleExportAll()}>
            <Download className="h-3.5 w-3.5" />
            下载 Bundle JSON
          </Button>
        </div>

        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3.5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[var(--fg-primary)]">从文件导入</span>
            <SegmentedControl
              size="sm"
              value={collisions}
              onValueChange={setCollisions}
              options={[
                { value: "copy", label: "冲突时保留副本" },
                { value: "skip", label: "跳过已存在项" },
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
            选择 JSON 数据包…
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
