from __future__ import annotations

import argparse
import contextlib
import json
import math
import os
import posixpath
import re
import socket
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import cast

JsonObj = dict[str, object]
_PART_PREFIX_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_DRIVE_AUTH_SIM_URL = "https://accounts.google.com/o/oauth2/auth?sim=1"


class SimRpcError(RuntimeError):
    def __init__(self, message: str, *, error_code: str = "INVALID_INPUT", code: int = -32000) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.code = code


@dataclass
class PendingPrompt:
    req_id: object
    event: threading.Event = field(default_factory=threading.Event)
    value: str = ""
    cancelled: bool = False


def _validate_part_prefix(raw: str) -> str:
    clean = raw.strip()
    if not clean or clean in {".", ".."} or ".." in clean or _PART_PREFIX_RE.fullmatch(clean) is None:
        raise SimRpcError(f"Invalid partPrefix '{raw}'", error_code="INVALID_INPUT", code=-32602)
    return clean


def _validate_remote_tmp_path(raw: str) -> str:
    if not raw or any(ch in raw for ch in ("\x00", "\r", "\n", "\\")) or ".." in raw.split("/"):
        raise SimRpcError(f"Invalid remoteTmpPath '{raw}'", error_code="INVALID_INPUT", code=-32602)
    norm = posixpath.normpath(raw if raw.startswith("/") else f"/{raw}")
    if not norm.startswith("/content/") or norm == "/content":
        raise SimRpcError(
            f"remoteTmpPath must reside under /content/: '{raw}'", error_code="INVALID_INPUT", code=-32602
        )
    return PurePosixPath(norm).as_posix()


def _validate_checkpoint_name(raw: str) -> str:
    clean = raw.strip()
    if not clean or "/" in clean or "\\" in clean or ".." in clean or clean in {".", ".."}:
        raise SimRpcError(f"Invalid checkpoint basename: {raw!r}", error_code="INVALID_INPUT", code=-32602)
    return clean


