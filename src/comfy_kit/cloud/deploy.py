"""Remote Colab deployment orchestration and argument helpers."""

from __future__ import annotations

import argparse
import sys
import webbrowser

from comfy_kit.cloud.colab_runner import ColabCliError, exec_script, mount_drive
from comfy_kit.cloud.share import start_share_tunnel
from comfy_kit.cloud.ssh_tunnel import run_tunnel
from comfy_kit.manifest import build_remote_payload, render_remote_script
from comfy_kit.types import KitConfig
from comfy_kit.verifier import format_verify_summary, verify_endpoint


def arg_opt_str(args: argparse.Namespace, name: str) -> str | None:
    val: object = getattr(args, name, None)
    return val if isinstance(val, str) and val else None


def arg_opt_int(args: argparse.Namespace, name: str) -> int | None:
    val: object = getattr(args, name, None)
    return val if isinstance(val, int) and not isinstance(val, bool) else None


def arg_int(args: argparse.Namespace, name: str, default: int) -> int:
    val = arg_opt_int(args, name)
    return val if val is not None else default


def arg_bool(args: argparse.Namespace, name: str) -> bool:
    return bool(getattr(args, name, False))


def run_remote_deploy(
    cfg: KitConfig,
    session: str,
    *,
    ephemeral: bool,
    no_nvme: bool,
    no_persist_ide: bool,
    remote_port: int,
) -> None:
    setup_payload = build_remote_payload(cfg, include_fineknobs=True)
    setup_script = render_remote_script("setup.py", setup_payload)
    rc, out = exec_script(session, setup_script, timeout=0, stream=True)
    if rc != 0 or "SETUP_COMPLETE" not in out:
        raise ColabCliError(f"Remote setup failed on '{session}' (exit {rc}).")

    start_payload = build_remote_payload(
        cfg,
        include_fineknobs=True,
        stage_models_to_nvme=cfg.colab.stage_models_to_nvme and not no_nvme,
        ephemeral_output=cfg.colab.ephemeral_output or ephemeral,
        persist_prompt_ide=cfg.colab.persist_prompt_ide and not no_persist_ide,
        remote_port=remote_port,
    )
    start_script = render_remote_script("link_and_start.py", start_payload)
    rc, out = exec_script(session, start_script, timeout=0, stream=True)
    if rc != 0 or "COMFYUI_READY" not in out:
        raise ColabCliError(f"Remote ComfyUI startup failed on '{session}' (exit {rc}).")


def deploy_and_tunnel(
    cfg: KitConfig,
    session: str,
    *,
    ephemeral: bool,
    no_nvme: bool,
    no_persist_ide: bool,
    local_port: int,
    remote_port: int,
    no_tunnel: bool,
    open_browser: bool,
    share: bool = False,
) -> int:
    print(f"[comfy-cloud] Mounting Google Drive on '{session}'...", flush=True)
    mount_drive(session, cfg.colab.drive_root)

    print(f"[comfy-cloud] Building ComfyUI and staging models on '{session}'...", flush=True)
    run_remote_deploy(
        cfg,
        session,
        ephemeral=ephemeral,
        no_nvme=no_nvme,
        no_persist_ide=no_persist_ide,
        remote_port=remote_port,
    )

    if share:
        print(f"[comfy-cloud] Opening public share tunnel on '{session}'...", flush=True)
        try:
            share_url = start_share_tunnel(session, remote_port)
            print(
                "[comfy-cloud] Phone share URL (public: anyone with this link can use the "
                "ComfyUI; it dies when the session stops):",
                flush=True,
            )
            print(share_url, flush=True)
        except ColabCliError as exc:
            # Share is an add-on: ComfyUI itself is up, so warn and continue.
            print(f"[comfy-cloud] WARNING: share tunnel failed: {exc}", file=sys.stderr)

    if no_tunnel:
        print(f"[comfy-cloud] ComfyUI is ready on remote '{session}' (port {remote_port}).")
        print(f"Run `comfy-cloud tunnel -s {session} --port {local_port}` when ready to connect.")
        return 0

    def _on_ready(port: int) -> None:
        res = verify_endpoint(cfg, port=port, retries=5, delay=1.0)
        print(format_verify_summary(res, port), flush=True)
        if open_browser:
            webbrowser.open(f"http://127.0.0.1:{port}")

    return run_tunnel(
        session=session,
        key_path=cfg.colab.ssh_key_path,
        local_port=local_port,
        remote_port=remote_port,
        reconnect=False,
        connect_timeout=cfg.colab.ssh_connect_timeout,
        startup_timeout=cfg.colab.ssh_startup_timeout,
        on_ready=_on_ready,
    )
