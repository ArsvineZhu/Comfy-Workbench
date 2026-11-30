#!/bin/sh
set -eu

repo=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)
uv_bin=$(command -v uv || true)
if [ -z "$uv_bin" ]; then
    uv_bin="${UV_INSTALL_DIR:-${XDG_BIN_HOME:-$HOME/.local/bin}}/uv"
fi
if [ ! -x "$uv_bin" ]; then
    command -v curl >/dev/null || { echo "Install uv before running bootstrap.sh." >&2; exit 1; }
    installer=$(mktemp)
    trap 'rm -f -- "$installer"' EXIT
    curl -fsSL https://astral.sh/uv/install.sh -o "$installer"
    sh "$installer"
    rm -f -- "$installer"
    trap - EXIT
fi

exec "$uv_bin" run --project "$repo" --no-dev --locked comfy-kit --manifest "$repo/manifest.toml" setup "$@"
