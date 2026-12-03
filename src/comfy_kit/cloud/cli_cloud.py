"""Colab CLI parser and handlers (`comfy-kit cloud ...` and standalone `comfy-cloud ...`)."""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Callable
from dataclasses import asdict

from comfy_kit.bundled_nodes import PROMPT_IDE, bundled_node_files
from comfy_kit.cli_args import arg_bool, arg_int, opt_int, opt_str
from comfy_kit.cloud import colab_runner, remote_scripts
from comfy_kit.cloud.deploy import deploy_and_tunnel, reserve_gpu_session
from comfy_kit.cloud.share import print_share_banner, start_share_tunnel
from comfy_kit.cloud.ssh_tunnel import check_ssh_key_unencrypted, run_tunnel, stop_local_tunnels
from comfy_kit.cloud.syncer import sync_live, sync_to_staging
from comfy_kit.host_tools import find_tool, is_port_open
from comfy_kit.types import KitConfig, as_opt_table, as_table_list
from comfy_kit.verifier import probe_endpoint


def _find_session(sessions: list[colab_runner.SessionInfo], selector: str) -> colab_runner.SessionInfo | None:
    tracked = next((s for s in sessions if s.is_tracked and s.name == selector), None)
    if tracked is not None:
        return tracked
    return next((s for s in sessions if s.endpoint == selector), None)


def resolve_target_session(
    sessions: list[colab_runner.SessionInfo],
    selector: str | None,
    *,
    default_name: str | None = None,
    allow_untracked: bool = True,
) -> tuple[colab_runner.SessionInfo | None, str, int]:
    if not sessions:
        return None, "No active Colab sessions.", 1
    choices = ", ".join(s.name if s.is_tracked else s.endpoint for s in sessions)
    if selector:
        hit = _find_session(sessions, selector)
        if hit is None:
            return None, f"No active Colab runtime named '{selector}'. Active: {choices}.", 2
    elif len(sessions) == 1:
        hit = sessions[0]
    elif default_name and (default_hit := _find_session(sessions, default_name)) is not None:
        hit = default_hit
    else:
        return None, f"Multiple active Colab sessions ({choices}); pass -s <name>.", 2

    if not allow_untracked and not hit.is_tracked:
        msg = (
            "That session was not started by this CLI (`?`), so it cannot be reached with `colab exec`. "
            "Start it with `comfy-cloud up`, or run cloudflared inside the notebook instead."
        )
        return None, msg, 1
    return hit, "", 0


def cmd_up(cfg: KitConfig, args: argparse.Namespace) -> int:
    gpu = (opt_str(args, "gpu") or cfg.colab.gpu).upper()
    session = opt_str(args, "session") or (
        f"comfy-{gpu.lower()}" if gpu != cfg.colab.gpu.upper() else cfg.colab.session
    )
    local_port = arg_int(args, "port", cfg.colab.local_port)
    no_tunnel = arg_bool(args, "no_tunnel")
    stage_profile, stage_source = remote_scripts.resolve_stage_options(
        cfg, opt_str(args, "profile"), opt_str(args, "source")
    )

    if not no_tunnel and is_port_open(local_port):
        print(
            f"[comfy-cloud] ERROR: Local port {local_port} is already in use. "
            f"Pass `--port {local_port + 1}` or stop the existing tunnel first.",
            file=sys.stderr,
        )
        return 1

    active = {s.name: s for s in colab_runner.list_sessions()}
    existing = active.get(session)
    if existing is not None and (gpu == "CPU" or existing.hardware.upper() == gpu):
        print(f"[comfy-cloud] Reusing existing session '{session}' ({existing.hardware}).", flush=True)
    else:
        if existing is not None:
            print(f"[comfy-cloud] Replacing {existing.hardware} session '{session}' with {gpu}...", flush=True)
            if existing.is_tracked:
                stop_local_tunnels(session=existing.name)
            colab_runner.stop_session_info(existing)
        print(f"[comfy-cloud] Provisioning {gpu} session '{session}'...", flush=True)
        try:
            colab_runner.create_session(session, gpu=gpu)
        except colab_runner.GpuUnavailableError as exc:
            if fb_raw := opt_str(args, "fallback"):
                fb = fb_raw.upper()
                print(f"[comfy-cloud] {exc} Falling back to {fb}...", flush=True)
                colab_runner.create_session(session, gpu=fb)
            else:
                hint = f"comfy-cloud watch --gpu {gpu} --up"
                print(f"[comfy-cloud] {exc}\nHint: run `{hint}` or `comfy-cloud up --gpu A100`.", file=sys.stderr)
                return 3

    return deploy_and_tunnel(
        cfg,
        session,
        ephemeral=arg_bool(args, "ephemeral"),
        stage_profile=stage_profile,
        stage_source=stage_source,
        no_persist_ide=arg_bool(args, "no_persist_ide"),
        local_port=local_port,
        remote_port=cfg.colab.remote_port,
        no_tunnel=no_tunnel,
        open_browser=arg_bool(args, "open"),
        share=arg_bool(args, "share"),
    )


