## Summary

<!-- Briefly describe what this PR changes. -->

## Checklist

- [ ] No model weights, `local.toml`, `input/`, `output/`, `studio_data/`, or private assets are committed
- [ ] All `manifest.toml` hashes/byte counts match if models changed
- [ ] `uv run python scripts/verify_repo.py` passes (Ruff, BasedPyright strict on core/scripts/Prompt-IDE, tag dictionary invariant, Python & Prompt-IDE tests, Studio desktop typecheck/test/deadcode/build, length limits)
