# Unified Studio & Hub Architecture Specification

> Date: 2026-12-04
> Authoritative repository: `C:\Users\Arsvine\ComfyUI\comfy-kit`

## 1. Architectural Direction

This redesign unifies ComfyStudio and Prompt Studio into a single full-stack application while converting ComfyUI into a pure headless execution backend:

- **Unified Frontend (`apps/desktop`)**: One React 19 + TypeScript + Tailwind CSS v4 codebase targeting both Tauri v2 desktop and standard Web browsers. Top-level segmented switching organizes the app into two spaces:
  - **Studio** (`/studio`): Full-width 3-column creative workspace for structured prompt authoring (collection 3-layer inheritance, scene composition, offline bilingual/conflict/spellcheck Worker, quick model/parameter popovers, pure-black live preview stage, collapsible workflow inspector, gallery, model library, and tag discovery).
  - **Hub** (`/hub/*`): 212px collapsible source-list sidebar and 4 operational views (`VisionView`, `RunHistoryView`, `LoraView`, `ComputeView`) for vision analysis, SQLite run history & prompt diffing, SDXL LoRA/LoCon training orchestration, and local/Colab instance lifecycle.
- **Unified Python Control Plane (`src/comfy_studio`)**: Local HTTP server (`StudioServer`) serving static Web SPA assets (`apps/desktop/dist/`), all `/api/studio/*` endpoints, `/api/history/*`, `/api/assets/*`, `/api/vision/*`, `/api/lora/*`, `/api/compute/*`, and SSE live streaming (`/api/studio/events`), backed by WAL-mode `studio.sqlite3` and a `websocket-client` bridge (`ComfyEventBridge`) connected to whichever local or Colab ComfyUI instance is active.
- **Headless Inference Node Pack (`custom_nodes/ComfyUI-Prompt-IDE`)**: Stripped down to the 7 ComfyUI custom nodes (`PromptIDE`, `PromptIDEWorkflowModes`, `PromptIDEImagePlacement`, `PromptIDEImageDesaturate`, `PromptIDELoraBlockWeight`, `PromptIDESkinLightingGrade`, `PromptIDEStyleRefSanitize`) and the `on_prompt` hook required for `PromptIDEWorkflowModes` graph normalization and PNG metadata scrubbing. All Vue frontend sources, built web bundles, HTTP routes, `ax/`, `services/semantic/`, and `user/prompt-ide/` persistence are removed.

Repository directory/package renaming (`comfy-kit`, `src/comfy_kit`, `src/comfy_studio`, `apps/desktop`, `custom_nodes/ComfyUI-Prompt-IDE`) is intentionally deferred until this unification passes full verification.

## 2. Design System Synthesis

1. **Apple Human Interface Guidelines (`developer.apple.com/design/human-interface-guidelines`)**:
   - **Strict Two-Layer Material Discipline**: Translucent frosted glass (`.surface-glass`: `saturate(180%) blur(20px)`) is restricted exclusively to structural navigation chrome (44px top toolbar, modals, popovers, dropdown/context menus, and floating `TerminalTray`). Solid high-contrast semantic surfaces back all primary content cards, prompt chips, lists, and forms.
   - **macOS Window Grammar**: Collapsible leading source-list sidebar, quiet borderless top toolbar with automatic responsive compaction, toggleable trailing inspector with hairline disclosure groups, single non-nested popovers with light dismiss, scroll-edge continuity.
   - **Semantic Hierarchy**: Four-level label hierarchy (`--fg-primary` through `--fg-quaternary`), distinct Base vs Elevated dark surface tiers, dynamic focus rings, and system reduced-motion support.

