// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { LoraProjectItemDto, WatermarkRegionRect } from "@comfy-workbench/protocol";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { hubCatalog } from "@/i18n/hubCatalog";
import { LoraCaptionEditorDialog } from "./LoraCaptionEditorDialog";

vi.mock("@/hooks/useKeywordSearch", () => ({
  useKeywordSearch: () => [],
}));

vi.mock("@/hooks/useTagTranslations", () => ({
  useShowTagTranslations: () => false,
  useTagTranslations: () => () => null,
}));

vi.mock("@/components/WatermarkRegionEditor", () => ({
  WatermarkRegionEditor: ({
    rects,
    onChange,
  }: {
    rects: WatermarkRegionRect[];
    onChange: (next: WatermarkRegionRect[]) => void;
  }) => (
    <div>
      <output data-testid="draft-masks-json">{JSON.stringify(rects)}</output>
      <button
        type="button"
        data-testid="accept-watermark-candidate"
        onClick={() => onChange([...rects, { x: 0.7, y: 0.8, w: 0.2, h: 0.1 }])}
      >
        Accept Candidate
      </button>
    </div>
  ),
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function makeItem(overrides: Partial<LoraProjectItemDto> = {}): LoraProjectItemDto {
  return {
    sha256: "a".repeat(64),
    groupFolder: "default",
    width: 1024,
    height: 1024,
    effectiveCaption: "1girl, solo",
    autoTags: ["1girl", "solo"],
    watermarkCandidates: 1,
    excluded: false,
    maskRects: [],
    isNsfw: false,
    redacted: false,
    mediaUrl: "/api/media/blob/aaa",
    thumbUrl: "/api/media/thumb/aaa",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function setNativeTextareaValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("LoraCaptionEditorDialog draft preservation", () => {
  it("preserves unsaved draftText and draftMasks when item refreshes with a new reference for the same sha256", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const onSaveCaption = vi.fn().mockResolvedValue(undefined);
    const onSaveMasks = vi.fn().mockResolvedValue(undefined);
    const renderNode = (item: LoraProjectItemDto): ReactElement => (
      <QueryClientProvider client={client}>
        <I18nProvider locale="en-US" messages={hubCatalog}>
          <TooltipProvider>
            <LoraCaptionEditorDialog
              open={true}
              item={item}
              itemIndex={0}
              totalCount={2}
              busy={false}
              quickTagGroups={null}
              onOpenChange={vi.fn()}
              onNavigate={vi.fn()}
              onSaveCaption={onSaveCaption}
              onSaveMasks={onSaveMasks}
              onSaveQuickTagGroups={vi.fn().mockResolvedValue(true)}
              onToggleExclude={vi.fn().mockResolvedValue(undefined)}
              onDeleteItem={vi.fn().mockResolvedValue(undefined)}
              onAddToBlacklist={vi.fn()}
            />
          </TooltipProvider>
        </I18nProvider>
      </QueryClientProvider>
    );

    try {
      const initialItem = makeItem({ watermarkCandidates: 1, maskRects: [] });
      await act(async () => {
        root.render(renderNode(initialItem));
      });
      await flush();

      const textarea = document.querySelector<HTMLTextAreaElement>("#lora-caption-textarea");
      expect(textarea?.value).toBe("1girl, solo");

      // User adds an unsaved tag and accepts a watermark candidate region.
      await act(async () => {
        if (textarea) {
          setNativeTextareaValue(textarea, "1girl, solo, blue_eyes");
        }
      });
      const acceptBtn = document.querySelector<HTMLButtonElement>('[data-testid="accept-watermark-candidate"]');
      expect(acceptBtn).not.toBeNull();
      await act(async () => {
        acceptBtn?.click();
      });
      await flush();

      expect(document.querySelector<HTMLTextAreaElement>("#lora-caption-textarea")?.value).toBe(
        "1girl, solo, blue_eyes",
      );
      expect(document.querySelector('[data-testid="draft-masks-json"]')?.textContent).toBe(
        JSON.stringify([{ x: 0.7, y: 0.8, w: 0.2, h: 0.1 }]),
      );

      // Simulate query invalidation after detect() / dismiss(): fresh item ref & fresh maskRects array,
      // updated watermarkCandidates, same sha256, unchanged saved caption and saved masks.
      const refreshedSameItem = makeItem({
        watermarkCandidates: 0,
        maskRects: [],
        updatedAt: "2026-01-01T00:05:00Z",
      });
      await act(async () => {
        root.render(renderNode(refreshedSameItem));
      });
      await flush();

      expect(document.querySelector<HTMLTextAreaElement>("#lora-caption-textarea")?.value).toBe(
        "1girl, solo, blue_eyes",
      );
      expect(document.querySelector('[data-testid="draft-masks-json"]')?.textContent).toBe(
        JSON.stringify([{ x: 0.7, y: 0.8, w: 0.2, h: 0.1 }]),
      );

      // Saving persists both the unsaved caption and unsaved mask rects.
      const saveBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
        .find((b) => b.textContent?.trim() === "Save");
      expect(saveBtn).toBeDefined();
      expect(saveBtn?.disabled).toBe(false);
      await act(async () => {
        saveBtn?.click();
      });
      await flush();

      expect(onSaveCaption).toHaveBeenCalledWith(initialItem.sha256, "1girl, solo, blue_eyes");
      expect(onSaveMasks).toHaveBeenCalledWith(initialItem.sha256, [{ x: 0.7, y: 0.8, w: 0.2, h: 0.1 }]);

      // Navigating to a different sha256 resets both drafts to the new item's saved state.
      const nextItem = makeItem({
        sha256: "b".repeat(64),
        effectiveCaption: "scenery, sunset",
        autoTags: ["scenery", "sunset"],
        maskRects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.15 }],
      });
      await act(async () => {
        root.render(renderNode(nextItem));
      });
      await flush();

      expect(document.querySelector<HTMLTextAreaElement>("#lora-caption-textarea")?.value).toBe("scenery, sunset");
      expect(document.querySelector('[data-testid="draft-masks-json"]')?.textContent).toBe(
        JSON.stringify([{ x: 0.1, y: 0.2, w: 0.3, h: 0.15 }]),
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
