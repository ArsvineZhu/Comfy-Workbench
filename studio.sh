#!/bin/sh
set -eu

repo=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)
desktop_dir="$repo/apps/desktop"
release_app="$desktop_dir/src-tauri/target/release/comfy-studio"

show_usage() {
    cat <<'EOF'
Comfy Workbench v2 Launcher (studio.sh)

Usage:
  ./studio.sh                  Launch release Tauri app (falls back to --dev)
  ./studio.sh --dev            Build comfy-workbench-server and launch Tauri dev shell
  ./studio.sh --web [args...]  Run comfy-workbench-server in browser web mode
  ./studio.sh <args...>        Forward subcommands to the workbench Rust CLI
  ./studio.sh --help           Show this help message
EOF
}

find_cargo_bin() {
    name="$1"
    for profile in release debug; do
        candidate="$repo/target/$profile/$name"
        if [ -x "$candidate" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    return 1
}

run_desktop_dev() {
    command -v cargo >/dev/null 2>&1 || { echo "Rust toolchain (cargo) is required. Install from https://rustup.rs" >&2; exit 1; }
    command -v pnpm >/dev/null 2>&1 || { echo "pnpm is required to launch the desktop shell in dev mode." >&2; exit 1; }
    cargo build --manifest-path "$repo/Cargo.toml" -p comfy-workbench-server
    exec pnpm --dir "$desktop_dir" tauri dev
}

case "${1:-}" in
    -h|--help)
        show_usage
        exit 0
        ;;
    --dev)
        run_desktop_dev
        ;;
    --web)
        shift
        spa_dir="$desktop_dir/dist"
        if server_bin=$(find_cargo_bin "comfy-workbench-server"); then
            exec "$server_bin" --web --spa-dir "$spa_dir" "$@"
        fi
        command -v cargo >/dev/null 2>&1 || { echo "Rust toolchain (cargo) is required. Install from https://rustup.rs" >&2; exit 1; }
        exec cargo run --manifest-path "$repo/Cargo.toml" -p comfy-workbench-server -- --web --spa-dir "$spa_dir" "$@"
        ;;
esac

if [ "$#" -eq 0 ]; then
    if [ -x "$release_app" ]; then
        cd "$repo"
        exec "$release_app"
    fi
    run_desktop_dev
fi

if cli_bin=$(find_cargo_bin "workbench"); then
    exec "$cli_bin" "$@"
fi
command -v cargo >/dev/null 2>&1 || { echo "Rust toolchain (cargo) is required. Install from https://rustup.rs" >&2; exit 1; }
exec cargo run --manifest-path "$repo/Cargo.toml" -p workbench-cli -- "$@"
