import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../../src/infra/i18n";
import { WorkspaceNavigationProvider } from "../../src/infra/navigation";
import { WorkbenchEventSync } from "../../src/infra/query";
import { SafetyShieldProvider, TooltipProvider } from "../../src/ui";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView ??= () => {};

export interface MountedHarness {
  readonly container: HTMLDivElement;
  readonly flush: () => Promise<void>;
  readonly clickText: (needle: string, excludeTabs?: boolean) => Promise<void>;
  readonly unmount: () => Promise<void>;
}

export async function mountDomainView(ui: ReactElement): Promise<MountedHarness> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const flush = async () => {
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  };
  await act(async () => {
    root.render(
      <I18nProvider locale="en-US">
        <TooltipProvider delayDuration={0}>
          <SafetyShieldProvider>
            <WorkspaceNavigationProvider initialTab="vision">
              <QueryClientProvider client={qc}>
                <WorkbenchEventSync />
                {ui}
              </QueryClientProvider>
            </WorkspaceNavigationProvider>
          </SafetyShieldProvider>
        </TooltipProvider>
      </I18nProvider>,
    );
  });
  await flush();
  return {
    container,
    flush,
    clickText: async (needle: string, excludeTabs = false) => {
      const sel = excludeTabs
        ? 'button:not([role="tab"]), [role="menuitem"]'
        : 'button, [role="menuitem"]';
      const btn = Array.from(document.body.querySelectorAll<HTMLElement>(sel)).find((b) =>
        b.textContent?.includes(needle),
      );
      await act(async () => {
        if (btn) {
          btn.focus();
          if (btn.getAttribute("aria-haspopup") === "menu") {
            btn.dispatchEvent(
              new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowDown" }),
            );
          } else {
            btn.click();
          }
        }
      });
      await flush();
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}
