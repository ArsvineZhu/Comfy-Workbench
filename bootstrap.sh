#!/bin/sh
set -eu

repo=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)

show_usage() {
    cat <<'EOF'
Comfy Workbench v2 Bootstrap (bootstrap.sh)

Usage:
  ./bootstrap.sh              Install Python worker deps (uv) and desktop deps (pnpm), verify Cargo
  ./bootstrap.sh --build      Also compile comfy-workbench-server and workbench CLI
  ./bootstrap.sh <args...>    After syncing toolchains, forward extra subcommands to workbench CLI
  ./bootstrap.sh --help       Show this help message
EOF
}

find_workbench_bin() {
    for profile in release debug; do
        candidate="$repo/target/$profile/workbench"
        if [ -x "$candidate" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    return 1
}

build_rust=0
seen_subcommand=0
for arg in "$@"; do
    case "$arg" in
        -h|--help)
            if [ "$seen_subcommand" -eq 0 ]; then
                show_usage
                exit 0
            fi
            ;;
        --build)
            if [ "$seen_subcommand" -eq 0 ]; then
                build_rust=1
            fi
            ;;
        -*)
            ;;
        *)
            seen_subcommand=1
            ;;
    esac
done

uv_bin=$(command -v uv || true)
if [ -z "$uv_bin" ]; then
    uv_bin="${UV_INSTALL_DIR:-${XDG_BIN_HOME:-$HOME/.local/bin}}/uv"
fi
if [ ! -x "$uv_bin" ]; then
    command -v curl >/dev/null 2>&1 || { echo "Install uv before running bootstrap.sh." >&2; exit 1; }
    installer=$(mktemp)
    trap 'rm -f -- "$installer"' EXIT
    curl -fsSL https://astral.sh/uv/install.sh -o "$installer"
    sh "$installer"
    rm -f -- "$installer"
    trap - EXIT
fi

echo "[1/3] Syncing Python worker environment..."
"$uv_bin" sync --locked --project "$repo/python" --extra colab

echo "[2/3] Installing desktop workspace dependencies..."
command -v pnpm >/dev/null 2>&1 || { echo "pnpm is required. Install pnpm and re-run bootstrap.sh." >&2; exit 1; }
pnpm --dir "$repo" install --frozen-lockfile

echo "[3/3] Checking Rust toolchain..."
if ! command -v cargo >/dev/null 2>&1; then
    echo "Rust (cargo) not found on PATH. Install from https://rustup.rs to build or run Comfy Workbench." >&2
    exit 1
fi
cargo --version

if [ "$build_rust" -eq 1 ]; then
    echo "Building comfy-workbench-server and workbench CLI..."
    cargo build --locked --manifest-path "$repo/Cargo.toml" -p comfy-workbench-server -p workbench-cli
fi

# Strip leading --build flags while preserving remaining subcommand arguments for workbench CLI
n=$#
seen_subcommand=0
while [ "$n" -gt 0 ]; do
    arg="$1"
    shift
    if [ "$seen_subcommand" -eq 0 ] && [ "$arg" = "--build" ]; then
        :
    else
        case "$arg" in
            -*) ;;
            *) seen_subcommand=1 ;;
        esac
        set -- "$@" "$arg"
    fi
    n=$((n - 1))
done

if [ "$#" -gt 0 ]; then
    if cli_bin=$(find_workbench_bin); then
        exec "$cli_bin" "$@"
    fi
    exec cargo run --manifest-path "$repo/Cargo.toml" -p workbench-cli -- "$@"
fi

if cli_bin=$(find_workbench_bin); then
    exec "$cli_bin" --help
fi

echo "Bootstrap complete. Run './studio.sh --dev' to launch or './bootstrap.sh --build' to build Rust binaries."
