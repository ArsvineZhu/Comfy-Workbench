"""Colab CLI command handlers (`comfy-kit cloud ...` and standalone `comfy-cloud ...`)."""

from __future__ import annotations

import argparse
import json
import sys
import time
from collections.abc import Callable
from dataclasses import asdict

from comfy_kit.bundled_nodes import PROMPT_IDE, bundled_node_files
from comfy_kit.cloud.colab_runner import (
    ColabCliError,
    GpuUnavailableError,
    create_session,
    exec_script,
    find_colab_exe,
    get_usage,
    list_sessions,
    mount_drive,
    stop_session,
    stop_session_info,
    track_session,
)
from comfy_kit.cloud.deploy import arg_bool, arg_int, arg_opt_int, arg_opt_str, deploy_and_tunnel
from comfy_kit.cloud.share import start_share_tunnel
from comfy_kit.cloud.ssh_tunnel import check_ssh_key_unencrypted, run_tunnel, stop_local_tunnels
from comfy_kit.cloud.syncer import sync_live, sync_to_staging
from comfy_kit.host_tools import find_tool, is_port_open
from comfy_kit.manifest import build_remote_payload, render_remote_script
from comfy_kit.types import KitConfig, as_opt_table, as_table_list
from comfy_kit.verifier import probe_endpoint


def cmd_up(cfg: KitConfig, args: argparse.Namespace) -> int:
    gpu = (arg_opt_str(args, "gpu") or cfg.colab.gpu).upper()
    session = arg_opt_str(args, "session") or (
        f"comfy-{gpu.lower()}" if gpu != cfg.colab.gpu.upper() else cfg.colab.session
    )
    local_port = arg_int(args, "port", cfg.colab.local_port)
    remote_port = cfg.colab.remote_port
    no_tunnel = arg_bool(args, "no_tunnel")

    if not no_tunnel and is_port_open(local_port):
        print(
            f"[comfy-cloud] ERROR: Local port {local_port} is already in use. "
            f"Pass `--port {local_port + 1}` or stop the existing tunnel first.",
            file=sys.stderr,
        )
        return 1

    active = {s.name: s for s in list_sessions()}
    if session in active:
        print(f"[comfy-cloud] Reusing existing session '{session}' ({active[session].hardware}).", flush=True)
    else:
        print(f"[comfy-cloud] Provisioning {gpu} session '{session}'...", flush=True)
        try:
            create_session(session, gpu=gpu)
        except GpuUnavailableError as exc:
            fb_raw = arg_opt_str(args, "fallback")
            if fb_raw:
                fb = fb_raw.upper()
                print(f"[comfy-cloud] {exc} Falling back to {fb}...", flush=True)
                create_session(session, gpu=fb)
            else:
                print(f"[comfy-cloud] {exc}", file=sys.stderr)
                print(
                    f"Hint: run `comfy-cloud watch --gpu {gpu} --up` or `comfy-cloud up --gpu A100`.", file=sys.stderr
                )
                return 3

    return deploy_and_tunnel(
        cfg,
        session,
        ephemeral=arg_bool(args, "ephemeral"),
        no_nvme=arg_bool(args, "no_nvme"),
        no_persist_ide=arg_bool(args, "no_persist_ide"),
        local_port=local_port,
        remote_port=remote_port,
        no_tunnel=no_tunnel,
        open_browser=arg_bool(args, "open"),
        share=arg_bool(args, "share"),
    )


def cmd_share(cfg: KitConfig, args: argparse.Namespace) -> int:
    sessions = list_sessions()
    session = arg_opt_str(args, "session")
    if not session:
        if len(sessions) == 1:
            session = sessions[0].name
        elif not sessions:
            print("[comfy-cloud] ERROR: No active Colab sessions.", file=sys.stderr)
            return 1
        else:
            session = cfg.colab.session

    if session == "?":
        print(
            "[comfy-cloud] ERROR: That session was not started by this CLI, so it cannot be "
            "reached with `colab exec`. Start it with `comfy-cloud up`, or run cloudflared "
            "inside the notebook instead.",
            file=sys.stderr,
        )
        return 1

    remote_port = arg_int(args, "remote_port", cfg.colab.remote_port)
    try:
        url = start_share_tunnel(session, remote_port)
    except ColabCliError as exc:
        print(f"[comfy-cloud] ERROR: {exc}", file=sys.stderr)
        return 1

    print(
        "[comfy-cloud] Phone share URL (public: anyone with this link can use the "
        "ComfyUI; it dies when the session stops):"
    )
    print(url)
    return 0


