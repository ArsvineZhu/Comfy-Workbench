#!/bin/sh
set -eu
repo=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)
if command -v uv >/dev/null 2>&1; then exec uv run --no-sync python "$repo/scripts/launch.py" studio "$@"; fi
if command -v python3 >/dev/null 2>&1; then exec python3 "$repo/scripts/launch.py" studio "$@"; fi
echo "uv or python3 is required to run scripts/launch.py." >&2
exit 1
