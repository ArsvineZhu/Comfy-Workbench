#!/bin/sh
set -eu

repo=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)
desktop_dir="$repo/apps/desktop"
release_bin="$desktop_dir/src-tauri/target/release/comfy-studio"

if [ "${1:-}" = "--dev" ]; then
    exec pnpm --dir "$desktop_dir" tauri dev
fi

uv_bin=$(command -v uv || true)
if [ -z "$uv_bin" ]; then
    uv_bin="${UV_INSTALL_DIR:-${XDG_BIN_HOME:-$HOME/.local/bin}}/uv"
fi

if [ "${1:-}" = "--web" ]; then
    shift
    if [ ! -x "$uv_bin" ]; then
        echo "uv is required. Run bootstrap.sh or install uv first." >&2
        exit 1
    fi
    exec "$uv_bin" run --project "$repo" --no-dev --locked --extra cloud --extra studio comfy-studio serve --web --open "$@"
fi

if [ "$#" -eq 0 ]; then
    if [ -x "$release_bin" ]; then
        cd "$repo"
        exec "$release_bin"
    fi
    exec pnpm --dir "$desktop_dir" tauri dev
fi

if [ ! -x "$uv_bin" ]; then
    echo "uv is required. Run bootstrap.sh or install uv first." >&2
    exit 1
fi

exec "$uv_bin" run --project "$repo" --no-dev --locked --extra cloud --extra studio comfy-studio "$@"
