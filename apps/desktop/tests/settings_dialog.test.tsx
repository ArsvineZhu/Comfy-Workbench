import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ConfigDescriptor, ConfigEntryView, ModelEntry } from "@comfy-workbench/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsDialog } from "@/domains/settings";
import { DEFAULT_APPEARANCE, extractAppearance } from "@/infra/appearance";
import { I18nProvider } from "@/infra/i18n";
import { configureTestTransport } from "@/infra/ipc";
import { createWorkbenchQueryClient } from "@/infra/query";
import { TooltipProvider } from "@/ui";

async function waitForCondition<T>(
  probe: () => T | null | undefined | false,
  timeoutMs = 2000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = probe();
    if (hit) return hit;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  const last = probe();
  if (last) return last;
  throw new Error("Timed out waiting for async UI condition");
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  configureTestTransport(undefined);
  document.body.innerHTML = "";
});

describe("Metadata-driven SettingsDialog, SettingControls, FontCombobox, and LLMSettingsPane", () => {
  it("aligns DEFAULT_APPEARANCE.tagFontSize with registry default 11 and extracts showTagTranslations", () => {
    expect(DEFAULT_APPEARANCE.tagFontSize).toBe(11);
    expect(extractAppearance([]).tagFontSize).toBe(11);
    expect(extractAppearance([]).showTagTranslations).toBe(true);
  });

  it("renders metadata-driven sub-groups, DurationControl, BytesControl, MultiChoiceControl, custom WidgetPreset, and slider commit-on-release", async () => {
    const schema: readonly ConfigDescriptor[] = [
      {
        key: "compute.defaultStageTiers",
        kind: "list",
        default: ["required", "styleLora", "characterLora"],
        choices: ["required", "styleLora", "characterLora", "optionalExtra"],
        carrier: "preferences",
        audience: "owner",
        effect: "immediate",
        impact: "Stage tiers",
        surface: "compute.routing",
        widget: "multiChoice",
      },
      {
        key: "compute.stager.freeReserveBytes",
        kind: "bytes",
        default: 8589934592,
        min: 0,
        max: 1099511627776,
        carrier: "preferences",
        audience: "owner",
        effect: "nextOperation",
        impact: "Reserve bytes",
        surface: "compute.staging",
      },
      {
        key: "lora.train.resolution",
        kind: "int",
        default: 1024,
        min: 256,
        max: 4096,
        step: 64,
        carrier: "preferences",
        audience: "owner",
        effect: "nextOperation",
        impact: "Resolution",
        surface: "lora.train",
        widget: "preset",
        presets: [512, 768, 1024, 1536],
        unit: "px",
      },
      {
        key: "vision.tagging.maxTags",
        kind: "int",
        default: 0,
        min: 0,
        max: 500,
        step: 1,
        carrier: "preferences",
        audience: "owner",
        effect: "immediate",
        impact: "Max tags",
        surface: "vision.tagging",
        widget: "exact",
      },
      {
        key: "vision.tagging.generalThreshold",
        kind: "float",
        default: 0,
        min: 0,
        max: 1,
        step: 0.05,
        carrier: "preferences",
        audience: "owner",
        effect: "immediate",
        impact: "Tag threshold",
        surface: "vision.tagging",
        widget: "slider",
      },
      {
        key: "auth.token.defaultExpiry",
        kind: "duration",
        default: "720h",
        min: 60,
        max: 31536000,
        carrier: "preferences",
        audience: "owner",
        effect: "nextOperation",
        impact: "Default expiry",
        surface: "security.tokens",
      },
    ];
    const entries: ConfigEntryView[] = schema.map((descriptor) => ({
      descriptor,
      value: descriptor.default,
      isDefault: true,
      pendingRestart: false,
    }));
    const setCalls: Array<{ key: string; value: unknown }> = [];
    configureTestTransport({
      callOp: async (name, input) => {
        if (name === "config.schema") return schema;
        if (name === "config.list") return [...entries];
        if (name === "system.fonts") return { fonts: ["Inter"] };
        if (name === "models.list") return { items: [] };
        if (name === "config.set") {
          const payload = input as { key: string; value: unknown };
          setCalls.push(payload);
          const idx = entries.findIndex((e) => e.descriptor.key === payload.key);
          if (idx >= 0) {
            entries[idx] = { ...entries[idx]!, value: payload.value, isDefault: false };
          }
          return {
            key: payload.key,
            value: payload.value,
            effect: "immediate",
            pendingRestart: false,
          };
        }
        return {};
      },
    });

    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <QueryClientProvider client={createWorkbenchQueryClient()}>
          <I18nProvider locale="en-US">
            <TooltipProvider>
              <SettingsDialog open={true} onOpenChange={() => {}} initialSection="compute" />
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const reserveInput = await waitForCondition(() =>
      document.body.querySelector<HTMLInputElement>(
        "[data-config-key='compute.stager.freeReserveBytes'] input[type='number']",
      ),
    );
    expect(reserveInput.value).toBe("8");

    const subTabStaging = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>("button"),
    ).find((b) => b.textContent?.includes("Transfer & Storage"));
    expect(subTabStaging).toBeTruthy();
    await act(async () => {
      subTabStaging?.click();
    });
    expect(document.body.querySelector("[data-config-key='compute.defaultStageTiers']")).toBeNull();
    expect(
      document.body.querySelector("[data-config-key='compute.stager.freeReserveBytes']"),
    ).toBeTruthy();

    const subTabAll = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent === "All",
    );
    await act(async () => {
      subTabAll?.click();
    });

    const optionalChip = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        "[data-config-key='compute.defaultStageTiers'] button.settings-chip",
      ),
    ).find((b) => b.textContent?.includes("Optional Extras"));
    expect(optionalChip).toBeTruthy();
    await act(async () => {
      optionalChip?.click();
    });
    expect(setCalls).toContainEqual({
      key: "compute.defaultStageTiers",
      value: ["required", "styleLora", "characterLora", "optionalExtra"],
    });

    const reserveInput2 = document.body.querySelector<HTMLInputElement>(
      "[data-config-key='compute.stager.freeReserveBytes'] input[type='number']",
    )!;
    await act(async () => {
      setInputValue(reserveInput2, "16");
      reserveInput2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(setCalls).toContainEqual({
      key: "compute.stager.freeReserveBytes",
      value: 17179869184,
    });

    // Switch to LoRA section: verify "1024 px" preset AND unlock custom [min, max] value 1280
    const loraNav = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(".settings-dialog__nav-btn"),
    ).find((b) => b.textContent?.includes("LoRA"));
    await act(async () => {
      loraNav?.click();
    });
    const resRow = await waitForCondition(() =>
      document.body.querySelector<HTMLElement>("[data-config-key='lora.train.resolution']"),
    );
    expect(resRow.textContent).toContain("1024 px");
    const resTrigger = resRow.querySelector<HTMLButtonElement>("button")!;
    await act(async () => {
      resTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const customOption = await waitForCondition(() =>
      Array.from(document.body.querySelectorAll<HTMLElement>("[role='option']")).find((el) =>
        el.textContent?.includes("Custom"),
      ),
    );
    await act(async () => {
      customOption.click();
    });
    const customResInput = await waitForCondition(() =>
      resRow.querySelector<HTMLInputElement>("input[type='number']"),
    );
    await act(async () => {
      setInputValue(customResInput, "1280");
      customResInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(setCalls).toContainEqual({ key: "lora.train.resolution", value: 1280 });

    // Switch to Vision section: test out-of-bounds "-5" blur snap-back when already at min (0)
    // and slider drag without mid-drag config.set
    const visionNav = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(".settings-dialog__nav-btn"),
    ).find((b) => b.textContent?.includes("Vision"));
    await act(async () => {
      visionNav?.click();
    });
    const exactRow = await waitForCondition(() =>
      document.body.querySelector<HTMLElement>("[data-config-key='vision.tagging.maxTags']"),
    );
    const threshRow = await waitForCondition(() =>
      document.body.querySelector<HTMLElement>(
        "[data-config-key='vision.tagging.generalThreshold']",
      ),
    );
    const threshNumberInput = exactRow.querySelector<HTMLInputElement>("input[type='number']")!;
    expect(threshNumberInput.value).toBe("0");
    await act(async () => {
      setInputValue(threshNumberInput, "-5");
      threshNumberInput.dispatchEvent(new FocusEvent("blur", { bubbles: true }));
      threshNumberInput.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(threshNumberInput.value).toBe("0");

    const rangeInput = threshRow.querySelector<HTMLInputElement>("input[type='range']")!;
    const beforeSliderCalls = setCalls.filter(
      (c) => c.key === "vision.tagging.generalThreshold",
    ).length;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(rangeInput, "0.45");
      rangeInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(setCalls.filter((c) => c.key === "vision.tagging.generalThreshold").length).toBe(
      beforeSliderCalls,
    );
    await act(async () => {
      rangeInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(setCalls).toContainEqual({
      key: "vision.tagging.generalThreshold",
      value: 0.45,
    });

    // Switch to Security & Tokens section and verify DurationControl 720h -> 30d and 2d -> 48h
    const secNav = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(".settings-dialog__nav-btn"),
    ).find((b) => b.textContent?.includes("Security & Tokens"));
    await act(async () => {
      secNav?.click();
    });
    const expiryInput = await waitForCondition(() =>
      document.body.querySelector<HTMLInputElement>(
        "[data-config-key='auth.token.defaultExpiry'] input[type='number']",
      ),
    );
    expect(expiryInput.value).toBe("30");
    await act(async () => {
      setInputValue(expiryInput, "2");
      expiryInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(setCalls).toContainEqual({
      key: "auth.token.defaultExpiry",
      value: "48h",
    });

    await act(async () => root.unmount());
  });

  it("handles FontCombobox system/custom modes, LLM defaults & failure state, search matching LLM & modelPicker, and open/close state reset", async () => {
    const schema: readonly ConfigDescriptor[] = [
      {
        key: "appearance.uiFontFamily",
        kind: "string",
        default: "Inter",
        carrier: "preferences",
        audience: "owner",
        effect: "immediate",
        impact: "UI font",
        surface: "appearance.typography",
        widget: "font",
      },
      {
        key: "compute.defaultStageExtras",
        kind: "list",
        default: [],
        carrier: "preferences",
        audience: "owner",
        effect: "immediate",
        impact: "Optional stage extras",
        surface: "compute.routing",
        widget: "modelPicker",
      },
    ];
    const entries: ConfigEntryView[] = schema.map((d) => ({
      descriptor: d,
      value: d.default,
      isDefault: true,
      pendingRestart: false,
    }));
    const optionalModel: ModelEntry = {
      spec: {
        id: "opt_detail_lora",
        dest: "models/loras",
        saveAs: "detail_tweaker_xl.safetensors",
        source: "hf",
        group: "loras",
        tier: "optionalExtra",
        bytes: 48_000_000,
        sha256: "sha_opt",
        installed: true,
        verified: true,
      },
      updatedAt: "2026-12-15T00:00:00Z",
    };
    const setCalls: Array<{ key: string; value: unknown }> = [];
    let modelsListRequested = 0;

    configureTestTransport({
      callOp: async (name, input) => {
        if (name === "config.schema") return schema;
        if (name === "config.list") return [...entries];
        if (name === "system.fonts") return { fonts: ["Inter", "Sarasa UI SC"] };
        if (name === "models.list") {
          modelsListRequested += 1;
          return { items: [optionalModel] };
        }
        if (name === "llm.settings.get") {
          return {
            enabled: true,
            endpoint: "https://api.openai.com/v1",
            model: "",
            hasApiKey: false,
          };
        }
        if (name === "llm.testConnection") {
          return { ok: false, model: "gpt-4o-mini" };
        }
        if (name === "config.set") {
          const payload = input as { key: string; value: unknown };
          setCalls.push(payload);
          return {
            key: payload.key,
            value: payload.value,
            effect: "immediate",
            pendingRestart: false,
          };
        }
        return {};
      },
    });

    let setDialogProps: ((next: { open: boolean; section: string }) => void) | null = null;
    function Harness() {
      const [state, setState] = useState({ open: true, section: "appearance" });
      setDialogProps = setState;
      return (
        <SettingsDialog
          open={state.open}
          onOpenChange={(open) => setState((prev) => ({ ...prev, open }))}
          initialSection={state.section}
        />
      );
    }

    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <QueryClientProvider client={createWorkbenchQueryClient()}>
          <I18nProvider locale="en-US">
            <TooltipProvider>
              <Harness />
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    // FontCombobox: clicking "Custom…" enters custom search without calling config.set("custom"),
    // and clicking "System Default" sends "system" (never "").
    const fontRow = await waitForCondition(() =>
      document.body.querySelector<HTMLElement>("[data-config-key='appearance.uiFontFamily']"),
    );
    await act(async () => {
      fontRow.querySelector<HTMLButtonElement>("button")?.click();
    });
    const customPresetBtn = await waitForCondition(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>(".font-picker__option")).find(
        (b) => b.textContent?.includes("Custom"),
      ),
    );
    await act(async () => {
      customPresetBtn.click();
    });
    expect(setCalls.some((c) => c.value === "custom")).toBe(false);
    expect(document.body.querySelector(".font-picker__popover")).not.toBeNull();

    const interOptionBtn = await waitForCondition(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>(".font-picker__option")).find(
        (b) => b.textContent?.trim() === "Inter",
      ),
    );
    await act(async () => {
      interOptionBtn.click();
    });
    expect(setCalls).toContainEqual({ key: "appearance.uiFontFamily", value: "Inter" });

    await act(async () => {
      fontRow.querySelector<HTMLButtonElement>("button")?.click();
    });
    const systemPresetBtn = await waitForCondition(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>(".font-picker__option")).find(
        (b) => b.textContent?.includes("System Sans"),
      ),
    );
    await act(async () => {
      systemPresetBtn.click();
    });
    expect(setCalls).toContainEqual({ key: "appearance.uiFontFamily", value: "system" });
    expect(setCalls.some((c) => c.value === "")).toBe(false);

    // Searching "extra" from Appearance tab enables models.list and renders optionalExtra model
    const searchInput = document.body.querySelector<HTMLInputElement>(
      ".settings-dialog__header input",
    )!;
    await act(async () => {
      setInputValue(searchInput, "extra");
    });
    await waitForCondition(() =>
      document.body.textContent?.includes("detail_tweaker_xl.safetensors"),
    );
    expect(modelsListRequested).toBeGreaterThan(0);

    // Searching "openai" matches LLM Intelligence section and verifies registry defaults + red error banner
    await act(async () => {
      setInputValue(searchInput, "openai");
    });
    const llmModelInput = await waitForCondition(() =>
      document.body.querySelector<HTMLInputElement>("#llm-model-input"),
    );
    expect(llmModelInput.value).toBe("gpt-4o-mini");
    const timeoutInput = document.body.querySelector<HTMLInputElement>("#llm-timeout-input")!;
    const tempInput = document.body.querySelector<HTMLInputElement>("#llm-temp-input")!;
    expect(timeoutInput.value).toBe("12");
    expect(tempInput.value).toBe("0.2");

    const testBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Test Connection"),
    )!;
    await act(async () => {
      testBtn.click();
    });
    const statusBanner = await waitForCondition(() =>
      document.body.querySelector<HTMLElement>("[data-testid='llm-test-feedback']"),
    );
    expect(statusBanner.getAttribute("data-status")).toBe("error");

    // Closing and reopening with initialSection="compute" resets search and lands on Compute
    await act(async () => {
      setDialogProps?.({ open: false, section: "appearance" });
    });
    await act(async () => {
      setDialogProps?.({ open: true, section: "compute" });
    });
    const reopenedSearch = await waitForCondition(() =>
      document.body.querySelector<HTMLInputElement>(".settings-dialog__header input"),
    );
    expect(reopenedSearch.value).toBe("");
    expect(
      document.body.querySelector("[data-config-key='compute.defaultStageExtras']"),
    ).not.toBeNull();

    await act(async () => root.unmount());
  });
});
