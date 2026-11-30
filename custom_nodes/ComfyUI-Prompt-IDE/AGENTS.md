# ComfyUI-Prompt-IDE — Repository Guide (AX & Engineering)

## Quick Commands

Run these commands from `comfy-kit/custom_nodes/ComfyUI-Prompt-IDE`. The Kit checkout is the source for the runtime installed in local ComfyUI and Colab.

- **Full Verification (Python Lint + Strict Typecheck + Unit Tests + Tag Dict + Frontend Strict Typecheck + Vitest + Vite Build + Web Bundle Check):** Set `$comfyPython` to the host's Python executable and `$comfyRoot` to the directory containing ComfyUI's `main.py`.
  ```powershell
  & $comfyPython scripts/verify.py --comfy-root $comfyRoot
  ```
  Pass `--json` for structured machine output, or `--skip-build` for fast test-only loops.

- **Standalone Frontend Visual Dev Preview (No ComfyUI server needed):**
  ```powershell
  pnpm --dir frontend run dev --host 127.0.0.1 --port 5173
  ```
  Open `http://127.0.0.1:5173/?agent=1` to inspect all surfaces (`App Mode`, `Sidebar 380px`, `Expanded Dialog`, `Mobile 390px`), Dark/Light themes, fixtures, and `Agent 模式 (AX)`.

- **Frontend & Python Quality Commands:**
  - `pnpm --dir frontend install --frozen-lockfile`
  - `pnpm --dir frontend run typecheck`
  - `pnpm --dir frontend run test`
  - `pnpm --dir frontend run build`
  - `ruff check`

- **Release ZIP:**
  ```powershell
  & $comfyPython scripts/package_release.py
  ```

---

## Architecture Map

| Directory | Responsibility |
| --- | --- |
| `contracts/` | Immutable schema & TypeScript module contracts (`document.ts`, `host.ts`, `integrations.ts`, `document.schema.json`). |
| `prompt_ide/` | Python ComfyUI backend (`PromptIDE`, `PromptIDEWorkflowModes`, `PromptIDEImagePlacement`, shared typing protocols/guards in `_types.py`, storage, history, library, semantic manager). |
| `frontend/src/document/` | Pure immutable prompt AST, compiler, validator, undo/redo store, IndexedDB drafts, portrait organizer, YAML `loadYamlPrompt` & `dumpYamlPrompt`. |
| `frontend/src/ui/` | Apple HIG 3-layer design tokens (`tokens.css`), shared primitives (`primitives.css`), `theme.ts`, `dialogHelpers.ts`, `Icon.vue`, `ActionMenu.vue`, `SegmentedControl.vue`, `ToastBanner.vue`. |
| `frontend/src/ax/` | `agentBridge.ts` — exposes `window.__PROMPT_IDE_AGENT__` and `agentMode` low-noise toggle. |
| `frontend/src/editor/` | Prompt studio UI (`PromptIDEPanel.vue`, `GroupRail.vue`, `GroupEditor.vue`, `TokenItem.vue`, `FinalPromptPreview.vue`, `WorkSwitcher.vue`, `AssetPicker.vue`, `HistoryPanel.vue`, `ReplacePromptDialog.vue`, `YamlPromptPreview.vue`). |
| `frontend/src/integrations/` | Offline tag worker, Chinese semantic client, Majoor image gallery, LoRA Manager model picker. |
| `frontend/src/comfy/` | ComfyUI node widget binding, App Mode layout integration, queue/history hooks, dialog mount. |
| `frontend/src/dev/` | Dev-only Vite preview harness (`index.html`, `preview.ts`, `mockHost.ts`) — excluded from `vite build` output (`web/`). |
| `web/` | Prebuilt ComfyUI runtime bundle. **Invariant:** `web/prompt-ide.js` MUST be the ONLY `.js` file under `web/`; chunks/workers/assets live under `web/assets/*.mjs`. |

---

## Programmatic Agent Interface (`window.__PROMPT_IDE_AGENT__`)

When any `PromptIDEPanel` is mounted (in ComfyUI or in `frontend/index.html` dev preview):

- `window.__PROMPT_IDE_AGENT__.describe()` — version, capabilities, shortcuts, tabs.
- `window.__PROMPT_IDE_AGENT__.getState()` — compact deterministic JSON snapshot (`workId`, `title`, `dirty`, `tab`, `agentMode`, `positive`, `negative`, `diagnostics`, `groups`, `selection`, `workflowTargets`).
- `window.__PROMPT_IDE_AGENT__.setAgentMode(true | false)` — toggles AX low-noise mode (disables decorative motion/blur, surfaces Agent Context Bar).
- `window.__PROMPT_IDE_AGENT__.exportYaml()` / `.importYaml(yaml, 'replace' | 'new')` — lossless structured YAML round-trip (`'replace'` is single-step undoable).
- `window.__PROMPT_IDE_AGENT__.dispatch(EditCommand)` / `.undo()` / `.redo()` / `.save()`.
- `window.__PROMPT_IDE_AGENT__.setTab('editor' | 'search' | 'assets' | 'history')` / `.selectGroup(groupId, polarity?)`.

Stable DOM hooks for browser agents:
- `data-ax-region`: `prompt-ide-shell`, `group-rail`, `group-editor`, `lane-positive`, `lane-negative`, `compiled-output`, `search-and-assets`, `library`, `history`, `agent-bar`, `tag-discovery`, `gallery-picker`, `model-picker`, `integration-settings`.
- `data-ax-state`: token chip states (`ready`, `editing`, `disabled`, `locked`).

---

## Non-Negotiable Constraints

1. **Zero new runtime npm dependencies** unless explicitly approved (`scripts/package_release.py` validates exact bundled MIT license texts in `frontend/node_modules`).
2. **Strict Type Safety & Zero Sloppy Suppressions:** Both Python (`[tool.ruff]` + `[tool.basedpyright]` `typeCheckingMode = "strict"` in `pyproject.toml`) and TypeScript (`frontend/tsconfig.json` `strict`, `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noImplicitOverride`, `verbatimModuleSyntax`) MUST pass with 0 errors and no `# type: ignore`, `# pyright: ignore`, `@ts-ignore`, `@ts-expect-error`, or `as any`.
3. **ComfyUI entry bundling:** `frontend/vite.config.ts` uses `rollupOptions.input: 'src/main.ts'`. `styles.css` and `appMode.css` use `?url&no-inline` so offline ComfyUI can load them as same-origin stylesheet files. Keep these stylesheets self-contained. Shared tokens and primitives are imported via JS/Vue modules.
4. **Preserve contracts & IME safety:** Never break UTF-16 `SourceMapSegment` ranges, `RawFragmentEditor.vue` CRLF/IME handling (`data-prompt-ide-composing`), or `tests/` / `frontend/src/**/*.test.ts`.