class SimColabServer:
    def __init__(self, state_dir: Path) -> None:
        self._state_dir = state_dir
        self._state_dir.mkdir(parents=True, exist_ok=True)
        self._state_file = self._state_dir / "state.json"
        self._write_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._prompts_lock = threading.Lock()
        self._active_lock = threading.Lock()
        self._prompts: dict[str, PendingPrompt] = {}
        self._active: dict[object, threading.Event] = {}

    def _load_state(self) -> JsonObj:
        if self._state_file.exists():
            with contextlib.suppress(OSError, ValueError):
                loaded = cast(object, json.loads(self._state_file.read_text(encoding="utf-8")))
                if isinstance(loaded, dict):
                    return cast(JsonObj, loaded)
        return {
            "authenticated": os.environ.get("SIM_COLAB_UNAUTHED", "") != "1",
            "account": "sim-user@example.test",
            "driveMounted": False,
            "clearedSsh": 0,
            "sessions": {},
            "kernels": {},
            "checkpoints": {},
            "syncedCheckpoints": {},
            "uploads": [],
            "stagedProfiles": [],
            "sharedUrls": [],
            "fetchedModels": [],
        }

    def _save_state(self, state: JsonObj) -> None:
        tmp = self._state_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(state), encoding="utf-8")
        tmp.replace(self._state_file)

    def send(self, payload: JsonObj) -> None:
        line = (json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8")
        with self._write_lock:
            sys.stdout.buffer.write(line)
            sys.stdout.buffer.flush()

    def send_error(
        self, req_id: object, message: str, *, error_code: str = "INVALID_INPUT", code: int = -32000
    ) -> None:
        self.send(
            {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": code, "message": message, "data": {"errorCode": error_code}},
            }
        )

    def notify(self, method: str, params: JsonObj) -> None:
        self.send({"jsonrpc": "2.0", "method": method, "params": params})

    def handle_prompt_reply(self, params: JsonObj) -> None:
        with self._prompts_lock:
            pending = self._prompts.get(str(params.get("promptId", "")))
        if pending is not None:
            val = params.get("value")
            pending.value = str(val) if val is not None else ""
            pending.cancelled = bool(params.get("cancelled", False))
            pending.event.set()

    def handle_cancel(self, params: JsonObj) -> None:
        target_id = params.get("id")
        if target_id is None:
            return
        with self._active_lock:
            ev = self._active.get(target_id)
        if ev is not None:
            ev.set()
        with self._prompts_lock:
            matching = [p for p in self._prompts.values() if p.req_id == target_id]
        for pending in matching:
            pending.cancelled = True
            pending.event.set()

    def await_prompt(
        self,
        req_id: object,
        title: str,
        message: str,
        *,
        secret: bool = False,
        confirm_only: bool = False,
        url: str | None = None,
        cancel_event: threading.Event | None = None,
    ) -> tuple[str, bool]:
        prompt_id = f"sim-prompt-{req_id}"
        pending = PendingPrompt(req_id=req_id)
        with self._prompts_lock:
            self._prompts[prompt_id] = pending
        payload: JsonObj = {
            "id": req_id,
            "promptId": prompt_id,
            "title": title,
            "message": message,
            "secret": secret,
        }
        if confirm_only:
            payload["confirmOnly"] = True
        if url:
            payload["url"] = url
        self.notify("$/prompt_request", payload)
        deadline = time.monotonic() + 30.0
        while not pending.event.is_set():
            if cancel_event is not None and cancel_event.is_set():
                pending.cancelled = True
                break
            rem = deadline - time.monotonic()
            if rem <= 0:
                break
            pending.event.wait(timeout=min(0.05, rem))
        with self._prompts_lock:
            self._prompts.pop(prompt_id, None)
        is_cancelled = (
            pending.cancelled or (cancel_event is not None and cancel_event.is_set()) or not pending.event.is_set()
        )
        return pending.value, is_cancelled

    def register_active(self, req_id: object, cancel_event: threading.Event) -> None:
        with self._active_lock:
            self._active[req_id] = cancel_event

    def dispatch(self, req_id: object, method: str, params: JsonObj, cancel_event: threading.Event) -> None:
        try:
            if cancel_event.is_set():
                raise SimRpcError("Request cancelled.", error_code="CANCELLED", code=-32000)
            result = self._execute(req_id, method, params, cancel_event)
            if cancel_event.is_set():
                raise SimRpcError("Request cancelled.", error_code="CANCELLED", code=-32000)
        except SimRpcError as exc:
            self.send_error(req_id, str(exc), error_code=exc.error_code, code=exc.code)
            return
        except ValueError as exc:
            self.send_error(req_id, str(exc), error_code="INVALID_INPUT", code=-32602)
            return
        finally:
            with self._active_lock:
                if self._active.get(req_id) is cancel_event:
                    self._active.pop(req_id, None)
        self.send({"jsonrpc": "2.0", "id": req_id, "result": result})

    def _execute(self, req_id: object, method: str, params: JsonObj, cancel_event: threading.Event) -> JsonObj:
        if method == "colab.drive.mount":
            return self._handle_drive_mount(req_id, cancel_event)
        if method == "colab.exec":
            script = str(params.get("script", ""))
            if "SIM_SLEEP_FOR_CANCEL" in script:
                deadline = time.monotonic() + 10.0
                while time.monotonic() < deadline:
                    if cancel_event.wait(0.05):
                        raise SimRpcError("Remote exec cancelled.", error_code="CANCELLED", code=-32000)
        with self._state_lock:
            state = self._load_state()
            out = self._execute_locked(req_id, method, params, state)
            self._save_state(state)
            return out

    def _handle_drive_mount(self, req_id: object, cancel_event: threading.Event) -> JsonObj:
        with self._state_lock:
            already = bool(self._load_state().get("driveMounted", False))
        if not already:
            code, cancelled = self.await_prompt(
                req_id,
                "Google Drive Authorization",
                "Google Drive access confirmation needed.",
                secret=False,
                confirm_only=True,
                url=_DRIVE_AUTH_SIM_URL,
                cancel_event=cancel_event,
            )
            if cancelled:
                raise SimRpcError("Interactive drivemount cancelled.", error_code="CANCELLED", code=-32000)
            if code.strip() == "DENY":
                raise SimRpcError("drive mount verification rejected", error_code="INVALID_INPUT", code=-32000)
            with self._state_lock:
                state = self._load_state()
                state["driveMounted"] = True
                state["lastDriveCode"] = code.strip()
                self._save_state(state)
        return {"mounted": True}

    def _handle_session_rpc(self, req_id: object, method: str, params: JsonObj, state: JsonObj) -> JsonObj | None:
        sessions = cast(dict[str, JsonObj], state.setdefault("sessions", {}))
        if method == "colab.auth.status":
            return {"authenticated": bool(state.get("authenticated", True)), "account": state.get("account", "")}
        if method == "colab.auth.start":
            return {"flowId": "flow-sim-01", "authUrl": "https://accounts.example.test/o/oauth2/v2/auth"}
        if method == "colab.auth.complete":
            if not str(params.get("code", "")).strip():
                raise SimRpcError("authorization code is empty", error_code="INVALID_INPUT", code=-32602)
            state["authenticated"] = True
            return {"ok": True}
        if method == "colab.auth.logout":
            state["authenticated"] = False
            return {"ok": True}
        if method == "colab.sessions.list":
            return {"sessions": list(sessions.values())}
        if method == "colab.sessions.create":
            name = str(params.get("session", "comfy-a100"))
            gpu = str(params.get("gpu", "A100") or "A100")
            self.notify("$/progress", {"id": req_id, "phase": "assign", "current": 1, "total": 2, "message": gpu})
            self.notify("$/output", {"id": req_id, "stream": "milestone", "line": f"ready:{name}"})
            info: JsonObj = {
                "name": name,
                "endpoint": f"m-s-{name}",
                "hardware": f"NVIDIA {gpu}-SXM4-40GB",
                "shape": "High-RAM",
                "variant": "GPU",
                "isTracked": True,
            }
            sessions[name] = info
            return {"session": info}
        if method == "colab.sessions.stop":
            sessions.pop(str(params.get("session", "")), None)
            return {"stopped": True}
        if method == "colab.sessions.usage":
            return {"balance": 88.5, "rateHourly": 1.85, "activeAssignments": len(sessions)}
        if method == "colab.drive.check":
            return {"mounted": bool(state.get("driveMounted", False))}
        return None

    def _handle_lora_rpc(self, req_id: object, method: str, params: JsonObj, state: JsonObj) -> JsonObj | None:
        checkpoints = cast(dict[str, list[str]], state.setdefault("checkpoints", {}))
        if method == "colab.lora.readiness":
            proj = str(params.get("projectName", ""))
            return {
                "venvReady": True,
                "sdScriptsReady": True,
                "baseModelReady": True,
                "gpuName": "NVIDIA A100-SXM4-40GB",
                "vramFreeMib": 39500,
                "vramTotalMib": 40960,
                "trainRunning": False,
                "trainPid": None,
                "remoteCheckpoints": checkpoints.get(proj, []),
            }
        if method == "colab.lora.fetch_models":
            raw_models = params.get("models")
            names: list[str] = []
            if isinstance(raw_models, list):
                for entry in cast(list[object], raw_models):
                    if isinstance(entry, dict):
                        tbl = cast(JsonObj, entry)
                        names.append(str(tbl.get("saveAs") or tbl.get("save_as") or tbl.get("id") or ""))
                    else:
                        names.append(str(entry))
            fetched = cast(list[JsonObj], state.setdefault("fetchedModels", []))
            fetched.append({"projectName": str(params.get("projectName", "")), "models": names})
            out = "\n".join(f"[SAVED] {n} (SHA256 OK)" for n in names) + "\nALL_ASSETS_READY\n"
            return {"exitCode": 0, "output": out}
        if method == "colab.lora.train_start":
            proj = str(params.get("projectName", ""))
            self.notify("$/output", {"id": req_id, "stream": "stdout", "line": f"training {proj}"})
            checkpoints[proj] = [f"{proj}-000002.safetensors", f"{proj}.safetensors"]
            return {"exitCode": 0, "output": "detached training launched\n", "trainPid": 4242}
        if method == "colab.lora.train_sync":
            proj = str(params.get("projectName", ""))
            remote_ckpts = checkpoints.get(proj, [])
            raw_ckpt = str(params.get("checkpoint") or "").strip()
            res: JsonObj = {
                "projectName": proj,
                "trainRunning": False,
                "trainPid": 4242,
                "exitCode": 0,
                "remoteCheckpoints": remote_ckpts,
                "tailLog": "LORA_TRAIN_SYNCED done",
            }
            if raw_ckpt and raw_ckpt != "__latest__":
                selected = _validate_checkpoint_name(raw_ckpt)
                if remote_ckpts and selected not in remote_ckpts:
                    raise SimRpcError(f"checkpoint not found: {selected}", error_code="INVALID_INPUT", code=-32000)
                synced = cast(dict[str, str], state.setdefault("syncedCheckpoints", {}))
                synced[proj] = selected
                res["syncedCheckpoint"] = selected
            return res
        return None

    def _handle_kernel_rpc(self, method: str, params: JsonObj, state: JsonObj) -> JsonObj | None:
        kernels = cast(dict[str, JsonObj], state.setdefault("kernels", {}))
        if method == "colab.kernel.list":
            return {"kernels": list(kernels.values())}
        if method == "colab.kernel.delete":
            kid = str(params.get("kernelId") or "").strip()
            if not kid:
                raise SimRpcError("kernelId is required", error_code="INVALID_INPUT", code=-32602)
            kernels.pop(kid, None)
            return {"deleted": True}
        if method == "colab.kernel.start_bg":
            ready_marker = str(params.get("readyMarker") or "READY")
            kid = f"k-sim-{len(kernels) + 1}"
            kernels[kid] = {"id": kid, "name": "python3", "executionState": "busy"}
            return {"kernelId": kid, "output": f"{ready_marker}\n"}
        return None

    def _execute_locked(self, req_id: object, method: str, params: JsonObj, state: JsonObj) -> JsonObj:
        if (sess_res := self._handle_session_rpc(req_id, method, params, state)) is not None:
            return sess_res
        if (lora_res := self._handle_lora_rpc(req_id, method, params, state)) is not None:
            return lora_res
        if (kern_res := self._handle_kernel_rpc(method, params, state)) is not None:
            return kern_res
        if method == "colab.clear_ssh_sessions":
            marker = self._state_dir / "simulate_429_once"
            if marker.exists():
                marker.unlink()
            state["clearedSsh"] = int(cast(int, state.get("clearedSsh", 0))) + 1
            return {"cleared": 1}
        if method == "colab.upload_chunked":
            local_path = Path(str(params.get("localPath", "")))
            if not local_path.is_file():
                raise SimRpcError(f"upload localPath missing: {local_path}", error_code="INVALID_INPUT", code=-32602)
            remote_tmp = _validate_remote_tmp_path(str(params.get("remoteTmpPath", "")))
            clean_prefix = _validate_part_prefix(str(params.get("partPrefix", "")))
            raw_part_bytes = params.get("uploadPartBytes", params.get("partBytes", 4194304))
            if isinstance(raw_part_bytes, bool) or not isinstance(raw_part_bytes, int) or raw_part_bytes <= 0:
                raise SimRpcError("uploadPartBytes must be a positive integer", error_code="INVALID_INPUT", code=-32602)
            total_size = local_path.stat().st_size
            total_parts = max(1, math.ceil(total_size / raw_part_bytes))
            part_paths = [
                (PurePosixPath("/content") / f"{clean_prefix}.part{i:04d}").as_posix() for i in range(total_parts)
            ]
            uploads = cast(list[JsonObj], state.setdefault("uploads", []))
            uploads.append(
                {
                    "localPath": str(local_path),
                    "remoteTmpPath": remote_tmp,
                    "partPrefix": clean_prefix,
                    "size": total_size,
                }
            )
            return {"partPaths": part_paths, "usedSshFallback": False}
        if method == "colab.stage_models":
            profile = str(params.get("profile", "wai"))
            models = params.get("models")
            model_count = len(cast(list[object], models)) if isinstance(models, list) else 0
            staged = cast(list[JsonObj], state.setdefault("stagedProfiles", []))
            staged.append(
                {
                    "session": str(params.get("session", "")),
                    "profile": profile,
                    "includeDriveLoras": bool(params.get("includeDriveLoras", False)),
                    "modelCount": model_count,
                }
            )
            line = f"SETUP_COMPLETE profile={profile} models={model_count}\nCOMFYUI_READY on 127.0.0.1:8188"
            self.notify("$/output", {"id": req_id, "stream": "stdout", "line": line})
            return {"exitCode": 0, "output": line + "\n", "stageProfile": profile}
        if method == "colab.sync_share_url":
            share_url = str(params.get("shareUrl", "")).strip()
            if not share_url:
                raise SimRpcError("shareUrl is required", error_code="INVALID_INPUT", code=-32602)
            shared = cast(list[str], state.setdefault("sharedUrls", []))
            shared.append(share_url)
            msg = f"SHARE_SYNC_OK url={share_url}"
            self.notify("$/output", {"id": req_id, "stream": "stdout", "line": msg})
            return {"exitCode": 0, "output": msg + "\n"}
        if method == "colab.exec":
            state["lastScript"] = str(params.get("script", ""))
            return {"exitCode": 0, "output": "ok\n"}
        if method == "colab.vision_batch":
            return {"session": str(params.get("session", "sim")), "results": {}}
        raise SimRpcError(f"unknown method: {method}", error_code="INVALID_INPUT", code=-32601)


def run_ssh_proxy(state_dir: Path, target_addr: str) -> int:
    if (state_dir / "simulate_429_once").exists():
        sys.stderr.write("colab ssh proxy error: HTTP 429 Too Many Requests (TOO_MANY_SESSIONS)\n")
        sys.stderr.flush()
        return 1
    host, _, port_str = target_addr.rpartition(":")
    sock = socket.create_connection((host or "127.0.0.1", int(port_str)), timeout=5.0)

    def pump_stdin() -> None:
        with contextlib.suppress(OSError):
            while chunk := os.read(0, 16384):
                sock.sendall(chunk)
        with contextlib.suppress(OSError):
            sock.shutdown(socket.SHUT_WR)

    threading.Thread(target=pump_stdin, daemon=True).start()
    try:
        with contextlib.suppress(OSError):
            while data := sock.recv(16384):
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
    finally:
        with contextlib.suppress(OSError):
            sock.close()
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--state-dir", default=os.environ.get("SIM_COLAB_STATE_DIR", ""))
    parser.add_argument("--ssh-proxy-mode", default="")
    args, _ = parser.parse_known_args()
    state_dir = Path(args.state_dir) if args.state_dir else Path.cwd() / ".sim_colab_state"
    if args.ssh_proxy_mode:
        return run_ssh_proxy(state_dir, str(args.ssh_proxy_mode))
    srv = SimColabServer(state_dir)
    for raw_line in sys.stdin.buffer:
        text = raw_line.decode("utf-8", errors="replace").strip()
        if not text:
            continue
        msg = cast(JsonObj, json.loads(text))
        method = str(msg.get("method", ""))
        params = cast(JsonObj, msg.get("params") or {})
        if method == "$/prompt_reply":
            srv.handle_prompt_reply(params)
        elif method == "$/cancel":
            srv.handle_cancel(params)
        elif "id" in msg and msg["id"] is not None:
            req_id = msg["id"]
            cancel_ev = threading.Event()
            srv.register_active(req_id, cancel_ev)
            threading.Thread(target=srv.dispatch, args=(req_id, method, params, cancel_ev), daemon=True).start()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
