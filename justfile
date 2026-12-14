set windows-shell := ["pwsh", "-NoLogo", "-NoProfile", "-Command"]
set shell := ["bash", "-euo", "pipefail", "-c"]

default:
    @just --list
check:
    uv run --no-sync python scripts/verify_repo.py --changed
verify:
    uv run --no-sync python scripts/verify_repo.py
verify-final:
    uv run --no-sync python scripts/verify_repo.py --final
verify-json:
    uv run --no-sync python scripts/verify_repo.py --json
contracts:
    uv run --no-sync python scripts/verify_repo.py contracts
contracts-update:
    go run ./tools/configgen && go run ./tools/contractgen && uv run --no-sync python scripts/gen_architecture_map.py
go:
    uv run --no-sync python scripts/verify_repo.py go
desktop:
    uv run --no-sync python scripts/verify_repo.py desktop
py:
    uv run --no-sync python scripts/verify_repo.py py-worker
scripts:
    uv run --no-sync python scripts/verify_repo.py scripts
prompt-ide:
    uv run --no-sync python scripts/verify_repo.py prompt-ide
loc:
    uv run --no-sync python scripts/loc.py --budget
portable:
    uv run --no-sync python scripts/build_windows_portable.py
dev-desktop:
    pnpm --dir apps/desktop run dev
host:
    go run ./cmd/workbench host
