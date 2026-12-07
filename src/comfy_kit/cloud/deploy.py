"""Remote Colab deployment orchestration."""

from __future__ import annotations

import sys
import threading
import time
import webbrowser
from collections.abc import Callable
from functools import partial

from comfy_kit.cloud import colab_runner
from comfy_kit.cloud.colab_runner import (
    AssignmentUncertainError,
    ColabTransportError,
    GpuUnavailableError,
    exec_script,
    mount_drive,
)
from comfy_kit.cloud.colab_sdk_adapter import ColabCliError
from comfy_kit.cloud.remote_scripts import (
    build_link_start_payload,
    build_setup_payload,
    render_remote_script,
    resolve_hf_env,
)
from comfy_kit.cloud.share import print_share_banner, start_share_tunnel
from comfy_kit.cloud.ssh_tunnel import run_tunnel
from comfy_kit.types import KitConfig
from comfy_kit.verifier import format_verify_summary, verify_endpoint


def reserve_gpu_session(
    session: str,
    *,
    gpu: str,
    max_probes: int = 30,
    interval: int = 120,
    cancel_event: threading.Event | None = None,
    on_output: Callable[[str], None] | None = None,
) -> int:
    """Poll until `gpu` can be reserved as `session`; returns 0 on success, 3 on timeout, 130 on Ctrl+C."""
    stop = cancel_event if cancel_event is not None else threading.Event()
    log = on_output if on_output is not None else partial(print, flush=True)
    uncertain = False
    try:
        for attempt in range(1, max_probes + 1):
            if stop.is_set():
                return 130
            ts = time.strftime("%H:%M:%S")
            if uncertain:
                log(f"[{ts}] Probe {attempt}/{max_probes}: checking assignment '{session}'...")
                try:
                    sessions = colab_runner.list_sessions(cancel_event=cancel_event)
                except ColabTransportError:
                    if stop.is_set():
                        return 130
                    log(f"[comfy-cloud] Assignment check unavailable. Next probe in {interval}s.")
                    if attempt < max_probes and stop.wait(interval):
                        return 130
                    continue
                if any(session in {item.name, item.endpoint} for item in sessions):
                    log(f"[comfy-cloud] Reserved {gpu} session '{session}'.")
                    return 0
                uncertain = False
            log(f"[{ts}] Probe {attempt}/{max_probes}: requesting {gpu} as '{session}'...")
            try:
                colab_runner.create_session(session, gpu=gpu, retries=0, cancel_event=cancel_event, on_output=on_output)
            except GpuUnavailableError:
                if attempt == max_probes:
                    break
                log(f"[comfy-cloud] {gpu} is temporarily unavailable. Next probe in {interval}s.")
                if stop.wait(interval):
                    return 130
            except AssignmentUncertainError:
                uncertain = True
                log(f"[comfy-cloud] Assignment result unknown. Checking existing sessions in {interval}s.")
                if attempt < max_probes and stop.wait(interval):
                    return 130
            except ColabCliError:
                if stop.is_set():
                    return 130
                raise
            else:
                log(f"[comfy-cloud] Reserved {gpu} session '{session}'.")
                return 0
    except KeyboardInterrupt:
        log("[comfy-cloud] Watch cancelled by user.")
        return 130
    message = f"[comfy-cloud] Timed out after {max_probes} probes without {gpu} availability."
    if on_output is None:
        print(message, file=sys.stderr)
    else:
        log(message)
    return 3


def run_remote_deploy(
    cfg: KitConfig,
    session: str,
    *,
    ephemeral: bool,
    stage_profile: str | None = None,
    stage_source: str | None = None,
    remote_port: int,
) -> None:
    hf_env = resolve_hf_env(cfg)
    setup_payload = build_setup_payload(
        cfg,
        stage_profile=stage_profile,
        stage_source=stage_source,
    )
    setup_script = render_remote_script("setup.py", setup_payload)
    rc, out = exec_script(session, setup_script, timeout=0, env=hf_env, stream=True)
    if rc != 0 or "SETUP_COMPLETE" not in out:
        raise ColabCliError(f"Remote setup failed on '{session}' (exit {rc}).")

    start_payload = build_link_start_payload(
        cfg,
        include_stager=False,
        stage_profile=stage_profile,
        stage_source=stage_source,
        ephemeral_output=cfg.colab.ephemeral_output or ephemeral,
        remote_port=remote_port,
    )
    start_script = render_remote_script("link_and_start.py", start_payload)
    rc, out = exec_script(session, start_script, timeout=0, env=hf_env, stream=True)
    if rc != 0 or "COMFYUI_READY" not in out:
        raise ColabCliError(f"Remote ComfyUI startup failed on '{session}' (exit {rc}).")


def deploy_and_tunnel(
    cfg: KitConfig,
    session: str,
    *,
    ephemeral: bool = False,
    stage_profile: str | None = None,
    stage_source: str | None = None,
    local_port: int | None = None,
    remote_port: int | None = None,
    no_tunnel: bool = False,
    open_browser: bool = False,
    share: bool = False,
) -> int:
    actual_local_port = cfg.colab.local_port if local_port is None else local_port
    actual_remote_port = cfg.colab.remote_port if remote_port is None else remote_port
    print(f"[comfy-cloud] Mounting Google Drive on '{session}'...", flush=True)
    mount_drive(session, cfg.colab.drive_root)

    print(f"[comfy-cloud] Building ComfyUI and starting NVMe model staging on '{session}'...", flush=True)
    run_remote_deploy(
        cfg,
        session,
        ephemeral=ephemeral,
        stage_profile=stage_profile,
        stage_source=stage_source,
        remote_port=actual_remote_port,
    )

    if share:
        print(f"[comfy-cloud] Opening public share tunnel on '{session}'...", flush=True)
        try:
            print_share_banner(start_share_tunnel(session, actual_remote_port))
        except ColabCliError as exc:
            # Share is an add-on: ComfyUI itself is up, so warn and continue.
            print(f"[comfy-cloud] WARNING: share tunnel failed: {exc}", file=sys.stderr)

    if no_tunnel:
        print(f"[comfy-cloud] ComfyUI is ready on remote '{session}' (port {actual_remote_port}).")
        print(f"Run `comfy-cloud tunnel -s {session} --port {actual_local_port}` when ready to connect.")
        return 0

    def _on_ready(port: int) -> None:
        res = verify_endpoint(cfg, port=port, retries=5, delay=1.0)
        print(format_verify_summary(res, port), flush=True)
        if open_browser:
            webbrowser.open(f"http://127.0.0.1:{port}")

    return run_tunnel(
        session=session,
        key_path=cfg.colab.ssh_key_path,
        local_port=actual_local_port,
        remote_port=actual_remote_port,
        reconnect=True,
        connect_timeout=cfg.colab.ssh_connect_timeout,
        startup_timeout=cfg.colab.ssh_startup_timeout,
        on_ready=_on_ready,
    )
