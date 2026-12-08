#!/bin/sh
set -eu

repo=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)

show_usage() {
    cat <<'EOF'
Comfy Workbench Local ComfyUI Starter (start.sh)

Usage:
  ./start.sh               Start local ComfyUI via running Comfy Workbench server (workbench compute local-start)
  ./start.sh <args...>     Forward arguments to workbench compute local-start
  ./start.sh --help        Show this help message

Note:
  Requires a running Comfy Workbench control-plane server (launch with ./studio.sh or comfy-workbench-server).
EOF
}

case "${1:-}" in
    -h|--help)
        show_usage
        exit 0
        ;;
esac

for profile in release debug; do
    candidate="$repo/target/$profile/workbench"
    if [ -x "$candidate" ]; then
        if "$candidate" compute local-start "$@"; then
            exit 0
        else
            status=$?
            echo "Hint: Ensure Comfy Workbench server is running (e.g. './studio.sh --web' or './studio.sh')." >&2
            exit "$status"
        fi
    fi
done

if ! command -v cargo >/dev/null 2>&1; then
    echo "Neither workbench binary nor cargo found. Run ./bootstrap.sh --build or install Rust from https://rustup.rs." >&2
    exit 1
fi

if cargo run --manifest-path "$repo/Cargo.toml" -p workbench-cli -- compute local-start "$@"; then
    exit 0
else
    status=$?
    echo "Hint: Ensure Comfy Workbench server is running (e.g. './studio.sh --web' or './studio.sh')." >&2
    exit "$status"
fi
