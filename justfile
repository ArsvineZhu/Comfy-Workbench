set windows-shell := ["pwsh", "-NoLogo", "-NoProfile", "-Command"]
set shell := ["bash", "-euo", "pipefail", "-c"]

# Show available recipes
default:
    @just --list

# Run fast checks for changed files only
check:
    uv run --no-sync python scripts/verify_repo.py --changed

# Run full repository verification
verify:
    uv run --no-sync python scripts/verify_repo.py

# Run full verification with structured JSON output for Agents
verify-json:
    uv run --no-sync python scripts/verify_repo.py --json

# Run hygiene gates (cargo-shear, cargo-deny offline, typos)
hygiene:
    uv run --no-sync python scripts/verify_repo.py hygiene

# Verify Rust workspace (fmt, clippy, nextest)
rust:
    uv run --no-sync python scripts/verify_repo.py rust

# Verify Tauri v2 desktop shell
tauri:
    uv run --no-sync python scripts/verify_repo.py tauri

# Verify desktop frontend, protocol, and client packages
desktop:
    uv run --no-sync python scripts/verify_repo.py desktop

# Run full-stack Playwright E2E suite (server + SPA + CLI + MCP + simulators)
e2e:
    uv run --no-sync python scripts/verify_repo.py e2e

# Verify Python crash-isolated workers
py:
    uv run --no-sync python scripts/verify_repo.py py-worker

# Verify repository scripts and boundary/parity tests
scripts:
    uv run --no-sync python scripts/verify_repo.py scripts

# Verify ComfyUI-Prompt-IDE headless node pack
prompt-ide:
    uv run --no-sync python scripts/verify_repo.py prompt-ide

# Verify repository file length budgets
length:
    uv run --no-sync python scripts/verify_repo.py length

# Verify generated TypeScript and Python schema contracts
contracts:
    uv run --no-sync python scripts/verify_repo.py contracts

# Verify compiled bilingual tag dictionary snapshot
dict:
    uv run --no-sync python scripts/verify_repo.py dictionary

# Regenerate TypeScript types and Python JSON Schemas from crates/contracts
contracts-update:
    cargo run --locked -p workbench-contracts --bin export-contracts

# Rebuild compiled bilingual tag dictionary snapshot
dict-build:
    cargo run --locked -p workbench-dictionary --bin build-dictionary

# Run online Rust security advisory audit via cargo-deny
audit:
    cargo deny check advisories

# Run workspace test coverage summary via cargo-llvm-cov + nextest
cov:
    cargo llvm-cov nextest --workspace --summary-only

# Run Rust control-plane server in web mode
dev-server:
    cargo run --locked -p comfy-workbench-server -- --web --spa-dir apps/desktop/dist

# Run desktop Vite development server
dev-desktop:
    pnpm --dir apps/desktop run dev

# Start MCP stdio server via workbench CLI
mcp:
    cargo run --locked -p workbench-cli -- mcp

# Refresh local CodeGraph repository index
index:
    codegraph index
