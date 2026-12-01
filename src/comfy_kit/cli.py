"""Unified CLI entrypoints (`comfy-kit` and `comfy-cloud`)."""

from __future__ import annotations

import argparse
import sys

from comfy_kit.cli_args import opt_str
from comfy_kit.cloud.cli_cloud import CLOUD_HANDLERS
from comfy_kit.cloud.colab_runner import ColabCliError
from comfy_kit.commands import (
    cmd_doctor,
    cmd_models_import,
    cmd_models_list,
    cmd_models_sync,
    cmd_models_verify,
    cmd_release_publish,
    cmd_release_status,
    cmd_setup,
    cmd_start,
    cmd_sync_from_local,
    cmd_sync_to_local,
    cmd_verify,
)
from comfy_kit.local_env import LocalEnvError
from comfy_kit.manifest import load_kit_config
from comfy_kit.release_manager import ReleaseError
from comfy_kit.types import HF_MIRROR_URL, LOCAL_BACKENDS, MODEL_GROUPS, STAGE_SOURCES


def _add_stage_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--profile", help="Model staging profile (e.g. cunnylite, cunnylite-min, noobai, all, none)")
    parser.add_argument("--source", choices=STAGE_SOURCES, help="Model staging source: auto, drive, or hf")


def add_cloud_subparsers(parent: argparse.ArgumentParser) -> None:
    sub = parent.add_subparsers(dest="cloud_command", required=True)

    p_up = sub.add_parser("up", help="Provision/reuse GPU session, mount Drive, deploy, and start local tunnel")
    p_up.add_argument("--gpu", help="GPU type: L4, A100, T4, G4, H100 (default from manifest.toml)")
    p_up.add_argument("--fallback", help="Fallback GPU if primary returns 503 (e.g. A100)")
    p_up.add_argument("-s", "--session", help="Colab session name")
    p_up.add_argument("--port", type=int, help="Local forwarded port (from Colab configuration)")
    p_up.add_argument("--ephemeral", action="store_true", help="Keep outputs on remote temporary disk instead of Drive")
    _add_stage_arguments(p_up)
    p_up.add_argument("--no-persist-ide", action="store_true", help="Do not persist Prompt-IDE runs/works to Drive")
    p_up.add_argument("--no-tunnel", action="store_true", help="Stop after starting remote ComfyUI without tunneling")
    p_up.add_argument("--open", action="store_true", help="Open http://127.0.0.1:<port> in default browser once ready")
    p_up.add_argument("--share", action="store_true", help="Also open a public cloudflared tunnel until session ends")

    p_watch = sub.add_parser("watch", help="Poll until target GPU becomes available and reserve it")
    p_watch.add_argument("--gpu", help="Target GPU (from Colab configuration)")
    p_watch.add_argument("-s", "--session", help="Session name to reserve (default: comfy-<gpu>)")
    p_watch.add_argument("--interval", type=int, default=120, help="Seconds between probes (default: 120)")
    p_watch.add_argument("--max", type=int, default=30, help="Max probe attempts (default: 30)")
    p_watch.add_argument("--up", action="store_true", help="Immediately mount, deploy, and start tunnel once reserved")
    p_watch.add_argument("--port", type=int, help="Local port when --up is passed")
    _add_stage_arguments(p_watch)

    p_tun = sub.add_parser("tunnel", help="Open or reconnect local OpenSSH port-forward tunnel")
    p_tun.add_argument("-s", "--session", help="Active Colab session name or runtime endpoint")
    p_tun.add_argument("--port", type=int, help="Local port (from Colab configuration)")
    p_tun.add_argument("--remote-port", type=int, help="Remote ComfyUI port (from Colab configuration)")
    p_tun.add_argument("--reconnect", action="store_true", help="Auto-reconnect if SSH drops while session is alive")

    p_sh = sub.add_parser("share", help="Open a public cloudflared quick tunnel to a running session (phone access)")
    p_sh.add_argument("-s", "--session", help="Colab session name")
    p_sh.add_argument("--remote-port", type=int, help="Remote ComfyUI port (from Colab configuration)")

    p_st = sub.add_parser("status", help="Show active Colab sessions, CU rate/balance, and local ComfyUI status")
    p_st.add_argument("--port", type=int, help="Local port to probe (from Colab configuration)")
    p_st.add_argument("--json", action="store_true", help="Emit JSON output")

    p_dn = sub.add_parser("down", help="Close local tunnel(s), stop Colab session(s), and confirm 0 CU burn")
    p_dn.add_argument("session", nargs="?", help="Session name to stop (optional when only 1 active)")
    p_dn.add_argument("--all", action="store_true", help="Stop all active Colab sessions")
    p_dn.add_argument("--port", type=int, help="Only close local tunnels on this port when no session given")

    p_sy = sub.add_parser("sync", help="Update ComfyUI-Prompt-IDE / workflows in local staging or live VM")
    p_sy.add_argument("--live", action="store_true", help="Push directly to running Colab session + Drive")
    p_sy.add_argument("-s", "--session", help="Target session for --live")
    p_sy.add_argument("--restart", action="store_true", help="Restart remote ComfyUI after --live sync")
    sync_scope = p_sy.add_mutually_exclusive_group()
    sync_scope.add_argument("--workflows-only", action="store_true", help="Sync only workflow JSONs")
    sync_scope.add_argument("--plugins-only", action="store_true", help="Sync only Kit's bundled plugins")
    p_sy.add_argument("--port", type=int, help="Remote ComfyUI port for --restart (from Colab configuration)")

    p_fm = sub.add_parser("fetch-models", help="Download/verify public HF models on a free CPU session")
    p_fm.add_argument("-s", "--session", help="CPU session name (default: fetch)")
    p_fm.add_argument("--verify", action="store_true", help="Re-hash existing Drive models against SHA256")

    p_doc = sub.add_parser("doctor", help="Check colab CLI, OpenSSH key, OAuth, local files, and port status")
    p_doc.add_argument("--port", type=int, help="Local port to inspect (from Colab configuration)")