def cmd_share(cfg: KitConfig, args: argparse.Namespace) -> int:
    selected, err, rc = resolve_target_session(
        colab_runner.list_sessions(), opt_str(args, "session"), default_name=cfg.colab.session, allow_untracked=False
    )
    if selected is None:
        print(f"[comfy-cloud] ERROR: {err}", file=sys.stderr)
        return rc
    url = start_share_tunnel(selected.name, arg_int(args, "remote_port", cfg.colab.remote_port))
    print_share_banner(url)
    return 0


def cmd_watch(cfg: KitConfig, args: argparse.Namespace) -> int:
    gpu = (opt_str(args, "gpu") or cfg.colab.gpu).upper()
    session = opt_str(args, "session") or f"comfy-{gpu.lower()}"
    should_up = arg_bool(args, "up")
    stage_profile, stage_source = remote_scripts.resolve_stage_options(
        cfg, opt_str(args, "profile"), opt_str(args, "source")
    )

    existing = {s.name: s for s in colab_runner.list_sessions()}
    if session in existing:
        print(f"[comfy-cloud] Session '{session}' is already active ({existing[session].hardware}).", flush=True)
    else:
        rc = reserve_gpu_session(
            session, gpu=gpu, max_probes=arg_int(args, "max", 30), interval=arg_int(args, "interval", 120)
        )
        if rc != 0:
            return rc
        if not should_up:
            print(f"Next: run `comfy-cloud up -s {session}` to mount Drive and start ComfyUI.")
            return 0

    if not should_up:
        return 0
    return deploy_and_tunnel(
        cfg,
        session,
        stage_profile=stage_profile,
        stage_source=stage_source,
        local_port=arg_int(args, "port", cfg.colab.local_port),
    )


def cmd_tunnel(cfg: KitConfig, args: argparse.Namespace) -> int:
    selected, err, _ = resolve_target_session(
        colab_runner.list_sessions(), opt_str(args, "session"), default_name=cfg.colab.session, allow_untracked=True
    )
    if selected is None:
        raise colab_runner.ColabCliError(err)

    local_port = arg_int(args, "port", cfg.colab.local_port)
    remote_port = arg_int(args, "remote_port", cfg.colab.remote_port)
    session = colab_runner.track_session(selected)

    def _on_ready(port: int) -> None:
        alive, stats = probe_endpoint(port)
        if alive and stats:
            devs = [str(d.get("name", "")) for d in as_table_list(stats.get("devices", []), "devices")]
            print(f"[comfy-cloud] ComfyUI reachable at http://127.0.0.1:{port} ({', '.join(devs)})", flush=True)
        else:
            print(f"[comfy-cloud] Tunnel open at http://127.0.0.1:{port} (ComfyUI not responding yet).", flush=True)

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


def _fmt_vram_gib(raw: object) -> float:
    return (float(raw) if isinstance(raw, (int, float)) else 0.0) / (1024**3)


def cmd_status(cfg: KitConfig, args: argparse.Namespace) -> int:
    sessions, usage = colab_runner.list_sessions(), colab_runner.get_usage()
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
    print(
        "\n".join(f"  - [{s.name}] {s.hardware} ({s.shape}, {s.variant}) endpoint={s.endpoint}" for s in sessions)
        if sessions
        else "Sessions: none"
    )

    if alive and stats:
        sys_info = as_opt_table(stats.get("system")) or {}
        devs_list = as_table_list(stats.get("devices", []), "devices")
        dev_parts = [f"{d.get('name')} ({_fmt_vram_gib(d.get('vram_total', 0)):.2f} GiB)" for d in devs_list]
        print(
            f"Local UI: http://127.0.0.1:{port} UP (ComfyUI {sys_info.get('comfyui_version')} | {', '.join(dev_parts)})"
        )
    else:
        print(f"Local UI: http://127.0.0.1:{port} not responding")
    return 0