def cmd_watch(cfg: KitConfig, args: argparse.Namespace) -> int:
    gpu = (arg_opt_str(args, "gpu") or cfg.colab.gpu).upper()
    session = arg_opt_str(args, "session") or f"comfy-{gpu.lower()}"
    max_probes = arg_int(args, "max", 30)
    interval = arg_int(args, "interval", 120)
    should_up = arg_bool(args, "up")
    local_port = arg_int(args, "port", cfg.colab.local_port)

    existing = {s.name: s for s in list_sessions()}
    if session in existing:
        print(f"[comfy-cloud] Session '{session}' is already active ({existing[session].hardware}).", flush=True)
        if not should_up:
            return 0
        return deploy_and_tunnel(
            cfg,
            session,
            ephemeral=False,
            no_nvme=False,
            no_persist_ide=False,
            local_port=local_port,
            remote_port=cfg.colab.remote_port,
            no_tunnel=False,
            open_browser=False,
        )

    for attempt in range(1, max_probes + 1):
        ts = time.strftime("%H:%M:%S")
        try:
            print(f"[{ts}] Probe {attempt}/{max_probes}: requesting {gpu} as '{session}'...", flush=True)
            create_session(session, gpu=gpu, retries=0)
            sys.stdout.write("\a")
            sys.stdout.flush()
            print(f"[comfy-cloud] SUCCESS: Reserved {gpu} session '{session}'!", flush=True)
            if not should_up:
                print(f"Next: run `comfy-cloud up -s {session}` to mount Drive and start ComfyUI.")
                return 0
            return deploy_and_tunnel(
                cfg,
                session,
                ephemeral=False,
                no_nvme=False,
                no_persist_ide=False,
                local_port=local_port,
                remote_port=cfg.colab.remote_port,
                no_tunnel=False,
                open_browser=False,
            )
        except GpuUnavailableError:
            if attempt < max_probes:
                time.sleep(interval)
        except KeyboardInterrupt:
            print("\n[comfy-cloud] Watch cancelled by user.")
            return 130

    print(f"[comfy-cloud] Timed out after {max_probes} probes without {gpu} availability.", file=sys.stderr)
    return 3


def cmd_tunnel(cfg: KitConfig, args: argparse.Namespace) -> int:
    sessions = list_sessions()
    if not sessions:
        raise ColabCliError("No active Colab sessions.")
    selector = arg_opt_str(args, "session")
    if selector is None and len(sessions) == 1:
        selected = sessions[0]
    else:
        selector = selector or cfg.colab.session
        selected = next((entry for entry in sessions if entry.is_tracked and entry.name == selector), None)
        if selected is None:
            selected = next((entry for entry in sessions if entry.endpoint == selector), None)
        if selected is None:
            choices = ", ".join(entry.name if entry.is_tracked else entry.endpoint for entry in sessions)
            raise ColabCliError(f"No active Colab runtime named '{selector}'. Choose one with -s: {choices}.")

    local_port = arg_int(args, "port", cfg.colab.local_port)
    remote_port = arg_int(args, "remote_port", cfg.colab.remote_port)
    session = track_session(selected)

    def _on_ready(port: int) -> None:
        alive, stats = probe_endpoint(port)
        if alive and stats:
            devs_list = as_table_list(stats.get("devices", []), "devices")
            devs = [str(d.get("name", "")) for d in devs_list]
            print(f"[comfy-cloud] ComfyUI reachable at http://127.0.0.1:{port} ({', '.join(devs)})", flush=True)
        else:
            print(
                f"[comfy-cloud] Tunnel open at http://127.0.0.1:{port} (remote ComfyUI not responding yet).",
                flush=True,
            )

    return run_tunnel(
        session=session,
        key_path=cfg.colab.ssh_key_path,
        local_port=local_port,
        remote_port=remote_port,
        reconnect=arg_bool(args, "reconnect"),
        connect_timeout=cfg.colab.ssh_connect_timeout,
        startup_timeout=cfg.colab.ssh_startup_timeout,
        on_ready=_on_ready,
    )


