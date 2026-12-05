# ComfyUI-Prompt-IDE — Headless Inference Node Pack Guide

This package is a pure headless ComfyUI inference node pack (7 nodes + `on_prompt` hook). It owns **no** frontend UI, HTTP routes, tag dictionary, or persistent user database—all authoring, previewing, and persistence live in Comfy Workbench (`src/comfy_studio/` & `apps/desktop/`).

## Layout & Exports

- `__init__.py` — registers `PromptIDE`, `PromptIDEWorkflowModes`, `PromptIDEImagePlacement`, `PromptIDEImageDesaturate`, `PromptIDELoraBlockWeight`, `PromptIDESkinLightingGrade`, `PromptIDEStyleRefSanitize`, and `on_prompt` via `PromptServer.instance`.
- `prompt_ide/` — `_types.py`, `workflow_nodes.py` (`PromptIDE`, `PromptIDEWorkflowModes`, `PromptIDEImagePlacement`, `PromptIDEImageDesaturate`), `workflow_modes.py`, `hooks.py`, `lora_nodes.py`, `color.py`, `color_profiles.py`, `skin_parser.py`, `grading_nodes.py`, `style_nodes.py`.
- `workflows/erase-mask.png` — default opaque RGBA pose-erase mask asset.
- `tests/` — unit tests mocking ComfyUI host modules (`comfy.*`, `nodes`, `folder_paths`); only PyTorch is required at test time.

## Invariants

1. **Strict Type Safety & Zero Suppressions**: `ruff check`, `ruff format --check`, and `basedpyright --project custom_nodes/ComfyUI-Prompt-IDE/pyproject.toml --pythonpath <torch-python>` must pass with 0 errors and zero `# type: ignore` / `# pyright: ignore`. Import ComfyUI host modules dynamically via `importlib.import_module(...)` so strict typechecking works without a local ComfyUI checkout.
2. **Mode Pruning Parity**: Any change to `prompt_ide/workflow_modes.py` must stay in lockstep with `src/comfy_studio/studio/workflows/modes.py` (enforced by root `tests/test_workflow_modes_parity.py`). Never import `prompt_ide` from `src/comfy_kit/` or `src/comfy_studio/`.
3. **Sync Hygiene**: Runtime files synced to local/Colab hosts are declared in root `manifest.toml` under `[sync.bundled_nodes."ComfyUI-Prompt-IDE"]`. Untracked calibration profiles under `prompt_ide/color_profiles/*.json` are gitignored and excluded from sync.

## Verification

From the Comfy Workbench repository root (or via `uv run python scripts/verify_repo.py`):

```sh
uv run ruff check custom_nodes/ComfyUI-Prompt-IDE
uv run basedpyright --project custom_nodes/ComfyUI-Prompt-IDE/pyproject.toml --pythonpath <torch-python>
uv run --no-project --index https://download.pytorch.org/whl/cpu --with torch python -m unittest discover -s custom_nodes/ComfyUI-Prompt-IDE/tests -t custom_nodes/ComfyUI-Prompt-IDE -v
```