def cmd_down(cfg: KitConfig, args: argparse.Namespace) -> int:
    sessions = colab_runner.list_sessions()
    targets = list(sessions)
    if not arg_bool(args, "all") and sessions:
        selected, err, rc = resolve_target_session(sessions, opt_str(args, "session"), allow_untracked=True)
        if selected is None:
            print(f"[comfy-cloud] {err}", file=sys.stderr)
            return rc
        targets = [selected]

    if not targets:
        killed = stop_local_tunnels(port=opt_int(args, "port"))
        usage = colab_runner.get_usage()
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
            colab_runner.stop_session_info(s)
            stopped.append(s.name)
        except colab_runner.ColabCliError as exc:
            print(f"[comfy-cloud] ERROR: {exc}", file=sys.stderr)
            failed.append(s.name)

    usage, remaining = colab_runner.get_usage(), colab_runner.list_sessions()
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
        selected, err, rc = resolve_target_session(
            colab_runner.list_sessions(), opt_str(args, "session"), allow_untracked=False
        )
        if selected is None:
            print(f"[comfy-cloud] ERROR: {err}", file=sys.stderr)
            return rc

        info = sync_live(
            cfg,
            selected.name,
            workflows_only=wf_only,
            plugins_only=plugins_only,
            restart=arg_bool(args, "restart"),
            port=arg_int(args, "port", cfg.colab.remote_port),
        )
        print(
            f"[comfy-cloud] Live sync -> '{selected.name}' via {info['transport']} "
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
    session = opt_str(args, "session") or "fetch"
    created = False
    active = {s.name for s in colab_runner.list_sessions()}
    if session not in active:
        print(f"[comfy-cloud] Provisioning free CPU session '{session}'...", flush=True)
        colab_runner.create_session(session, gpu=None)
        created = True

    try:
        colab_runner.mount_drive(session, cfg.colab.drive_root)
        payload = remote_scripts.build_fetch_models_payload(cfg, verify_existing_sha256=arg_bool(args, "verify"))
        script = remote_scripts.render_remote_script("fetch_hf_models.py", payload)
        rc, _ = colab_runner.exec_script(
            session, script, timeout=0, env=remote_scripts.resolve_hf_env(cfg), stream=True
        )
        return rc
    finally:
        if created:
            print(f"[comfy-cloud] Releasing CPU session '{session}'...", flush=True)
            colab_runner.stop_session(session)


def cmd_doctor(cfg: KitConfig, args: argparse.Namespace) -> int:
    issues = 0
    print(f"Manifest      : {cfg.manifest_path}")
    for tool_name, hint in (("colab", None), ("ssh", "OpenSSH client not found in PATH")):
        try:
            exe = colab_runner.find_colab_exe() if tool_name == "colab" else find_tool(tool_name)
        except colab_runner.ColabCliError as exc:
            print(f"[FAIL] {tool_name:7s}: {exc}")
            issues += 1
            continue
        print(f"[{'OK' if exe else 'FAIL'}] {tool_name:7s}: {exe or hint}")
        issues += 0 if exe else 1

    key_path = cfg.colab.ssh_key_path
    key_ok = check_ssh_key_unencrypted(key_path)
    print(
        f"[{'OK' if key_ok else 'WARN'}] ssh_key  : {key_path} "
        + ("(unencrypted ed25519)" if key_ok else "missing or encrypted; will auto-generate on `up`/`tunnel`")
    )

    try:
        usage, sessions = colab_runner.get_usage(), colab_runner.list_sessions()
        print(
            f"[OK] auth     : balance={usage.balance:.2f} CU, rate={usage.rate_hourly:.2f}/hr, "
            f"sessions={[s.name for s in sessions]}"
        )
    except (colab_runner.ColabCliError, OSError, ValueError) as exc:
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
    issues += 0 if fk_file.is_file() else 1

    port = arg_int(args, "port", cfg.colab.local_port)
    print(
        f"[INFO] port {port}: listening (ComfyUI responding={probe_endpoint(port)[0]})"
        if is_port_open(port)
        else f"[OK] port {port}: free"
    )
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
