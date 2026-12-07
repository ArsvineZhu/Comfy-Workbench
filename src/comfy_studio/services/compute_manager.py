"""Compute control plane manager for cloud-first Colab sessions, SSH tunnels, and local ComfyUI."""

from __future__ import annotations

import contextlib
import logging
import os
import subprocess
import threading
import time
import urllib.parse
from collections import deque
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

from comfy_kit.cloud import colab_runner, remote_scripts
from comfy_kit.cloud.colab_sdk_adapter import ColabCliError, find_tracked_session_name
from comfy_kit.cloud.deploy import deploy_and_tunnel, reserve_gpu_session
from comfy_kit.cloud.remote_io import find_session, pick_session
from comfy_kit.cloud.share import start_share_tunnel
from comfy_kit.cloud.ssh_tunnel import discover_active_tunnels, ensure_ssh_key, run_tunnel, stop_local_tunnels
from comfy_kit.cloud.syncer import sync_live
from comfy_kit.host_tools import is_port_open
from comfy_kit.local_env import build_launch_command, sync_to_local
from comfy_kit.manifest import load_kit_config
from comfy_kit.types import KitConfig
from comfy_kit.verifier import endpoint_url, probe_endpoint
from comfy_studio.api import runtime_bridge
from comfy_studio.db import DbError
from comfy_studio.studio.types import is_json_dict

if TYPE_CHECKING:
    from comfy_studio.api.routes_core import StudioContext

_LAST_COLAB_TUNNEL = "last_colab_tunnel"
_LOGGER = logging.getLogger(__name__)


def _safe_kit_config() -> KitConfig | None:
    try:
        return load_kit_config()
    except (FileNotFoundError, OSError, ValueError):
        return None


def _format_tunnel_errors(errors: deque[str], fallback: str) -> str:
    tail = list(dict.fromkeys(line for line in tuple(errors) if line))[-3:]
    return " | ".join(tail) if tail else fallback


def _hardware_matches(existing_hw: str, requested_gpu: str) -> bool:
    return requested_gpu == "CPU" or requested_gpu in existing_hw.upper()


