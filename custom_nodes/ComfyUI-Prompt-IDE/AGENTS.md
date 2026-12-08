# ComfyUI-Prompt-IDE — Headless Inference Node Pack Guide

This package is a pure headless ComfyUI inference node pack (7 nodes + `on_prompt` hook). It owns **no** frontend UI, HTTP routes, tag dictionary, or persistent user database—all authoring, previewing, and persistence live in the Rust core (`crates/`) and desktop/web UI (`apps/desktop/`).

## Layout & Exports

- `__init__.py` — registers `PromptIDE`, `PromptIDEWorkflowModes`, `PromptIDEImagePlacement`, `PromptIDEImageDesaturate`, `PromptIDELoraBlockWeight`, `PromptIDESkinLightingGrade`, `PromptIDEStyleRefSanitize`, and `on_prompt` via `PromptServer.instance`.
- `prompt_ide/` — `_types.py`, `workflow_nodes.py` (`PromptIDE`, `PromptIDEWorkflowModes`, `PromptIDEImagePlacement`, `PromptIDEImageDesaturate`), `workflow_modes.py`, `workflow_modes.json`, `hooks.py`, `lora_nodes.py`, `color.py`, `color_profiles.py`, `skin_parser.py`, `grading_nodes.py`, `style_nodes.py`.
- `workflows/erase-mask.png` — default opaque RGBA pose-erase mask asset.
- `tests/` — unit tests mocking ComfyUI host modules (`comfy.*`, `nodes`, `folder_paths`); only PyTorch is required at test time.

## Invariants

1. **Strict Type Safety & Zero Suppressions**: `ruff check`, `ruff format --check`, and `basedpyright --project custom_nodes/ComfyUI-Prompt-IDE/pyproject.toml --pythonpath <torch-python>` must pass with 0 errors and zero `# type: ignore` / `# pyright: ignore`. Import ComfyUI host modules dynamically via `importlib.import_module(...)` so strict typechecking works without a local ComfyUI checkout.
2. **Mode Pruning Parity**: `prompt_ide/workflow_modes.json` must remain byte-identical to `crates/workflows/spec/workflow_modes.json`, and `prompt_ide/workflow_modes.py` must match `crates/workflows/` across every golden case in `tests/fixtures/workflow_modes_golden.json` (enforced by root `tests/test_workflow_modes_parity.py` and `crates/workflows/tests/modes_golden.rs`).
3. **Sync Hygiene**: Runtime files synced to local/Colab hosts are declared in root `manifest.toml` under `[sync.bundled_nodes."ComfyUI-Prompt-IDE"]`. Untracked calibration profiles under `prompt_ide/color_profiles/*.json` are gitignored and excluded from sync.

## Verification

From the Comfy Workbench repository root:

```sh
uv run --no-sync python scripts/verify_repo.py prompt-ide --prompt-ide-python <torch-python>
```

Use `--install-torch` instead of `--prompt-ide-python` to provision a CPU environment. See [development checks](../../docs/agent-workflow.md#分层校验与增量范围).
