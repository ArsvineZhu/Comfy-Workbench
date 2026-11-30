"""Subparser definitions for `comfy-kit cloud` and `comfy-cloud`."""

from __future__ import annotations

import argparse


def add_cloud_subparsers(parent: argparse.ArgumentParser) -> None:
    sub = parent.add_subparsers(dest="cloud_command", required=True)

    p_up = sub.add_parser("up", help="Provision/reuse GPU session, mount Drive, deploy, and start local tunnel")
    p_up.add_argument("--gpu", help="GPU type: L4, A100, T4, G4, H100 (default from manifest.toml)")
    p_up.add_argument("--fallback", help="Fallback GPU if primary returns 503 (e.g. A100)")
    p_up.add_argument("-s", "--session", help="Colab session name")
    p_up.add_argument("--port", type=int, help="Local forwarded port (from Colab configuration)")
    p_up.add_argument("--ephemeral", action="store_true", help="Keep outputs on remote temporary disk instead of Drive")
    p_up.add_argument("--no-nvme", action="store_true", help="Symlink Drive models directly instead of copying to NVMe")
    p_up.add_argument(
        "--no-persist-ide", action="store_true", help="Do not persist Prompt-IDE JSON runs/works to Drive"
    )
    p_up.add_argument(
        "--no-tunnel", action="store_true", help="Stop after starting remote ComfyUI without opening tunnel"
    )
    p_up.add_argument("--open", action="store_true", help="Open http://127.0.0.1:<port> in default browser once ready")
    p_up.add_argument(
        "--share",
        action="store_true",
        help="Also open a public cloudflared tunnel for mobile use until the session ends",
    )

    p_watch = sub.add_parser("watch", help="Poll until target GPU becomes available and reserve it")
    p_watch.add_argument("--gpu", help="Target GPU (from Colab configuration)")
    p_watch.add_argument("-s", "--session", help="Session name to reserve (default: comfy-<gpu>)")
    p_watch.add_argument("--interval", type=int, default=120, help="Seconds between probes (default: 120)")
    p_watch.add_argument("--max", type=int, default=30, help="Max probe attempts (default: 30)")
    p_watch.add_argument("--up", action="store_true", help="Immediately mount, deploy, and start tunnel once reserved")
    p_watch.add_argument("--port", type=int, help="Local port when --up is passed")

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