def cmd_status(cfg: KitConfig, args: argparse.Namespace) -> int:
    sessions = list_sessions()
    usage = get_usage()
    port = arg_int(args, "port", cfg.colab.local_port)
    alive, stats = probe_endpoint(port)

    if arg_bool(args, "json"):
        payload: dict[str, object] = {
            "sessions": [asdict(s) for s in sessions],
            "usage": asdict(usage),
            "local_port": port,
            "tunnel_comfy_alive": alive,
            "system_stats": stats,
        }
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return 0

    est_hours = f"{usage.balance / usage.rate_hourly:.1f}h" if usage.rate_hourly > 0 else "idle"
    print(
        f"Balance: {usage.balance:.2f} CU | Rate: {usage.rate_hourly:.2f} CU/hr | "
        f"Active: {usage.active_assignments} | Est. remaining: {est_hours}"
    )
    if not sessions:
        print("Sessions: none")
    else:
        for s in sessions:
            print(f"  - [{s.name}] {s.hardware} ({s.shape}, {s.variant}) endpoint={s.endpoint}")

    if alive and stats:
        sys_info = as_opt_table(stats.get("system")) or {}
        devs_list = as_table_list(stats.get("devices", []), "devices")
        dev_parts: list[str] = []
        for d in devs_list:
            vram = d.get("vram_total", 0)
            vram_num = float(vram) if isinstance(vram, (int, float)) else 0.0
            dev_parts.append(f"{d.get('name')} ({vram_num / (1024**3):.2f} GiB)")
        print(
            f"Local UI: http://127.0.0.1:{port} UP (ComfyUI {sys_info.get('comfyui_version')} | {', '.join(dev_parts)})"
        )
    else:
        print(f"Local UI: http://127.0.0.1:{port} not responding")
    return 0


def cmd_down(cfg: KitConfig, args: argparse.Namespace) -> int:
    sessions = list_sessions()
    arg_session = arg_opt_str(args, "session")
    if arg_bool(args, "all"):
        targets = list(sessions)
    elif arg_session:
        # Accept a session name or a raw endpoint; both identify a session.
        hit = next((s for s in sessions if s.name == arg_session or s.endpoint == arg_session), None)
        if hit is None:
            names = [s.name for s in sessions]
            print(f"[comfy-cloud] No active session '{arg_session}'. Active: {names}", file=sys.stderr)
            return 2
        targets = [hit]
    elif len(sessions) == 1:
        targets = list(sessions)
    elif not sessions:
        targets = []
    else:
        names = [s.name for s in sessions]
        print(f"[comfy-cloud] Multiple active sessions ({names}); pass a session name or --all.", file=sys.stderr)
        return 2

    if not targets:
        killed = stop_local_tunnels(port=arg_opt_int(args, "port"))
        usage = get_usage()
        print(
            f"No active sessions on server (closed {killed} local tunnel(s)). "
            f"Rate: {usage.rate_hourly:.2f}/hr, Active: {usage.active_assignments}, Balance: {usage.balance:.2f} CU."
        )
        return 0

    stopped: list[str] = []
    failed: list[str] = []
    for s in targets:
        killed = stop_local_tunnels(session=s.name) if s.is_tracked else 0
        label = s.name if s.is_tracked else f"{s.endpoint} (not tracked locally)"
        print(f"[comfy-cloud] Stopping session '{label}' (closed {killed} local tunnel(s))...", flush=True)
        try:
            stop_session_info(s)
            stopped.append(s.name)
        except ColabCliError as exc:
            print(f"[comfy-cloud] ERROR: {exc}", file=sys.stderr)
            failed.append(s.name)

    usage = get_usage()
    remaining = list_sessions()
    print(
        f"Stopped {stopped}. Active: {usage.active_assignments} | "
        f"Rate: {usage.rate_hourly:.2f} CU/hr | Balance: {usage.balance:.2f} CU"
    )
    if remaining:
        print("Still running:", [s.name for s in remaining])
    # Never claim success while a session is still burning compute units.
    return 1 if failed or remaining else 0