class ComputeManager:
    """Owns managed SSH tunnel threads and orchestrates cloud/local ComfyUI runtimes."""

    def __init__(self, ctx: StudioContext) -> None:
        self._ctx = ctx
        self._tunnel_threads: dict[str, threading.Thread] = {}
        self._tunnel_stops: dict[str, threading.Event] = {}
        self._tunnel_lock = threading.Lock()
        self._closed = threading.Event()

    def close(self) -> None:
        with self._tunnel_lock:
            self._closed.set()
            workers = tuple(self._tunnel_threads.values())
        self.stop_tunnel_manager(None)
        deadline = time.monotonic() + 2.0
        for worker in workers:
            if worker is not threading.current_thread():
                worker.join(max(0.0, deadline - time.monotonic()))

    def restore_tunnel_in_background(self) -> threading.Thread:
        thread = threading.Thread(target=self._restore_tunnel, daemon=True, name="colab-tunnel-restore")
        thread.start()
        return thread

    def _restore_tunnel(self) -> None:
        try:
            with self._tunnel_lock:
                if self._closed.is_set():
                    return
                saved = self._ctx.studio_store.get_kv(_LAST_COLAB_TUNNEL)
            cfg = _safe_kit_config()
            if cfg is None or self._closed.is_set():
                return
            saved = saved if is_json_dict(saved) else {}
            endpoint = saved.get("endpoint")
            saved_local = saved.get("localPort")
            saved_remote = saved.get("remotePort")
            local_port = saved_local if type(saved_local) is int and 0 < saved_local <= 65535 else cfg.colab.local_port
            remote_port = (
                saved_remote if type(saved_remote) is int and 0 < saved_remote <= 65535 else cfg.colab.remote_port
            )
            if is_port_open(local_port):
                return
            if isinstance(endpoint, str) and endpoint:
                selected = next(
                    (item for item in colab_runner.list_sessions() if item.endpoint == endpoint and item.is_tracked),
                    None,
                )
            else:
                gpu = self._ctx.get_settings()["defaultGpu"]
                name = find_tracked_session_name((cfg.colab.session, f"comfy-{gpu.lower()}"))
                if name is None:
                    return
                selected = find_session([item for item in colab_runner.list_sessions() if item.is_tracked], name)
            if selected is None:
                return
            if self._connect_tunnel(cfg, selected.name, local_port, remote_port, replace=False):
                self._remember_tunnel(selected.endpoint, local_port, remote_port)
                if not self._closed.is_set():
                    self._ctx.comfy_bridge.resolve_instances(force=True)
        except (ColabCliError, DbError, OSError, RuntimeError, ValueError) as exc:
            if not self._closed.is_set():
                _LOGGER.warning("恢复 Colab 隧道失败: %s", exc)

    def _remember_tunnel(self, endpoint: str, local_port: int, remote_port: int) -> None:
        with self._tunnel_lock:
            if not self._closed.is_set():
                self._ctx.studio_store.put_kv(
                    _LAST_COLAB_TUNNEL, {"endpoint": endpoint, "localPort": local_port, "remotePort": remote_port}
                )

    def stop_tunnel_manager(self, session_name: str | None = None) -> None:
        with self._tunnel_lock:
            keys = list(self._tunnel_stops) if session_name is None else [session_name]
            for key in keys:
                if (ev := self._tunnel_stops.pop(key, None)) is not None:
                    ev.set()
                self._tunnel_threads.pop(key, None)

    def ensure_colab_session(
        self,
        requested_session: str,
        gpu: str,
        *,
        log_fn: Callable[[str], None],
        stop_tunnels: bool = False,
        cancel_event: threading.Event | None = None,
    ) -> str:
        """Reuse a hardware-compatible Colab session or provision a fresh one."""
        log_fn("正在查询已有 Colab 会话…")
        sessions = colab_runner.list_sessions(cancel_event=cancel_event)
        existing = find_session(sessions, requested_session) if requested_session else None
        matching = [s for s in sessions if _hardware_matches(s.hardware, gpu)]

        if existing is not None and _hardware_matches(existing.hardware, gpu):
            log_fn(f"复用已有 Colab 会话 {existing.name} ({existing.hardware})")
            return colab_runner.track_session(existing) if not existing.is_tracked else existing.name

        if (
            not requested_session
            and (picked := pick_session(matching, prefer_gpu=(gpu != "CPU"), tracked_only=False)) is not None
        ):
            log_fn(f"复用已有 Colab 会话 {picked.name} ({picked.hardware})")
            return colab_runner.track_session(picked) if not picked.is_tracked else picked.name

        if existing is not None and not _hardware_matches(existing.hardware, gpu):
            log_fn(f"检测到已有会话 {existing.name} ({existing.hardware}) 与目标 {gpu} 不匹配, 正在释放并重建…")
            if stop_tunnels:
                self.stop_tunnel_manager(existing.name)
                if existing.endpoint != existing.name:
                    self.stop_tunnel_manager(existing.endpoint)
                if existing.is_tracked:
                    stop_local_tunnels(session=existing.name)
            colab_runner.stop_session_info(existing)

        chosen = requested_session or f"comfy-{gpu.lower()}"
        log_fn(f"正在申请 {gpu} 会话 {chosen}…")
        if gpu != "CPU":
            result = reserve_gpu_session(chosen, gpu=gpu, cancel_event=cancel_event, on_output=log_fn)
            if result == 130:
                raise ColabCliError("任务已取消。")
            if result != 0:
                raise ColabCliError(f"{gpu} 在等待期间始终未分配。")
        else:
            colab_runner.create_session(chosen, gpu=gpu, retries=0, cancel_event=cancel_event, on_output=log_fn)
        log_fn(f"{gpu} 会话已分配。正在确认云端状态…")
        refreshed = colab_runner.list_sessions(cancel_event=cancel_event)
        created = find_session(refreshed, chosen) or next((s for s in refreshed if not s.is_tracked), None)
        if created is not None and not created.is_tracked:
            with contextlib.suppress(ColabCliError, OSError):
                chosen = colab_runner.track_session(created)
        return chosen

    def start_tunnel_background(
        self,
        cfg: KitConfig,
        session_name: str,
        local_port: int,
        remote_port: int,
        *,
        log_fn: Callable[[str], None] | None = None,
    ) -> None:
        session_info = find_session(colab_runner.list_sessions(), session_name)
        if session_info is None:
            raise RuntimeError(f"未找到活跃 Colab 会话: {session_name}")
        tracked = colab_runner.track_session(session_info)
        if self._connect_tunnel(cfg, tracked, local_port, remote_port, replace=True, log_fn=log_fn):
            self._remember_tunnel(session_info.endpoint, local_port, remote_port)

    def _connect_tunnel(
        self,
        cfg: KitConfig,
        tracked: str,
        local_port: int,
        remote_port: int,
        *,
        replace: bool,
        log_fn: Callable[[str], None] | None = None,
    ) -> bool:
        if replace:
            self.stop_tunnel_manager(tracked)
            stop_local_tunnels(port=local_port)
            stop_local_tunnels(session=tracked)
            time.sleep(0.3)

        errors: deque[str] = deque(maxlen=20)
        stop_ev = threading.Event()

        def _on_stderr(line: str) -> None:
            errors.append(line)
            if log_fn is not None and line.strip():
                log_fn(line)

        def _run() -> None:
            run_tunnel(
                session=tracked,
                key_path=cfg.colab.ssh_key_path,
                local_port=local_port,
                remote_port=remote_port,
                reconnect=True,
                clear_stale_slots=replace,
                connect_timeout=cfg.colab.ssh_connect_timeout,
                startup_timeout=cfg.colab.ssh_startup_timeout,
                on_stderr=_on_stderr,
                stop_event=stop_ev,
            )

        with self._tunnel_lock:
            if self._closed.is_set() or (
                self._tunnel_threads.get(tracked) and self._tunnel_threads[tracked].is_alive()
            ):
                return False
            if not replace and (tracked in discover_active_tunnels() or is_port_open(local_port)):
                return False
            thread = threading.Thread(target=_run, daemon=True, name=f"colab-tunnel-{tracked}")
            self._tunnel_threads[tracked] = thread
            self._tunnel_stops[tracked] = stop_ev
            thread.start()

        deadline = time.monotonic() + 40.0
        while time.monotonic() < deadline:
            alive, _ = probe_endpoint(local_port, timeout=2.5)
            if alive:
                return not stop_ev.is_set()
            if not thread.is_alive():
                detail = _format_tunnel_errors(errors, "SSH 隧道进程异常退出")
                raise RuntimeError(f"建立 SSH 隧道失败 ({tracked} -> 127.0.0.1:{local_port}): {detail}")
            if stop_ev.wait(1.0):
                return False
        self.stop_tunnel_manager(tracked)
        if replace:
            stop_local_tunnels(port=local_port)
        detail = _format_tunnel_errors(errors, "等待 ComfyUI 端口响应超时")
        raise RuntimeError(f"建立 SSH 隧道超时 ({tracked} -> 127.0.0.1:{local_port}): {detail}")

    def status(self) -> dict[str, Any]:
        cfg = _safe_kit_config()
        settings = self._ctx.get_settings()
        # Quota and endpoint discovery have independent upstream calls.
        with ThreadPoolExecutor(max_workers=2) as pool:
            usage_result = pool.submit(self._colab_usage)
            all_instances = runtime_bridge.instances(
                http=self._ctx.comfy_http, local_ports=self._ctx.refresh_local_runtime().ports
            )
            usage_dict, usage_error = usage_result.result()

        prefer_kind = "colab" if settings["computeTarget"] == "cloud" else "local"
        active_url = next(
            (str(item["url"]) for item in all_instances if item.get("online") and item.get("kind") == prefer_kind),
            next((str(item["url"]) for item in all_instances if item.get("online")), ""),
        )
        local_cfg = (
            {
                "mode": cfg.local.mode,
                "comfyRoot": str(cfg.local.comfy_root),
                "port": cfg.local.port,
                "listen": cfg.local.listen,
                "installed": (cfg.local.comfy_root / "main.py").is_file(),
            }
            if cfg
            else None
        )
        return {
            "defaultTarget": settings["computeTarget"],
            "defaultGpu": settings["defaultGpu"],
            "defaultStageProfile": settings["defaultStageProfile"],
            "colabAvailable": usage_dict is not None,
            "usage": usage_dict,
            "usageError": usage_error,
            "instances": all_instances,
            "activeComfyUrl": active_url,
            "localConfig": local_cfg,
        }

    @staticmethod
    def _colab_usage() -> tuple[dict[str, Any] | None, str]:
        try:
            usage = colab_runner.get_usage()
        except (ColabCliError, OSError, ValueError) as exc:
            return None, str(exc)
        return {
            "balance": usage.balance,
            "rateHourly": usage.rate_hourly,
            "activeAssignments": usage.active_assignments,
            "estimatedHours": round(usage.balance / usage.rate_hourly, 1) if usage.rate_hourly > 0 else None,
        }, ""

    def colab_up(self, body: dict[str, Any]) -> dict[str, Any]:
        cfg = load_kit_config()
        settings = self._ctx.get_settings()
        gpu = str(body.get("gpu") or settings["defaultGpu"] or cfg.colab.gpu).upper()
        session = str(
            body.get("session") or (f"comfy-{gpu.lower()}" if gpu != cfg.colab.gpu.upper() else cfg.colab.session)
        )
        local_port = int(body.get("port") or cfg.colab.local_port)
        profile = str(body.get("profile") or settings["defaultStageProfile"] or cfg.colab.stage_profile)
        ephemeral = bool(body.get("ephemeral", False))

        def _task(log: Callable[[str], None], stop: threading.Event) -> dict[str, Any]:
            chosen = self.ensure_colab_session(session, gpu, log_fn=log, stop_tunnels=True, cancel_event=stop)
            rc = deploy_and_tunnel(
                cfg,
                chosen,
                ephemeral=ephemeral,
                stage_profile=profile,
                local_port=local_port,
                remote_port=cfg.colab.remote_port,
                no_tunnel=True,
            )
            if rc != 0:
                raise RuntimeError(f"云端部署失败 (退出码 {rc})")
            log(f"正在建立 SSH 隧道 -> http://127.0.0.1:{local_port}…")
            self.start_tunnel_background(cfg, chosen, local_port, cfg.colab.remote_port, log_fn=log)
            alive, _ = probe_endpoint(local_port, timeout=2.5)
            url = f"http://127.0.0.1:{local_port}"
            if not alive:
                raise RuntimeError(f"SSH 隧道已建立但 ComfyUI 未响应 ({url})")
            self._ctx.comfy_bridge.resolve_instances(force=True)
            log(f"隧道就绪: {url} (online={alive})")
            return {"session": chosen, "url": url, "online": alive}

        return {"job": self._ctx.jobs.start("colab-up", f"启动云端 {gpu} ({session})", _task)}

    def colab_tunnel(self, body: dict[str, Any]) -> dict[str, Any]:
        cfg = load_kit_config()
        session = str(body.get("session") or cfg.colab.session)
        local_port = int(body.get("port") or cfg.colab.local_port)
        self.start_tunnel_background(cfg, session, local_port, cfg.colab.remote_port)
        alive, _ = probe_endpoint(local_port, timeout=2.5)
        if alive:
            self._ctx.comfy_bridge.resolve_instances(force=True)
        return {"ok": True, "url": f"http://127.0.0.1:{local_port}", "online": alive}

    def colab_sync(self, body: dict[str, Any]) -> dict[str, Any]:
        cfg = load_kit_config()
        session = str(body.get("session") or cfg.colab.session)
        wf_only = bool(body.get("workflowsOnly", False))
        pl_only = bool(body.get("pluginsOnly", False))
        restart = bool(body.get("restart", False))

        def _sync_colab(_log: Callable[[str], None], _stop: threading.Event) -> dict[str, Any]:
            return cast(
                dict[str, Any],
                sync_live(
                    cfg,
                    session,
                    workflows_only=wf_only,
                    plugins_only=pl_only,
                    restart=restart,
                    port=cfg.colab.remote_port,
                ),
            )

        return {"job": self._ctx.jobs.start("colab-sync", f"热同步 PromptIDE 与工作流到 {session}", _sync_colab)}

    def colab_share(self, body: dict[str, Any]) -> dict[str, Any]:
        cfg = load_kit_config()
        session = str(body.get("session") or cfg.colab.session)
        url = start_share_tunnel(session, int(body.get("remotePort") or cfg.colab.remote_port))
        return {"url": urllib.parse.urlsplit(url).geturl()}

    def colab_down(self, body: dict[str, Any]) -> dict[str, Any]:
        sessions = colab_runner.list_sessions()
        stop_all = bool(body.get("all", False))
        target_name = str(body.get("session") or "").strip()
        if target_name and not stop_all:
            targets = [s for s in sessions if s.name == target_name or s.endpoint == target_name]
            if not targets:
                raise FileNotFoundError(f"未找到会话 {target_name}")
        else:
            targets = list(sessions)

        stopped: list[str] = []
        for s in targets:
            self.stop_tunnel_manager(s.name)
            if s.endpoint != s.name:
                self.stop_tunnel_manager(s.endpoint)
            if s.is_tracked:
                stop_local_tunnels(session=s.name)
            colab_runner.stop_session_info(s)
            stopped.append(s.name if s.is_tracked else s.endpoint)
        with self._tunnel_lock:
            saved = self._ctx.studio_store.get_kv(_LAST_COLAB_TUNNEL)
            if is_json_dict(saved) and any(item.endpoint == saved.get("endpoint") for item in targets):
                self._ctx.studio_store.put_kv(_LAST_COLAB_TUNNEL, None)
        self._ctx.comfy_bridge.invalidate_cache(clear_debounce=True)
        return {"stopped": stopped, "sessions": [asdict(s) for s in colab_runner.list_sessions()]}

    def colab_fetch_models(self, body: dict[str, Any]) -> dict[str, Any]:
        cfg = load_kit_config()
        requested = str(body.get("session") or "").strip()
        verify = bool(body.get("verify", False))

        def _task(log: Callable[[str], None], _stop: threading.Event) -> dict[str, Any]:
            sessions = {s.name: s for s in colab_runner.list_sessions()}
            created_session = False
            if requested:
                if requested not in sessions:
                    raise FileNotFoundError(f"Colab session not found: {requested}")
                session = requested
            elif "fetch" in sessions:
                session = "fetch"
            else:
                session = "fetch"
                log("Creating free CPU session 'fetch' for Google Drive model sync...")
                colab_runner.create_session(session, gpu=None)
                created_session = True
            try:
                log(f"Mounting Google Drive at {cfg.colab.drive_root} on {session}...")
                colab_runner.mount_drive(session, cfg.colab.drive_root)
                payload = remote_scripts.build_fetch_models_payload(cfg, verify_existing_sha256=verify)
                script = remote_scripts.render_remote_script("fetch_hf_models.py", payload)
                rc, out = colab_runner.exec_script(
                    session,
                    script,
                    timeout=0,
                    env=remote_scripts.resolve_hf_env(cfg),
                    stream=True,
                )
                if rc != 0:
                    raise RuntimeError(f"fetch-models failed (exit {rc}): {out[-500:]}")
                return {"session": session, "modelCount": len(payload["hf_models"])}
            finally:
                if created_session:
                    log("Releasing temporary 'fetch' CPU session...")
                    with contextlib.suppress(ColabCliError, OSError):
                        colab_runner.stop_session(session)

        return {"job": self._ctx.jobs.start("colab-fetch-models", "拉取云端底模到 Google Drive", _task)}

    def local_start(self) -> dict[str, Any]:
        cfg = load_kit_config()
        cmd, port, host = build_launch_command(cfg)
        comfy_root = cfg.local.comfy_root
        url = endpoint_url(port, host=host)
        alive, _ = probe_endpoint(port, timeout=1.5, host=host)
        if alive:
            self._ctx.comfy_bridge.resolve_instances(force=True)
            return {"ok": True, "url": url, "online": True, "alreadyRunning": True}
        if is_port_open(port, host=host):
            raise RuntimeError(f"本机端口 {port} 已被其他程序占用")

        log_path = self._ctx.data_dir / "local_comfyui.log"
        env = os.environ.copy()
        env["PROMPT_IDE_COLOR_PROFILES_DIR"] = str((self._ctx.data_dir / "color_profiles").resolve())
        kwargs: dict[str, Any] = {"cwd": str(comfy_root), "stdin": subprocess.DEVNULL, "env": env}
        if os.name == "nt":
            kwargs["creationflags"] = 0x08000000 | 0x00000008
        else:
            kwargs["start_new_session"] = True
        with log_path.open("ab") as fh:
            subprocess.Popen(cmd, stdout=fh, stderr=subprocess.STDOUT, **kwargs)

        for _ in range(8):
            time.sleep(1.0)
            alive, _ = probe_endpoint(port, timeout=1.0, host=host)
            if alive:
                break
        if alive:
            self._ctx.comfy_bridge.resolve_instances(force=True)
        return {"ok": True, "url": url, "online": alive, "logPath": str(log_path)}

    def local_sync(self) -> dict[str, Any]:
        cfg = load_kit_config()
        return {
            "job": self._ctx.jobs.start(
                "local-sync",
                "同步内置节点与工作流到本机 ComfyUI",
                lambda _log, _stop: {"installedNodes": sync_to_local(cfg)},
            )
        }

    def create_ssh_key(self) -> dict[str, Any]:
        cfg = _safe_kit_config()
        key_path = cfg.colab.ssh_key_path if cfg else (Path.home() / ".ssh" / "colab_ed25519").resolve()
        created = ensure_ssh_key(key_path)
        return {"ok": True, "path": str(created), "ready": True}