2. **Apple `DESIGN.md` (`getdesign.md/apple/design-md`)**:
   - **Light Canvas**: Warm off-white Parchment (`#f5f5f7`), Pure White cards (`#ffffff`), Pearl controls (`#fafafc`), 1px `#e0e0e0` hairlines, Near-Black Ink (`#1d1d1f`), Action Blue (`#0066cc`) / Focus Blue (`#0071e3`).
   - **Dark Canvas**: Base Void (`#111113`), Sidebar (`rgba(28, 28, 30, 0.84)`), Surface Tile L1 (`#1c1c1e`) & L2 (`#272729`), Subtle Well (`#252527`), Pure Black (`#000000`) exclusively behind generated artwork/preview stage, White ink (`#ffffff`), Muted secondary (`#cccccc`), Sky Link Blue (`#2997ff`).
   - **Typography & Elevation**: SF Pro Display tight negative tracking on titles, SF Pro Text on body/controls, tabular monospace on numeric metrics (`steps`, dimensions, elapsed timers), capsule-pill primary CTAs, zero decorative gradients, whisper-soft shadow restricted to floating overlays and resting product artwork.
   - Preserves existing user-selectable surface palettes (`default`, `slate`, `warm`, `oled`), accents, and font preferences.

3. **Darwin UI (`darwin-ui.mandalsuraj.com/docs`)**:
   - Source-level React 19 UI primitives combining `framer-motion` spring physics (sliding capsule segmented indicator via `layoutId`, crisp press response, animated sidebar/disclosure transitions) with Radix UI accessible overlays (`Dialog`, `DropdownMenu`, `ContextMenu`, `Popover`, `Select`, `Slider`, `Switch`, `Tooltip`) styled cleanly with `.surface-glass` and semantic tokens, avoiding unused third-party weight bloat (`recharts`, `react-day-picker`, markdown editors).

## 3. Data Flow & Dual-Runtime Support

- **Desktop & Browser Parity**: `apps/desktop/src/lib/platform.ts` detects Tauri IPC (`isTauriRuntime()`). Tauri uses local bearer tokens, native clipboard/screen capture, and folder opening. Browser mode serves from `http://127.0.0.1:8765` (or configured `--port` / `--host`) over same-origin HTTP, handles token bootstrap via `#token=` or `HttpOnly` cookie redirects, and falls back to Web Clipboard and `<input type="file">` while hiding desktop-only buttons.
- **ComfyUI Backend Proxy & Live Preview**: `src/comfy_studio/studio/comfy_bridge.py` connects to local or Colab-tunneled ComfyUI instances using standard `/object_info`, `/prompt`, `/queue`, `/interrupt`, `/history`, `/upload/image`, `/view`, and `/ws`. WebSocket text messages and binary latent preview frames flow through `ComfyEventBridge` to frontend `EventSource` subscribers on `/api/studio/events`. Completed runs are automatically archived with content-addressed output blobs into `studio.sqlite3`.
- **Single Bilingual Tag Source**: `data/tags/` builds one canonical `compact-v1` `tags.json` in `apps/desktop/src/studio/integrations/keyword/data/tags.json`, powering both the Studio offline Web Worker and Hub `TagTranslator` fallback.
- **Legacy Export Isolation**: Blind legacy export (`scripts/export_legacy_prompts.py`) remains strictly offline/CLI-only so private user prompt files are never read during normal Studio execution or automated tests.

## 4. Cleanup Inventory

Removed from `custom_nodes/ComfyUI-Prompt-IDE/` and `comfy_kit` / `comfy_studio`:
- `custom_nodes/ComfyUI-Prompt-IDE/{frontend,web,contracts,services,data,fixtures,docs/ax-agent-manual.md}`
- `custom_nodes/ComfyUI-Prompt-IDE/prompt_ide/{ax,library,media,workflows,integrations,history/routes.py,history/reconcile.py,history/repository.py,app_routes.py,http.py,storage.py,validation.py}`
- `src/comfy_studio/api/runtime_bridge.py::push_prompt` and legacy `/api/prompt-hub/*` sync/push/works shell (replaced by `/api/history/runs`)
- `persist_prompt_ide`, `--no-persist-ide`, `/api/prompt-ide/integrations/status` check in `comfy_kit/verifier.py`, and Colab `user/prompt-ide` Drive symlinking
