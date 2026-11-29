## Summary

<!-- Briefly describe what this PR changes. -->

## Checklist

- [ ] No model weights, `local.toml`, `input/`, `output/`, or private assets are committed
- [ ] All `manifest.toml` hashes/byte counts match if models changed
- [ ] `ruff check src tests` & `ruff format --check src tests` pass
- [ ] `basedpyright --project pyproject.toml` passes (strict mode, 0 errors/warnings)
- [ ] `python -m unittest discover -s tests -v` passes
