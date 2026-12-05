# Tests

Core principles:

- **Follow AntiRLHF**: do not formalize verification or default to TDD.
- **Avoid structural ossification**: prefer tests written from the caller/user perspective across real behavior paths rather than locking down private internals.
- Prohibit shallow field/existence checks and doc/text-consistency tests.
- Protect fragile logic, cross-boundary invariants, and complex behavior with focused tests.
- Keep test files independent; share reusable fixtures via `tests/helpers.py` and `tests/_studio_test_helpers.py`.

Actual test layout in this repository:

- `tests/test_*.py` — `comfy-kit` core, Colab cloud, manifest/models, workflow mode parity, architecture boundary AST checks, and `comfy_studio` backend suites (`test_studio_foundation.py`, `test_studio_unified.py`, etc.; `uv run python -m unittest discover -s tests -v`).
- `custom_nodes/ComfyUI-Prompt-IDE/tests/test_*.py` — headless ComfyUI node pack tests (PyTorch-only; ComfyUI host modules mocked).
- `apps/desktop/src/**/*.test.ts` — Comfy Workbench (Studio & Hub) React/TypeScript unit tests and frontend architecture guard (`apps/desktop/src/architecture.test.ts`; `pnpm --dir apps/desktop run test`).
