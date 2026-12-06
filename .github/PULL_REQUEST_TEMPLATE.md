## Summary

<!-- Briefly describe what this PR changes. -->

## Checklist

- [ ] No model weights, `local.toml`, `input/`, `output/`, `studio_data/`, or private assets are committed
- [ ] All `manifest.toml` hashes/byte counts match if models changed
- [ ] `uv run --no-sync python scripts/verify_repo.py` passes for affected scopes (`core`, `desktop`, `prompt-ide`, `length`)