def _add_setup_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--backend", "--cuda", choices=LOCAL_BACKENDS, help="PyTorch backend for managed setup")
    parser.add_argument("--hf-mirror", action="store_true", help=f"Use {HF_MIRROR_URL} for HuggingFace downloads")
    parser.add_argument("--hf-endpoint", help="Custom HuggingFace base URL")
    parser.add_argument("--group", default="all", choices=MODEL_GROUPS, help="Model group")
    parser.add_argument("--skip-deps", action="store_true", help="Skip setting up the Python environment")
    parser.add_argument("--skip-models", action="store_true", help="Skip downloading models")
    parser.add_argument("--skip-release", action="store_true", help="Skip private model downloads")
    parser.add_argument("--import-dir", help="Import matching local model files before downloading")
    parser.add_argument("--github-token", help="GitHub token for private releases")
    parser.add_argument("--force-workflows", action="store_true", help="Overwrite existing local workflow JSONs")
    parser.add_argument("--apply-existing", action="store_true", help="Apply bundled nodes and workflows")


def _add_local_endpoint_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--port", type=int, help="Override the local port in the configuration")
    parser.add_argument("--listen", help="Override the local address in the configuration")


def build_kit_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="comfy-kit",
        description="ComfyUI workbench for Windows, Linux, macOS, and Google Colab.",
    )
    parser.add_argument("--manifest", help="Optional path to manifest.toml")
    parser.add_argument("--local", dest="local_cfg", help="Optional path to local.toml")
    sub = parser.add_subparsers(dest="command", required=True)

    p_setup = sub.add_parser("setup", help="Set up local ComfyUI environment, custom nodes, workflows, and models")
    _add_setup_arguments(p_setup)

    p_upd = sub.add_parser("update", help="Sync pinned ComfyUI, custom nodes, workflows, and models after git pull")
    _add_setup_arguments(p_upd)

    p_start = sub.add_parser("start", help="Start local ComfyUI and verify readiness")
    _add_local_endpoint_arguments(p_start)
    p_start.add_argument("--backend", choices=["auto", "cpu"], help="Use the installed backend or force CPU execution")
    p_start.add_argument("--open", action=argparse.BooleanOptionalAction, help="Open browser once ComfyUI responds")
    p_start.add_argument("--no-verify", action="store_true")
    p_start.add_argument("extra", nargs=argparse.REMAINDER, help="Extra arguments passed through to main.py")

    p_ver = sub.add_parser("verify", help="Verify running ComfyUI nodes, models, and workflows")
    _add_local_endpoint_arguments(p_ver)
    p_ver.add_argument("--json", action="store_true")

    p_doc = sub.add_parser("doctor", help="Check local GPU/driver, toolchain, repo assets, models, and port")
    _add_local_endpoint_arguments(p_doc)
    p_doc.add_argument("--json", action="store_true")

    p_mod = sub.add_parser("models", help="Inspect, verify, download, or import models")
    mod_sub = p_mod.add_subparsers(dest="models_command", required=True)

    pm_list = mod_sub.add_parser("list", help="List manifest models and local presence")
    pm_list.add_argument("--group", default="all", choices=MODEL_GROUPS)
    pm_list.add_argument("--json", action="store_true")

    pm_ver = mod_sub.add_parser("verify", help="Verify local model file presence, byte sizes, and optional SHA256")
    pm_ver.add_argument("--group", default="all", choices=MODEL_GROUPS)
    pm_ver.add_argument("--sha256", action="store_true", help="Compute full SHA256 digests")
    pm_ver.add_argument("--json", action="store_true")

    pm_sync = mod_sub.add_parser("sync", help="Download missing models (HF + GitHub Release) and verify SHA256")
    pm_sync.add_argument("--group", default="all", choices=MODEL_GROUPS)
    pm_sync.add_argument("--hf-mirror", action="store_true", help=f"Use {HF_MIRROR_URL}")
    pm_sync.add_argument("--hf-endpoint", help="Custom HuggingFace base URL")
    pm_sync.add_argument("--github-token", help="GitHub PAT for private release download")
    pm_sync.add_argument("--skip-release", action="store_true", help="Only download public HF/URL models")
    pm_sync.add_argument("--verify", action="store_true", help="Re-hash existing files before skipping")

    pm_imp = mod_sub.add_parser("import", help="Import offline model files by exact byte size + SHA256 match")
    pm_imp.add_argument("dir", help="Directory containing model files to scan recursively")
    pm_imp.add_argument("--move", action="store_true", help="Move matched files instead of copying")

    p_rel = sub.add_parser("release", help="Publish or inspect private model assets on GitHub Release")
    rel_sub = p_rel.add_subparsers(dest="release_command", required=True)

    pr_pub = rel_sub.add_parser("publish", help="Upload verified release models to GitHub Release")
    pr_pub.add_argument("--source-dir", help="Directory to scan for local release models")
    pr_pub.add_argument("--dry-run", action="store_true")
    pr_pub.add_argument("--clobber", action="store_true", help="Overwrite existing assets of same name")

    pr_st = rel_sub.add_parser("status", help="Check release assets against manifest.toml")
    pr_st.add_argument("--json", action="store_true")

    sub.add_parser("sync-from-local", help="Import selected workflows from local ComfyUI into Kit")
    sub.add_parser("sync-to-local", help="Install Kit's bundled plugin runtime files into local ComfyUI")

    p_cloud = sub.add_parser("cloud", help="Manage ComfyUI on Google Colab (alias: comfy-cloud)")
    add_cloud_subparsers(p_cloud)

    return parser


