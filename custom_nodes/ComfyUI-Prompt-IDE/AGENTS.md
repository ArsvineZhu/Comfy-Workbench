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
  - `pnpm --dir frontend run deadcode`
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
| `contracts/` | Schema & TypeScript contracts (`document.ts`, `host.ts`, `integrations.ts`, `document.schema.json`). |
| `prompt_ide/` | Python ComfyUI backend: core nodes & helpers (`node.py`, `workflow_nodes.py`, `workflow_modes.py`, `workflow_graph.py`, `lora_nodes.py`, `skin_parser.py`, `grading_nodes.py`, `style_nodes.py`, `color.py`, `http.py`, `validation.py`, `storage.py`, `_types.py`), subpackages `ax/` (`compiler.py`, `hub.py`, `nsfw_catalog.py`, `policy.py`, `redaction.py`, `run_redaction.py`, `routes.py`, `ws.py`), `history/`, `integrations/` (`custom_tags.py`, `tag_taxonomy.py`, `routes.py`, `semantic_install.py`, `semantic_manager.py`), and `library/` (`bindings.py`, `repository.py`, `routes.py`). |
| `frontend/src/document/` | Pure immutable prompt AST, compiler, validator, undo/redo store, IndexedDB drafts, catalog (`groupCatalog.ts`), portrait organizer, persistence interface (`persistence.ts`), YAML `loadYamlPrompt` & `dumpYamlPrompt`. |
| `frontend/src/ui/` | Apple HIG 3-layer design tokens (`tokens.css`), shared primitives (`primitives.css`), `theme.ts`, `dialogHelpers.ts`, `Icon.vue`, `ActionMenu.vue`, `SegmentedControl.vue`, `ToastBanner.vue`. |
| `frontend/src/ax/` | 3-tier AX bridge (`off`, `restricted`, `full-access`): `agentBridge.ts` (`window.__PROMPT_IDE_AGENT__`), `nsfwCatalog.ts` (Tag-library NSFW catalog matcher), `redactionPolicy.ts` (`Tag [REDACTED]`, `[REDACTED IMAGE]`, default image gating), `agentProjection.ts`, and `axRelay.ts` (`/prompt-ide/ax/ws`). |
| `frontend/src/editor/` | Modular prompt studio UI (`PromptIDEPanel.vue`, `PanelHeader.vue`, `GroupRail.vue`, `ActiveGroupBar.vue`, `AddGroupMenu.vue`, `GroupSettingsMenu.vue`, `GroupEditor.vue`, `RawRunSplitPreview.vue`, `TokenItem.vue`, `TokenInspector.vue`, `AxAgentBar.vue`, `AssetRevisionCallouts.vue`, `OrganizationCallouts.vue`, `PromptDiagnosticsPanel.vue`, `FinalPromptPreview.vue`, `WorkSwitcher.vue`, `AssetPicker.vue`, `LibraryImportMenu.vue`, `InsertTargetMenu.vue`, `ReplacePromptDialog.vue`, `YamlPromptPreview.vue`). Run History UI lives in ComfyStudio Desktop. |
| `frontend/src/integrations/` | Offline tag worker, Chinese semantic client, Majoor image gallery, LoRA Manager model picker. |
| `frontend/src/comfy/` | ComfyUI node widget binding, App Mode layout integration (`appMode.css` rounded 14px slot corners), queue/history hooks, dialog mount. |
| `frontend/src/dev/` | Dev-only Vite preview harness (`index.html`, `preview.ts`, `mockHost.ts`) — excluded from `vite build` output (`web/`). |
| `web/` | Prebuilt ComfyUI runtime bundle. **Invariant:** `web/prompt-ide.js` MUST be the ONLY `.js` file under `web/`; chunks/workers/assets live under `web/assets/*.mjs`. |

---

## Programmatic Agent Interface & Security (`window.__PROMPT_IDE_AGENT__` & `/prompt-ide/ax/*`)

When any `PromptIDEPanel` is mounted (in ComfyUI or in `frontend/index.html` dev preview):

