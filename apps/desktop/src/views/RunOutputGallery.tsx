import { useState } from "react";
import type { ArchivedRunOutput } from "@/api/history";
import { ImageViewer, type ViewerImage } from "@/components/ImageViewer";
import { SafeImage } from "@/components/SafeImage";
import { useI18n } from "@/i18n";
import { isProductOutput, orderedRunOutputs, outputDimensions, outputImageUrl, outputProtection } from "@/lib/runOutputs";

export function RunOutputGallery({ outputs, prompt }: { outputs: ArchivedRunOutput[]; prompt: string }) {
  const { t } = useI18n();
  const [viewer, setViewer] = useState<ViewerImage | null>(null);
  const ordered = orderedRunOutputs(outputs);
  const product = ordered.find((output) => isProductOutput(output) && outputImageUrl(output));
  const remaining = ordered.filter((output) => output !== product);

  const renderOutput = (output: ArchivedRunOutput, large: boolean) => {
    const url = outputImageUrl(output);
    const label = t(`prompts.output.${output.stage}`);
    const dimensions = outputDimensions(output);
    const viewerImage = url ? { src: url, alt: `${label} · ${output.filename}`, ...outputProtection(output, prompt) } : null;
    const width = large && output.width && output.height
      ? `min(100%, calc(68dvh * ${output.width / output.height}))`
      : undefined;
    return (
      <figure style={{ width }} className={large ? "mx-auto max-w-full" : "min-w-0"}>
        {viewerImage ? (
          <button type="button" className="block w-full overflow-hidden rounded-xl cursor-zoom-in"
            aria-label={viewerImage.alt} onClick={() => setViewer(viewerImage)}>
            <SafeImage {...viewerImage} draggable={false} width={output.width} height={output.height}
              loading={large ? "eager" : "lazy"} decoding="async" className="block h-auto w-full" />
          </button>
        ) : <span className="block text-xs text-[var(--fg-muted)]">{output.filename}</span>}
        <figcaption className="mt-1.5 flex flex-wrap items-baseline gap-x-2 text-xs">
          <span className="font-medium">{label}</span>
          {dimensions ? <span className="tabular-mono text-[var(--fg-muted)]">{dimensions}</span> : null}
        </figcaption>
      </figure>
    );
  };

  return (
    <section className="space-y-4">
      {product ? renderOutput(product, true) : null}
      {remaining.length ? (
        <div className="space-y-2">
          {product ? <h3 className="text-xs font-medium text-[var(--fg-secondary)]">{t("prompts.otherOutputs")}</h3> : null}
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,9rem),11rem))] items-start gap-3">
            {remaining.map((output, index) => (
              <div key={`${output.nodeExecutionId}:${output.filename}:${index}`}>{renderOutput(output, false)}</div>
            ))}
          </div>
        </div>
      ) : null}
      {viewer ? <ImageViewer image={viewer} onClose={() => setViewer(null)} /> : null}
    </section>
  );
}