def build_cloud_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="comfy-cloud",
        description="Manage ComfyUI on Google Colab with Drive storage, NVMe staging, and local OpenSSH forwarding.",
    )
    parser.add_argument("--manifest", "--config", dest="manifest", help="Optional path to manifest.toml")
    parser.add_argument("--local", dest="local_cfg", help="Optional path to local.toml")
    add_cloud_subparsers(parser)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_kit_parser()
    args = parser.parse_args(argv)
    command = opt_str(args, "command") or ""

    try:
        cfg = load_kit_config(manifest_path=opt_str(args, "manifest"), local_path=opt_str(args, "local_cfg"))
        if command in {"setup", "update"}:
            return cmd_setup(cfg, args)
        if command == "start":
            return cmd_start(cfg, args)
        if command == "verify":
            return cmd_verify(cfg, args)
        if command == "doctor":
            return cmd_doctor(cfg, args)
        if command == "models":
            m_cmd = opt_str(args, "models_command") or ""
            handlers = {
                "list": cmd_models_list,
                "verify": cmd_models_verify,
                "sync": cmd_models_sync,
                "import": cmd_models_import,
            }
            return handlers[m_cmd](cfg, args)
        if command == "release":
            r_cmd = opt_str(args, "release_command") or ""
            handlers = {"publish": cmd_release_publish, "status": cmd_release_status}
            return handlers[r_cmd](cfg, args)
        if command == "sync-from-local":
            return cmd_sync_from_local(cfg)
        if command == "sync-to-local":
            return cmd_sync_to_local(cfg)
        if command == "cloud":
            c_cmd = opt_str(args, "cloud_command") or ""
            return CLOUD_HANDLERS[c_cmd](cfg, args)
    except (LocalEnvError, ColabCliError, ReleaseError, OSError, ValueError, RuntimeError) as exc:
        print(f"[comfy-kit] ERROR: {exc}", file=sys.stderr)
        return 1
    return 1


def main_cloud(argv: list[str] | None = None) -> int:
    parser = build_cloud_parser()
    args = parser.parse_args(argv)
    c_cmd = opt_str(args, "cloud_command") or ""
    try:
        cfg = load_kit_config(manifest_path=opt_str(args, "manifest"), local_path=opt_str(args, "local_cfg"))
        return CLOUD_HANDLERS[c_cmd](cfg, args)
    except (ColabCliError, LocalEnvError, OSError, ValueError, RuntimeError) as exc:
        print(f"[comfy-cloud] ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