- **Three access modes (`axAccessMode`)**: `off` (external bridge disabled), `restricted` (default when enabling AX; redacts `redacted: true` nodes, pattern matches from `ax-policy.json`, and Tag-library NSFW entries, blocks external reads/mutations/undo across redacted items/notes, and masks image targets as `[REDACTED IMAGE]` / blocks host image staging), and `full-access` (explicitly enabled by user only; unlocks user-redacted secrets and images while still masking Tag-library NSFW entries as `[REDACTED]`).
- **Agent Operational Manual:** See [AX 模式操作手册](docs/ax-agent-manual.md) for the complete HTTP/WS reference, all 17 `EditCommand` schemas, error recovery table, and `locked` vs `redacted` boundaries.
- `window.__PROMPT_IDE_AGENT__.describe()` — version, accessMode, imageAccess, capabilities, shortcuts, tabs.
- `window.__PROMPT_IDE_AGENT__.getState()` — JSON snapshot redacted per active policy and unconditional Tag-library NSFW catalog (`workId`, `title`, `dirty`, `tab`, `agentMode`, `accessMode`, `imageAccess`, `redaction`, `positive`, `negative`, `diagnostics`, `groups`, `selection`, `workflowTargets`).
- `window.__PROMPT_IDE_AGENT__.setAgentMode(true | false)` — toggles AX mode (switching from `off` enters `restricted`).
- `window.__PROMPT_IDE_AGENT__.exportYaml()` / `.importYaml(yaml, 'replace' | 'new')` — structured YAML round-trip (blocked on `replace` when protected content exists under the active policy or NSFW catalog).
- `window.__PROMPT_IDE_AGENT__.dispatch(EditCommand)` / `.undo()` / `.redo()` / `.save()`.
- `window.__PROMPT_IDE_AGENT__.setTab('editor' | 'search' | 'assets')` / `.selectGroup(groupId, polarity?)`.

HTTP & WebSocket bridge routes (`/prompt-ide/ax/ws` for JSON-RPC & `set-policy` frames, plus HTTP `/prompt-ide/ax/status`, `/state`, `/yaml`, `/command`, `/undo`, `/redo`, `/save`, `/select-group`, `/import-yaml`, `/works`, `/works/{id}`, `/runs`, `/runs/{id}`, and `/image`) enforce the same redaction & `full-access` gate server-side.

Stable DOM hooks for browser agents:
- `data-ax-region`: `prompt-ide-shell`, `group-rail`, `group-editor`, `lane-positive`, `lane-negative`, `compiled-output`, `search-and-assets`, `library`, `agent-bar`, `tag-discovery`, `gallery-picker`, `model-picker`, `integration-settings`.
- `data-ax-state`: token chip states (`ready`, `editing`, `disabled`, `locked`).

---

## Non-Negotiable Constraints

1. **Zero new runtime npm dependencies** unless explicitly approved (`scripts/package_release.py` validates exact bundled MIT license texts in `frontend/node_modules`; `knip` is dev-only in `devDependencies`).
2. **Strict Type Safety & Zero Sloppy Suppressions:** Both Python (`[tool.ruff]` + `[tool.basedpyright]` `typeCheckingMode = "strict"` in `pyproject.toml`) and TypeScript (`frontend/tsconfig.json` `strict`, `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noImplicitOverride`, `verbatimModuleSyntax`) MUST pass with 0 errors and no `# type: ignore`, `# pyright: ignore`, `@ts-ignore`, `@ts-expect-error`, or `as any`. Architecture tests enforce layer isolation (`tests/test_architecture_boundaries.py` & `frontend/src/architecture.test.ts`).
3. **ComfyUI entry bundling:** `frontend/vite.config.ts` uses `rollupOptions.input: 'src/main.ts'`. `styles.css` and `appMode.css` use `?url&no-inline` so offline ComfyUI can load them as same-origin stylesheet files. Keep these stylesheets self-contained and preserve rounded bottom corners on `.prompt-ide-app-slot`.
4. **Preserve contracts & IME safety:** Never break UTF-16 `SourceMapSegment` ranges, `RawFragmentEditor.vue` CRLF/IME handling (`data-prompt-ide-composing`), or `tests/` / `frontend/src/**/*.test.ts`.
