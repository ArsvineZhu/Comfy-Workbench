import { useEffect, useState } from "react";
import { RotateCcw, Save, SlidersHorizontal } from "lucide-react";
import type { LoraProject } from "@/api/lora";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Disclosure } from "@/components/ui/disclosure";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/i18n";

interface LoraCapacityBarProps {
  project: LoraProject;
  activePreset: "lora" | "locon";
  busy: boolean;
  onUpdateConfig: (patch: {
    networkDim?: number | null;
    networkAlpha?: number | null;
    convDim?: number | null;
    convAlpha?: number | null;
    unetLr?: number | null;
  }) => Promise<void> | void;
}

export function LoraCapacityBar({ project, activePreset, busy, onUpdateConfig }: LoraCapacityBarProps) {
  const { t } = useI18n();
  const defaultDim = 32;
  const defaultAlpha = 16;
  const defaultConvDim = 16;
  const defaultConvAlpha = 8;
  const defaultLr = activePreset === "locon" ? 0.0002 : 0.0001;

  const [dimDraft, setDimDraft] = useState(String(project.networkDim ?? defaultDim));
  const [alphaDraft, setAlphaDraft] = useState(String(project.networkAlpha ?? defaultAlpha));
  const [convDimDraft, setConvDimDraft] = useState(String(project.convDim ?? defaultConvDim));
  const [convAlphaDraft, setConvAlphaDraft] = useState(String(project.convAlpha ?? defaultConvAlpha));
  const [lrDraft, setLrDraft] = useState(String(project.unetLr ?? defaultLr));

  useEffect(() => {
    setDimDraft(String(project.networkDim ?? defaultDim));
    setAlphaDraft(String(project.networkAlpha ?? defaultAlpha));
    setConvDimDraft(String(project.convDim ?? defaultConvDim));
    setConvAlphaDraft(String(project.convAlpha ?? defaultConvAlpha));
    setLrDraft(String(project.unetLr ?? defaultLr));
  }, [project.networkDim, project.networkAlpha, project.convDim, project.convAlpha, project.unetLr, defaultLr]);

  const effDim = project.networkDim ?? defaultDim;
  const effAlpha = project.networkAlpha ?? defaultAlpha;
  const effConvDim = project.convDim ?? defaultConvDim;
  const effConvAlpha = project.convAlpha ?? defaultConvAlpha;
  const effLr = project.unetLr ?? defaultLr;
  const hasCustom =
    project.networkDim != null ||
    project.networkAlpha != null ||
    project.convDim != null ||
    project.convAlpha != null ||
    project.unetLr != null;

  const pDim = Number(dimDraft);
  const pAlpha = Number(alphaDraft);
  const pConvDim = Number(convDimDraft);
  const pConvAlpha = Number(convAlphaDraft);
  const pLr = Number(lrDraft);

  const valid =
    Number.isInteger(pDim) &&
    pDim >= 4 &&
    pDim <= 256 &&
    Number.isInteger(pAlpha) &&
    pAlpha >= 1 &&
    pAlpha <= 256 &&
    Number.isInteger(pConvDim) &&
    pConvDim >= 1 &&
    pConvDim <= 128 &&
    Number.isInteger(pConvAlpha) &&
    pConvAlpha >= 1 &&
    pConvAlpha <= 128 &&
    Number.isFinite(pLr) &&
    pLr >= 1e-6 &&
    pLr <= 1e-2;

  const dirty =
    valid &&
    (pDim !== effDim ||
      pAlpha !== effAlpha ||
      (activePreset === "locon" && (pConvDim !== effConvDim || pConvAlpha !== effConvAlpha)) ||
      Math.abs(pLr - effLr) > 1e-8);

  const handleSave = () => {
    if (!valid) {
      return;
    }
    void onUpdateConfig({
      networkDim: pDim,
      networkAlpha: pAlpha,
      ...(activePreset === "locon" ? { convDim: pConvDim, convAlpha: pConvAlpha } : {}),
      unetLr: pLr,
    });
  };

  const handleReset = () => {
    void onUpdateConfig({
      networkDim: null,
      networkAlpha: null,
      convDim: null,
      convAlpha: null,
      unetLr: null,
    });
  };

  return (
    <Card className="px-4 py-1">
      <Disclosure
        defaultOpen={false}
        title={
          <span className="inline-flex flex-wrap items-center gap-2 font-semibold text-[var(--fg-primary)]">
            <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--fg-secondary)] shrink-0" />
            <span>{t("lora.capacity.title")}</span>
            <Badge variant="outline" className="tabular-mono">Dim {effDim} / Alpha {effAlpha}</Badge>
            {activePreset === "locon" ? (
              <Badge variant="outline" className="tabular-mono">Conv {effConvDim} / {effConvAlpha}</Badge>
            ) : null}
            <Badge variant="outline" className="tabular-mono">LR {effLr}</Badge>
          </span>
        }
        contentClassName="space-y-3 border-t border-[var(--border-hairline)] pt-3 text-xs"
      >
            <div className="grid grid-cols-2 gap-2.5">
              <div className="space-y-1">
                <label htmlFor="lora-cap-dim" className="block text-[11px] text-[var(--fg-secondary)]">Network Dim</label>
                <Input
                  id="lora-cap-dim"
                  type="number"
                  min={4}
                  max={256}
                  step={4}
                  disabled={busy}
                  value={dimDraft}
                  onChange={(e) => setDimDraft(e.target.value)}
                  className="h-7 tabular-mono text-[11px]"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="lora-cap-alpha" className="block text-[11px] text-[var(--fg-secondary)]">Network Alpha</label>
                <Input
                  id="lora-cap-alpha"
                  type="number"
                  min={1}
                  max={256}
                  step={1}
                  disabled={busy}
                  value={alphaDraft}
                  onChange={(e) => setAlphaDraft(e.target.value)}
                  className="h-7 tabular-mono text-[11px]"
                />
              </div>
              {activePreset === "locon" ? (
                <>
                  <div className="space-y-1">
                    <label htmlFor="lora-cap-conv-dim" className="block text-[11px] text-[var(--fg-secondary)]">Conv Dim</label>
                    <Input
                      id="lora-cap-conv-dim"
                      type="number"
                      min={1}
                      max={128}
                      step={2}
                      disabled={busy}
                      value={convDimDraft}
                      onChange={(e) => setConvDimDraft(e.target.value)}
                      className="h-7 tabular-mono text-[11px]"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="lora-cap-conv-alpha" className="block text-[11px] text-[var(--fg-secondary)]">Conv Alpha</label>
                    <Input
                      id="lora-cap-conv-alpha"
                      type="number"
                      min={1}
                      max={128}
                      step={1}
                      disabled={busy}
                      value={convAlphaDraft}
                      onChange={(e) => setConvAlphaDraft(e.target.value)}
                      className="h-7 tabular-mono text-[11px]"
                    />
                  </div>
                </>
              ) : null}
              <div className="space-y-1">
                <label htmlFor="lora-cap-lr" className="block text-[11px] text-[var(--fg-secondary)]">{t("lora.capacity.unetLr")}</label>
                <Input
                  id="lora-cap-lr"
                  type="number"
                  min={0.000001}
                  max={0.01}
                  step={0.00002}
                  disabled={busy}
                  value={lrDraft}
                  onChange={(e) => setLrDraft(e.target.value)}
                  className="h-7 tabular-mono text-[11px]"
                />
              </div>
            </div>

            <div className="space-y-2">
              <span className="block text-[11px] text-[var(--fg-muted)]">{t("lora.capacity.hint")}</span>
              <div className="flex items-center justify-end gap-2">
                <Button size="sm" variant="outline" disabled={busy || !hasCustom} onClick={handleReset}>
                  <RotateCcw className="h-3 w-3" />
                  {t("lora.capacity.reset")}
                </Button>
                <Button size="sm" variant={dirty ? "primary" : "secondary"} disabled={busy || !dirty || !valid} onClick={handleSave}>
                  <Save className="h-3.5 w-3.5" />
                  {t("lora.capacity.save")}
                </Button>
              </div>
            </div>
      </Disclosure>
    </Card>
  );
}
