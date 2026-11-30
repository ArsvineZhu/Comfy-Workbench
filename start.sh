#!/bin/sh
set -eu

repo=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)
uv_bin=$(command -v uv || true)
if [ -z "$uv_bin" ]; then
    uv_bin="${UV_INSTALL_DIR:-${XDG_BIN_HOME:-$HOME/.local/bin}}/uv"
fi
if [ ! -x "$uv_bin" ]; then
    echo "uv is required. Run bootstrap.sh or install uv first." >&2
    exit 1
fi

exec "$uv_bin" run --project "$repo" --no-dev --locked comfy-kit --manifest "$repo/manifest.toml" start --open "$@"
