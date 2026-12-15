from __future__ import annotations

import argparse
import contextlib
import json
import os
import socket
import sys
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import cast

JsonObj = dict[str, object]


@dataclass
class PendingPrompt:
    event: threading.Event = field(default_factory=threading.Event)
    value: str = ""
    cancelled: bool = False


class SimColabServer:
    def __init__(self, state_dir: Path) -> None:
        self._state_dir = state_dir
        self._state_dir.mkdir(parents=True, exist_ok=True)
        self._state_file = self._state_dir / "state.json"
        self._write_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._prompts_lock = threading.Lock()
        self._prompts: dict[str, PendingPrompt] = {}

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
            "checkpoints": {},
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

    def notify(self, method: str, params: JsonObj) -> None:
        self.send({"jsonrpc": "2.0", "method": method, "params": params})

    def handle_prompt_reply(self, params: JsonObj) -> None:
        with self._prompts_lock:
            pending = self._prompts.get(str(params.get("promptId", "")))
        if pending is not None:
            pending.value = str(params.get("value", ""))
            pending.cancelled = bool(params.get("cancelled", False))
            pending.event.set()

    def await_prompt(self, req_id: object, title: str, message: str) -> tuple[str, bool]:
        prompt_id = f"sim-prompt-{req_id}"
        pending = PendingPrompt()
        with self._prompts_lock:
            self._prompts[prompt_id] = pending
        self.notify(
            "$/prompt_request",
            {"id": req_id, "promptId": prompt_id, "title": title, "message": message, "secret": True},
        )
        pending.event.wait(timeout=30.0)
        with self._prompts_lock:
            self._prompts.pop(prompt_id, None)
        return pending.value, pending.cancelled or not pending.event.is_set()

    def dispatch(self, req_id: object, method: str, params: JsonObj) -> None:
        try:
            result = self._execute(req_id, method, params)
        except ValueError as exc:
            self.send({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32000, "message": str(exc)}})
            return
        self.send({"jsonrpc": "2.0", "id": req_id, "result": result})

    def _execute(self, req_id: object, method: str, params: JsonObj) -> JsonObj:
        if method == "colab.drive.mount":
            return self._handle_drive_mount(req_id)
        with self._state_lock:
            state = self._load_state()
            out = self._execute_locked(req_id, method, params, state)
            self._save_state(state)
            return out

    def _handle_drive_mount(self, req_id: object) -> JsonObj:
        with self._state_lock:
            already = bool(self._load_state().get("driveMounted", False))
        if not already:
            code, cancelled = self.await_prompt(req_id, "Google Drive Mount", "Enter Drive verification code:")
            if cancelled or not code.strip() or code.strip() == "DENY":
                raise ValueError("drive mount verification cancelled or rejected")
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
                raise ValueError("authorization code is empty")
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
            return {
                "projectName": proj,
                "trainRunning": False,
                "trainPid": 4242,
                "exitCode": 0,
                "remoteCheckpoints": checkpoints.get(proj, []),
                "tailLog": "LORA_TRAIN_SYNCED done",
            }
        return None

    def _execute_locked(self, req_id: object, method: str, params: JsonObj, state: JsonObj) -> JsonObj:
        if (sess_res := self._handle_session_rpc(req_id, method, params, state)) is not None:
            return sess_res
        if (lora_res := self._handle_lora_rpc(req_id, method, params, state)) is not None:
            return lora_res
        if method == "colab.clear_ssh_sessions":
            marker = self._state_dir / "simulate_429_once"
            if marker.exists():
                marker.unlink()
            state["clearedSsh"] = int(cast(int, state.get("clearedSsh", 0))) + 1
            return {"cleared": 1}
        if method == "colab.upload_chunked":
            local_path = Path(str(params.get("localPath", "")))
            if not local_path.is_file():
                raise ValueError(f"upload localPath missing: {local_path}")
            remote_tmp = str(params.get("remoteTmpPath", ""))
            uploads = cast(list[JsonObj], state.setdefault("uploads", []))
            uploads.append(
                {"localPath": str(local_path), "remoteTmpPath": remote_tmp, "size": local_path.stat().st_size}
            )
            return {"partPaths": [f"{remote_tmp}.part0000"], "usedSshFallback": False}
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
                raise ValueError("shareUrl is required")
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
        if method in {"colab.kernel.list", "colab.kernel.delete", "colab.kernel.start_bg"}:
            return {"kernels": [], "deleted": True, "kernelId": "k-sim-1", "output": "READY"}
        raise ValueError(f"unknown method: {method}")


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
        elif method != "$/cancel" and "id" in msg:
            threading.Thread(target=srv.dispatch, args=(msg["id"], method, params), daemon=True).start()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
