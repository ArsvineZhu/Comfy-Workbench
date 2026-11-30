import "../ui/tokens.css";
import "../ui/primitives.css";
import { createApp, h, ref, shallowRef, watch } from "vue";
import { agentMode, setAgentMode } from "../ax/agentBridge";
import type { DocumentStore } from "../document/types";
import PromptIDEPanel from "../editor/PromptIDEPanel.vue";
import { applyTheme, setThemeOverride, type PieTheme } from "../ui/theme";
import { createFixtureFreeze, installDevPreviewBackend, type FixtureKind } from "./mockHost";

type SurfaceMode = "desktop" | "sidebar" | "dialog" | "mobile";

function parseSurfaceMode(value: string): SurfaceMode {
  return value === "sidebar" || value === "dialog" || value === "mobile" ? value : "desktop";
}

function parseTheme(value: string): PieTheme {
  return value === "light" ? "light" : "dark";
}

function parseFixtureKind(value: string): FixtureKind {
  return value === "asset-tokens" || value === "raw-v4" || value === "empty" ? value : "portrait-9";
}

async function boot() {
  const initial = await createFixtureFreeze("portrait-9");
  const { createStore } = installDevPreviewBackend(initial);

  const surface = ref<SurfaceMode>("desktop");
  const theme = ref<PieTheme>("dark");
  const fixture = ref<FixtureKind>("portrait-9");
  const store = shallowRef<DocumentStore>(createStore(initial));

  const rootEl = document.getElementById("preview-root");
  if (!rootEl) throw new Error("Missing #preview-root element");

  async function loadFixture(kind: FixtureKind) {
    fixture.value = kind;
    const freeze = await createFixtureFreeze(kind);
    store.value = createStore(freeze);
  }

  watch(theme, (value) => {
    setThemeOverride(value);
    applyTheme(document.documentElement, value);
    applyTheme(rootEl, value);
  }, { immediate: true });

  const PreviewShell = {
    setup() {
      return () => h("div", { class: "preview-studio", "data-pie-theme": theme.value }, [
        h("header", { class: "preview-toolbar" }, [
          h("div", { class: "preview-brand" }, [
            h("strong", "ComfyUI Prompt IDE · Visual Studio"),
            h("span", { class: "preview-subtitle" }, "Apple HIG & AX Preview Harness"),
          ]),
          h("div", { class: "preview-controls" }, [
            h("label", { class: "preview-select" }, [
              h("span", "布局"),
              h("select", {
                value: surface.value,
                onChange: (e: Event) => { surface.value = parseSurfaceMode((e.target as HTMLSelectElement).value); },
              }, [
                h("option", { value: "desktop" }, "App Mode 桌面"),
                h("option", { value: "dialog" }, "扩大编辑弹窗 (1160px)"),
                h("option", { value: "sidebar" }, "侧栏窄屏 (380px)"),
                h("option", { value: "mobile" }, "移动端 (390px)"),
              ]),
            ]),
            h("label", { class: "preview-select" }, [
              h("span", "主题"),
              h("select", {
                value: theme.value,
                onChange: (e: Event) => { theme.value = parseTheme((e.target as HTMLSelectElement).value); },
              }, [
                h("option", { value: "dark" }, "Dark Studio"),
                h("option", { value: "light" }, "Light Studio"),
              ]),
            ]),
            h("label", { class: "preview-select" }, [
              h("span", "示例作品"),
              h("select", {
                value: fixture.value,
                onChange: (e: Event) => { void loadFixture(parseFixtureKind((e.target as HTMLSelectElement).value)); },
              }, [
                h("option", { value: "portrait-9" }, "人像 9 分组（含中文词条）"),
                h("option", { value: "asset-tokens" }, "多资产词条实例"),
                h("option", { value: "raw-v4" }, "原始未整理长文本"),
                h("option", { value: "empty" }, "空白作品"),
              ]),
            ]),
            h("button", {
              type: "button",
              class: "preview-ax-btn",
              "aria-pressed": agentMode.value,
              onClick: () => setAgentMode(!agentMode.value),
            }, agentMode.value ? "AX Agent 模式: 开" : "AX Agent 模式: 关"),
          ]),
        ]),
        h("main", { class: `preview-stage surface-${surface.value}` }, [
          h("div", { class: "preview-canvas-frame" }, [
            h("div", { class: "prompt-ide", "data-pie-theme": theme.value }, [
              h(PromptIDEPanel, {
                key: store.value.session.document.id,
                store: store.value,
                expanded: surface.value === "desktop" || surface.value === "dialog",
                surface: surface.value === "desktop" ? "app" : undefined,
                showGenerate: true,
                onRequestGenerate: () => {},
              }),
            ]),
          ]),
        ]),
      ]);
    },
  };

  const style = document.createElement("style");
  style.textContent = `
    html, body { margin: 0; padding: 0; min-block-size: 100%; background: var(--pie-bg, #161618); color: var(--pie-text, #f5f5f7); font-family: var(--pie-font-ui, system-ui, sans-serif); }
    .preview-studio { min-block-size: 100dvh; display: grid; grid-template-rows: auto minmax(0, 1fr); background: var(--pie-well); }
    .preview-toolbar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.75rem;
      padding: 0.625rem 1rem; background: var(--pie-surface); border-block-end: 1px solid var(--pie-border);
    }
    .preview-brand { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.5rem; }
    .preview-subtitle { font-size: 0.75rem; color: var(--pie-text-secondary); }
    .preview-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
    .preview-select { display: inline-flex; align-items: center; gap: 0.375rem; font-size: 0.8125rem; color: var(--pie-text-secondary); }
    .preview-select select, .preview-ax-btn {
      padding: 0.3125rem 0.625rem; border-radius: 8px; border: 1px solid var(--pie-border-strong);
      background: var(--pie-control); color: var(--pie-text); font: inherit; font-size: 0.8125rem; cursor: pointer;
    }
    .preview-ax-btn[aria-pressed="true"] {
      background: var(--pie-accent-surface); border-color: var(--pie-accent-border); color: var(--pie-accent-text); font-weight: 600;
    }
    .preview-stage { display: grid; place-items: start center; padding: 1rem; overflow: auto; }
    .preview-canvas-frame {
      inline-size: 100%; max-inline-size: 1180px; border-radius: 16px;
      border: 1px solid var(--pie-border-strong); background: var(--pie-bg); box-shadow: var(--pie-shadow-lg); overflow: hidden;
    }
    .surface-sidebar .preview-canvas-frame { max-inline-size: 380px; }
    .surface-mobile .preview-canvas-frame { max-inline-size: 390px; }
    .surface-desktop .preview-canvas-frame { max-inline-size: 1060px; }
    .surface-dialog .preview-canvas-frame { max-inline-size: 1160px; }
    .preview-canvas-frame .prompt-ide { padding: 1rem; }
  `;
  document.head.appendChild(style);
  createApp(PreviewShell).mount(rootEl);
}

void boot();
