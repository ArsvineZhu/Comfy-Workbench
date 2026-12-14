#!/bin/sh
set -eu
repo=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)
ua="Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"
if command -v uv >/dev/null 2>&1; then exec uv run --no-sync python "$repo/scripts/launch.py" bootstrap "$@"; fi
if command -v python3 >/dev/null 2>&1; then exec python3 "$repo/scripts/launch.py" bootstrap "$@"; fi
if command -v curl >/dev/null 2>&1; then
    curl -fsSL -A "$ua" https://astral.sh/uv/install.sh | sh
    uv_bin="${UV_INSTALL_DIR:-${XDG_BIN_HOME:-$HOME/.local/bin}}/uv"
    exec "$uv_bin" run --no-sync python "$repo/scripts/launch.py" bootstrap "$@"
fi
echo "Install uv or python3 before running bootstrap.sh." >&2
exit 1
