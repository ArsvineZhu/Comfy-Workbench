import { useEffect, useState } from "react";
import * as Collapsible from "@radix-ui/react-collapsible";
import { ChevronRight, RotateCcw, Save, SlidersHorizontal } from "lucide-react";
import type { LoraConfigPatch, LoraPreset, LoraProjectConfig } from "@comfy-workbench/protocol";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import "@/styles/components/LoraCapacityBar.css";

interface LoraCapacityBarProps {
  config: LoraProjectConfig;
  activePreset: LoraPreset;
  busy: boolean;
  onUpdateConfig: (patch: LoraConfigPatch) => Promise<void> | void;
}

const LR_PRESETS = [
  { label: "1e-4", value: "0.0001", numeric: 0.0001 },
  { label: "2e-4", value: "0.0002", numeric: 0.0002 },
] as const;

export function LoraCapacityBar({
  config,
  activePreset,
  busy,
  onUpdateConfig,
}: LoraCapacityBarProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  const defaultDim = 32;
  const defaultAlpha = 16;
  const defaultConvDim = 16;
  const defaultConvAlpha = 8;
  const defaultLr = activePreset === "locon" ? 0.0002 : 0.0001;

  const [dimDraft, setDimDraft] = useState(String(config.networkDim ?? defaultDim));
  const [alphaDraft, setAlphaDraft] = useState(String(config.networkAlpha ?? defaultAlpha));
  const [convDimDraft, setConvDimDraft] = useState(String(config.convDim ?? defaultConvDim));
  const [convAlphaDraft, setConvAlphaDraft] = useState(String(config.convAlpha ?? defaultConvAlpha));
  const [lrDraft, setLrDraft] = useState(String(config.unetLr ?? defaultLr));

  useEffect(() => {
    setDimDraft(String(config.networkDim ?? defaultDim));
    setAlphaDraft(String(config.networkAlpha ?? defaultAlpha));
    setConvDimDraft(String(config.convDim ?? defaultConvDim));
    setConvAlphaDraft(String(config.convAlpha ?? defaultConvAlpha));
    setLrDraft(String(config.unetLr ?? defaultLr));
  }, [
    config.networkDim,
    config.networkAlpha,
    config.convDim,
    config.convAlpha,
    config.unetLr,
    defaultLr,
  ]);

  const effDim = config.networkDim ?? defaultDim;
  const effAlpha = config.networkAlpha ?? defaultAlpha;
  const effConvDim = config.convDim ?? defaultConvDim;
  const effConvAlpha = config.convAlpha ?? defaultConvAlpha;
  const effLr = config.unetLr ?? defaultLr;

  const isCustomized =
    effDim !== defaultDim ||
    effAlpha !== defaultAlpha ||
    (activePreset === "locon" &&
      (effConvDim !== defaultConvDim || effConvAlpha !== defaultConvAlpha)) ||
    Math.abs(effLr - defaultLr) > 1e-8;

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
      networkDim: defaultDim,
      networkAlpha: defaultAlpha,
      convDim: defaultConvDim,
      convAlpha: defaultConvAlpha,
      unetLr: defaultLr,
    });
  };

  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="lora-capacity">
      <Collapsible.Trigger type="button" className="lora-capacity__trigger">
        <div className="lora-capacity__header">
          <span className="lora-capacity__title-group">
            <SlidersHorizontal className="lora-capacity__icon" />
            <span className="lora-capacity__title">{t("lora.capacity.title")}</span>
          </span>
          <ChevronRight
            className={cn(
              "lora-capacity__chevron",
              open && "lora-capacity__chevron--open",
            )}
            strokeWidth={1.75}
          />
        </div>

        <div className="lora-capacity__strip-wrap" aria-hidden={open}>
          <div className="lora-capacity__strip-inner">
            <div
              className={cn(
                "lora-capacity__strip",
                activePreset !== "locon" && "lora-capacity__strip--two",
              )}
            >
              <div className="lora-capacity__cell">
                <span className="lora-capacity__cell-label">Dim / Alpha</span>
                <span className="tabular-mono lora-capacity__cell-value">
                  {effDim} / {effAlpha}
                </span>
              </div>
              {activePreset === "locon" ? (
                <div className="lora-capacity__cell">
                  <span className="lora-capacity__cell-label">Conv</span>
                  <span className="tabular-mono lora-capacity__cell-value">
                    {effConvDim} / {effConvAlpha}
                  </span>
                </div>
              ) : null}
              <div className="lora-capacity__cell">
                <span className="lora-capacity__cell-label">UNet LR</span>
                <span className="tabular-mono lora-capacity__cell-value">{effLr}</span>
              </div>
            </div>
          </div>
        </div>
      </Collapsible.Trigger>

      <Collapsible.Content className="motion-collapse">
        <div className="lora-capacity__body">
          <div className="lora-capacity__field">
            <div className="lora-capacity__field-head">
              <span>{t("lora.capacity.mainNetwork")}</span>
              <span className="tabular-mono">Dim / Alpha</span>
            </div>
            <div className="lora-capacity__pair">
              <div className="lora-capacity__input-wrap">
                <Input
                  id="lora-cap-dim"
                  aria-label="Network Dim"
                  type="number"
                  min={4}
                  max={256}
                  step={4}
                  disabled={busy}
                  value={dimDraft}
                  onChange={(e) => setDimDraft(e.target.value)}
                  className="h-7 tabular-mono text-xs"
                />
                <span className="lora-capacity__unit">Dim</span>
              </div>
              <span className="lora-capacity__slash">/</span>
              <div className="lora-capacity__input-wrap">
                <Input
                  id="lora-cap-alpha"
                  aria-label="Network Alpha"
                  type="number"
                  min={1}
                  max={256}
                  step={1}
                  disabled={busy}
                  value={alphaDraft}
                  onChange={(e) => setAlphaDraft(e.target.value)}
                  className="h-7 tabular-mono text-xs"
                />
                <span className="lora-capacity__unit">Alpha</span>
              </div>
            </div>
          </div>

          {activePreset === "locon" ? (
            <div className="lora-capacity__field">
              <div className="lora-capacity__field-head">
                <span>{t("lora.capacity.convLayer")}</span>
                <span className="tabular-mono">Conv</span>
              </div>
              <div className="lora-capacity__pair">
                <div className="lora-capacity__input-wrap">
                  <Input
                    id="lora-cap-conv-dim"
                    aria-label="Conv Dim"
                    type="number"
                    min={1}
                    max={128}
                    step={2}
                    disabled={busy}
                    value={convDimDraft}
                    onChange={(e) => setConvDimDraft(e.target.value)}
                    className="h-7 tabular-mono text-xs"
                  />
                  <span className="lora-capacity__unit">Dim</span>
                </div>
                <span className="lora-capacity__slash">/</span>
                <div className="lora-capacity__input-wrap">
                  <Input
                    id="lora-cap-conv-alpha"
                    aria-label="Conv Alpha"
                    type="number"
                    min={1}
                    max={128}
                    step={1}
                    disabled={busy}
                    value={convAlphaDraft}
                    onChange={(e) => setConvAlphaDraft(e.target.value)}
                    className="h-7 tabular-mono text-xs"
                  />
                  <span className="lora-capacity__unit">Alpha</span>
                </div>
              </div>
            </div>
          ) : null}

          <div className="lora-capacity__field">
            <label htmlFor="lora-cap-lr" className="lora-capacity__field-head">
              {t("lora.capacity.unetLr")}
            </label>
            <div className="lora-capacity__lr-row">
              <Input
                id="lora-cap-lr"
                type="number"
                min={0.000001}
                max={0.01}
                step={0.00002}
                disabled={busy}
                value={lrDraft}
                onChange={(e) => setLrDraft(e.target.value)}
                className="lora-capacity__lr-input h-7 tabular-mono text-xs"
              />
              {LR_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  disabled={busy}
                  data-active={Number.isFinite(pLr) && Math.abs(pLr - preset.numeric) < 1e-8}
                  className="tabular-mono lora-capacity__preset"
                  onClick={() => setLrDraft(preset.value)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          <div className="lora-capacity__footer">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || !isCustomized}
              onClick={handleReset}
            >
              <RotateCcw className="h-3 w-3" />
              {t("lora.capacity.reset")}
            </Button>
            <Button
              size="sm"
              variant={dirty ? "primary" : "secondary"}
              disabled={busy || !dirty || !valid}
              onClick={handleSave}
            >
              <Save className="h-3.5 w-3.5" />
              {t("lora.capacity.save")}
            </Button>
          </div>
        </div>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}