def cmd_sync(cfg: KitConfig, args: argparse.Namespace) -> int:
    wf_only = arg_bool(args, "workflows_only")
    plugins_only = arg_bool(args, "plugins_only")
    if arg_bool(args, "live"):
        sessions = list_sessions()
        session = arg_opt_str(args, "session")
        if not session:
            if len(sessions) == 1:
                session = sessions[0].name
            elif not sessions:
                print("[comfy-cloud] ERROR: No active Colab session for --live sync.", file=sys.stderr)
                return 1
            else:
                names = [s.name for s in sessions]
                print(f"[comfy-cloud] Multiple active sessions ({names}); pass -s <name>.", file=sys.stderr)
                return 2

        info = sync_live(
            cfg,
            session,
            workflows_only=wf_only,
            plugins_only=plugins_only,
            restart=arg_bool(args, "restart"),
            port=arg_int(args, "port", cfg.colab.remote_port),
        )
        print(
            f"[comfy-cloud] Live sync -> '{session}' via {info['transport']} "
            f"(archive={info['archive_mb']} MB, prompt_ide_files={info['prompt_ide_files']}, "
            f"workflows={info['workflows']}, restarted={info['restarted']})"
        )
        return 0

    st_info = sync_to_staging(cfg, workflows_only=wf_only, plugins_only=plugins_only)
    print(
        f"[comfy-cloud] Staging updated at {st_info['staging_root']} "
        f"(prompt_ide_files={st_info['prompt_ide_files']} / {st_info['prompt_ide_mb']} MB, "
        f"fineknobs={st_info['fineknobs']}, workflows={st_info['workflows']})"
    )
    return 0


def cmd_fetch_models(cfg: KitConfig, args: argparse.Namespace) -> int:
    session = arg_opt_str(args, "session") or "fetch"
    created = False
    active = {s.name for s in list_sessions()}
    if session not in active:
        print(f"[comfy-cloud] Provisioning free CPU session '{session}'...", flush=True)
        create_session(session, gpu=None)
        created = True

    try:
        mount_drive(session, cfg.colab.drive_root)
        payload = build_remote_payload(
            cfg,
            include_fineknobs=False,
            verify_existing_sha256=arg_bool(args, "verify"),
        )
        script = render_remote_script("fetch_hf_models.py", payload)
        rc, _ = exec_script(session, script, timeout=0, stream=True)
        return rc
    finally:
        if created:
            print(f"[comfy-cloud] Releasing CPU session '{session}'...", flush=True)
            stop_session(session)


def cmd_doctor(cfg: KitConfig, args: argparse.Namespace) -> int:
    issues = 0
    print(f"Manifest      : {cfg.manifest_path}")

    try:
        colab_exe = find_colab_exe()
        print(f"[OK] colab    : {colab_exe}")
    except ColabCliError as exc:
        print(f"[FAIL] colab  : {exc}")
        issues += 1

    ssh_exe = find_tool("ssh")
    if ssh_exe:
        print(f"[OK] ssh      : {ssh_exe}")
    else:
        print("[FAIL] ssh    : OpenSSH client not found in PATH")
        issues += 1

    key_path = cfg.colab.ssh_key_path
    if check_ssh_key_unencrypted(key_path):
        print(f"[OK] ssh_key  : {key_path} (unencrypted ed25519)")
    else:
        print(f"[WARN] ssh_key: {key_path} missing or encrypted; will auto-generate on `up`/`tunnel`")

    try:
        usage = get_usage()
        sessions = list_sessions()
        print(
            f"[OK] auth     : balance={usage.balance:.2f} CU, rate={usage.rate_hourly:.2f}/hr, "
            f"sessions={[s.name for s in sessions]}"
        )
    except (ColabCliError, OSError, ValueError) as exc:
        print(f"[FAIL] auth   : {exc}")
        issues += 1

    try:
        pide_files = bundled_node_files(cfg).get(PROMPT_IDE, [])
        total_mb = sum(src.stat().st_size for src, _ in pide_files) / (1024 * 1024)
        print(f"[OK] promptIDE: {len(pide_files)} runtime files ({total_mb:.2f} MB) from repo")
    except OSError as exc:
        print(f"[FAIL] promptIDE: {exc}")
        issues += 1

    fk_file = cfg.repo_root / "custom_nodes/FineKnobs/__init__.py"
    print(f"[{'OK' if fk_file.is_file() else 'FAIL'}] FineKnobs: {fk_file}")
    if not fk_file.is_file():
        issues += 1

    port = arg_int(args, "port", cfg.colab.local_port)
    if is_port_open(port):
        alive, _ = probe_endpoint(port)
        print(f"[INFO] port {port}: listening (ComfyUI responding={alive})")
    else:
        print(f"[OK] port {port}: free")

    return 1 if issues else 0


CloudHandler = Callable[[KitConfig, argparse.Namespace], int]

CLOUD_HANDLERS: dict[str, CloudHandler] = {
    "up": cmd_up,
    "watch": cmd_watch,
    "tunnel": cmd_tunnel,
    "share": cmd_share,
    "status": cmd_status,
    "down": cmd_down,
    "sync": cmd_sync,
    "fetch-models": cmd_fetch_models,
    "doctor": cmd_doctor,
}
