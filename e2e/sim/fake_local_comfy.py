"""Full-featured simulated local ComfyUI HTTP + WebSocket entrypoint for E2E tests."""

from __future__ import annotations

import argparse
import base64
import contextlib
import hashlib
import json
import os
import re
import socket
import struct
import threading
import time
import uuid
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
from typing import cast
from urllib.parse import parse_qs, unquote, urlparse

from PIL import Image, PngImagePlugin

_WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
_DEFAULT_CHECKPOINTS = [
    "waiIllustriousSDXL_v170.safetensors",
    "noobai-xl-vpred-v1.0.safetensors",
    "sim-ckpt-extra.safetensors",
]
_DEFAULT_LORAS = [
    "si_illustrious_v1.safetensors",
    "CunnystyleV9.2.safetensors",
    "alice-lora.safetensors",
]


def _make_png(width: int, height: int, rgb: tuple[int, int, int], prompt_json: str) -> bytes:
    img = Image.new("RGB", (width, height), rgb)
    info = PngImagePlugin.PngInfo()
    info.add_text("prompt", prompt_json)
    buf = BytesIO()
    img.save(buf, format="PNG", pnginfo=info)
    return buf.getvalue()


def _encode_ws_text_frame(text: str) -> bytes:
    payload = text.encode("utf-8")
    length = len(payload)
    if length < 126:
        header = bytes([0x81, length])
    elif length < 65536:
        header = struct.pack("!BBH", 0x81, 126, length)
    else:
        header = struct.pack("!BBQ", 0x81, 127, length)
    return header + payload


def _parse_multipart_image(content_type: str, body: bytes) -> tuple[str, bytes] | None:
    match = re.search(r"boundary=([^\s;]+)", content_type, re.IGNORECASE)
    if not match:
        return None
    boundary = match.group(1).strip('"')
    sep = f"--{boundary}".encode("latin1")
    pos = body.find(sep)
    while pos >= 0:
        part_start = pos + len(sep)
        if body[part_start : part_start + 2] == b"--":
            break
        header_start = part_start + 2
        header_end = body.find(b"\r\n\r\n", header_start)
        if header_end < 0:
            break
        header_text = body[header_start:header_end].decode("utf-8", errors="replace")
        next_boundary = body.find(sep, header_end + 4)
        if next_boundary < 0:
            break
        part_data = body[header_end + 4 : max(header_end + 4, next_boundary - 2)]
        name_match = re.search(r'name="([^"]+)"', header_text, re.IGNORECASE)
        if name_match and name_match.group(1) == "image":
            file_match = re.search(r'filename="([^"]+)"', header_text, re.IGNORECASE)
            filename = file_match.group(1) if file_match else f"upload_{int(time.time() * 1000)}.png"
            return filename, part_data
        pos = next_boundary
    return None


_PRIMARY_LATENT_TYPES = {"EmptyLatentImage", "EmptySD3LatentImage", "EmptyFlux2LatentImage"}


def _extract_prompt_dims(prompt: dict[str, object]) -> tuple[int, int, int]:
    pri_w = pri_h = pri_b = fb_w = fb_h = fb_b = None
    for raw_node in prompt.values():
        if not isinstance(raw_node, dict):
            continue
        inputs = raw_node.get("inputs")
        if not isinstance(inputs, dict):
            continue
        is_primary = raw_node.get("class_type") in _PRIMARY_LATENT_TYPES
        w, h, b = inputs.get("width"), inputs.get("height"), inputs.get("batch_size")
        if isinstance(w, (int, float)) and not isinstance(w, bool) and w >= 16:
            cw = max(32, min(256, int(w)))
            pri_w, fb_w = (cw, fb_w) if is_primary else (pri_w, fb_w if fb_w is not None else cw)
        if isinstance(h, (int, float)) and not isinstance(h, bool) and h >= 16:
            ch = max(32, min(256, int(h)))
            pri_h, fb_h = (ch, fb_h) if is_primary else (pri_h, fb_h if fb_h is not None else ch)
        if isinstance(b, int) and not isinstance(b, bool) and b >= 1:
            cb = min(16, b)
            pri_b, fb_b = (cb, fb_b) if is_primary else (pri_b, fb_b if fb_b is not None else cb)
    return pri_w or fb_w or 64, pri_h or fb_h or 64, pri_b or fb_b or 1


def _read_deployed_loras() -> list[str]:
    raw_path = os.environ.get("E2E_SIM_CONTROL_FILE", "").strip()
    if not raw_path:
        return []
    path = Path(raw_path)
    if not path.is_file():
        return []
    try:
        parsed: object = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    if not isinstance(parsed, dict):
        return []
    raw_loras = cast(dict[object, object], parsed).get("deployedLoras")
    if not isinstance(raw_loras, list):
        return []
    return [str(x) for x in cast(list[object], raw_loras) if isinstance(x, str) and x.strip()]


class _LocalComfyState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.counter = 0
        self.running_id: str | None = None
        self.running_prompt: dict[str, object] = {}
        self.pending: deque[tuple[int, str, dict[str, object], str | None]] = deque()
        self.interrupted: set[str] = set()
        self.history: dict[str, dict[str, object]] = {}
        self.output_files: dict[str, bytes] = {}
        self.input_files: dict[str, bytes] = {}
        self.ws_clients: list[tuple[socket.socket, str | None]] = []
        self.worker_event = threading.Event()
        self.stop_event = threading.Event()
        self.worker_thread = threading.Thread(target=self._run_queue_loop, daemon=True)
        self.worker_thread.start()

    def register_ws(self, sock: socket.socket, client_id: str | None) -> None:
        with self.lock:
            self.ws_clients.append((sock, client_id))

    def unregister_ws(self, sock: socket.socket) -> None:
        with self.lock:
            self.ws_clients = [(s, cid) for s, cid in self.ws_clients if s is not sock]

    def broadcast(self, payload: dict[str, object], target_client_id: str | None = None) -> None:
        frame = _encode_ws_text_frame(json.dumps(payload))
        with self.lock:
            clients = list(self.ws_clients)
        matched = [(s, cid) for s, cid in clients if target_client_id and cid == target_client_id]
        recipients = matched or clients
        dead: list[socket.socket] = []
        for sock, _ in recipients:
            try:
                sock.sendall(frame)
            except OSError:
                dead.append(sock)
        for sock in dead:
            self.unregister_ws(sock)

    def enqueue(self, prompt: dict[str, object], requested_id: str | None, client_id: str | None) -> tuple[str, int]:
        with self.lock:
            self.counter += 1
            num = self.counter
            prompt_id = requested_id or str(uuid.uuid4())
            self.pending.append((num, prompt_id, prompt, client_id))
        self.worker_event.set()
        return prompt_id, num

    def interrupt(self) -> None:
        interrupted_id: str | None = None
        interrupted_prompt: dict[str, object] = {}
        with self.lock:
            if self.running_id is not None:
                interrupted_id = self.running_id
                interrupted_prompt = self.running_prompt
                self.interrupted.add(interrupted_id)
                self.history[interrupted_id] = {
                    "prompt": [self.counter, interrupted_id, interrupted_prompt],
                    "outputs": {},
                    "status": {"status_str": "error", "completed": False},
                }
        if interrupted_id is not None:
            self.broadcast({"type": "execution_interrupted", "data": {"prompt_id": interrupted_id}})

    def _run_queue_loop(self) -> None:
        while not self.stop_event.is_set():
            item: tuple[int, str, dict[str, object], str | None] | None = None
            with self.lock:
                if self.pending:
                    item = self.pending.popleft()
                    self.running_id = item[1]
                    self.running_prompt = item[2]
                else:
                    self.worker_event.clear()
            if item is None:
                self.worker_event.wait(timeout=0.2)
                continue
            num, prompt_id, prompt, client_id = item
            self._execute_prompt(num, prompt_id, prompt, client_id)
            with self.lock:
                self.running_id = None
                self.running_prompt = {}

    def _execute_prompt(self, num: int, prompt_id: str, prompt: dict[str, object], client_id: str | None) -> None:
        for step in (1, 2, 4):
            time.sleep(0.03)
            with self.lock:
                if prompt_id in self.interrupted:
                    return
            self.broadcast(
                {"type": "progress", "data": {"prompt_id": prompt_id, "node": "3", "value": step, "max": 4}},
                client_id,
            )

        width, height, batch_count = _extract_prompt_dims(prompt)
        tag = prompt_id[:8]
        prompt_chunk = json.dumps(prompt)
        base_refs: list[dict[str, str]] = []
        final_refs: list[dict[str, str]] = []

        for idx in range(batch_count):
            base_name = f"local_base_{num}_{tag}.png" if batch_count == 1 else f"local_base_{num}_{idx + 1}_{tag}.png"
            final_name = (
                f"local_final_{num}_{tag}.png" if batch_count == 1 else f"local_final_{num}_{idx + 1}_{tag}.png"
            )
            base_png = _make_png(width, height, ((80 + idx * 35) % 250, 145, 215), prompt_chunk)
            final_png = _make_png(width, height, (175, (115 + idx * 40) % 250, 225), prompt_chunk)
            with self.lock:
                self.output_files[base_name] = base_png
                self.output_files[final_name] = final_png
            base_refs.append({"filename": base_name, "subfolder": "", "type": "output"})
            final_refs.append({"filename": final_name, "subfolder": "", "type": "output"})

        entry: dict[str, object] = {
            "prompt": [num, prompt_id, prompt],
            "outputs": {"75": {"images": base_refs}, "77": {"images": final_refs}},
            "status": {"status_str": "success", "completed": True},
        }
        with self.lock:
            if prompt_id in self.interrupted:
                return
            self.history[prompt_id] = entry

        self.broadcast(
            {"type": "executed", "data": {"prompt_id": prompt_id, "node": "75", "output": {"images": base_refs}}},
            client_id,
        )
        self.broadcast(
            {"type": "executed", "data": {"prompt_id": prompt_id, "node": "77", "output": {"images": final_refs}}},
            client_id,
        )
        self.broadcast({"type": "execution_success", "data": {"prompt_id": prompt_id}}, client_id)


def _make_handler(state: _LocalComfyState) -> type[BaseHTTPRequestHandler]:
    class _ComfyHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def _send_json(self, status: int, payload: object) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_body(self) -> bytes:
            raw_len = self.headers.get("Content-Length", "0")
            length = int(raw_len) if raw_len.isdigit() else 0
            return self.rfile.read(length) if length > 0 else b""

        def _handle_ws(self, client_id: str | None) -> None:
            ws_key = self.headers.get("Sec-WebSocket-Key", "").strip()
            if not ws_key:
                self._send_json(400, {"error": "Missing Sec-WebSocket-Key"})
                return
            accept = base64.b64encode(
                hashlib.sha1(f"{ws_key}{_WS_MAGIC}".encode("ascii"), usedforsecurity=False).digest()
            ).decode("ascii")
            handshake = (
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
            )
            self.connection.sendall(handshake.encode("ascii"))
            state.register_ws(self.connection, client_id)
            self.close_connection = True
            try:
                self.connection.settimeout(1.0)
                while not state.stop_event.is_set():
                    try:
                        chunk = self.connection.recv(4096)
                    except TimeoutError:
                        continue
                    except OSError:
                        break
                    if not chunk:
                        break
                    if (chunk[0] & 0x0F) == 0x8:
                        break
            finally:
                state.unregister_ws(self.connection)

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            pathname = parsed.path
            query = parse_qs(parsed.query)

            if pathname == "/ws" and self.headers.get("Upgrade", "").lower() == "websocket":
                cid_vals = query.get("clientId")
                self._handle_ws(cid_vals[0] if cid_vals else None)
                return

            if pathname == "/system_stats":
                device = {
                    "name": "E2E Simulated Local GPU",
                    "type": "cuda",
                    "index": 0,
                    "vram_total": 12_884_901_888,
                    "vram_free": 10_737_418_240,
                }
                sys_info = {"os": "nt", "python_version": "3.12.0", "comfyui_version": "0.18.2"}
                self._send_json(200, {"system": sys_info, "devices": [device]})
                return

            if pathname == "/object_info":
                loras = list(dict.fromkeys([*_DEFAULT_LORAS, *_read_deployed_loras()]))
                samplers = {
                    "sampler_name": [["euler", "euler_ancestral", "dpmpp_2m"]],
                    "scheduler": [["normal", "karras", "sgm_uniform"]],
                }
                self._send_json(
                    200,
                    {
                        "CheckpointLoaderSimple": {"input": {"required": {"ckpt_name": [list(_DEFAULT_CHECKPOINTS)]}}},
                        "LoraLoader": {"input": {"required": {"lora_name": [loras]}}},
                        "LoraLoaderModelOnly": {"input": {"required": {"lora_name": [loras]}}},
                        "KSampler": {"input": {"required": samplers}},
                    },
                )
                return

            if pathname == "/queue":
                with state.lock:
                    running = [[state.counter, state.running_id, {}]] if state.running_id else []
                    pending = [[num, pid, {}] for num, pid, _, _ in state.pending]
                self._send_json(200, {"queue_running": running, "queue_pending": pending})
                return

            if pathname == "/history":
                with state.lock:
                    snap = dict(state.history)
                self._send_json(200, snap)
                return

            if pathname.startswith("/history/"):
                pid = unquote(pathname[len("/history/") :])
                with state.lock:
                    entry = state.history.get(pid)
                self._send_json(200, {pid: entry} if entry is not None else {})
                return

            if pathname == "/view":
                filename = (query.get("filename") or [""])[0]
                file_type = (query.get("type") or ["output"])[0]
                with state.lock:
                    store = state.input_files if file_type == "input" else state.output_files
                    data = store.get(filename)
                if data is None:
                    self.send_response(404)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "image/png")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return

            self._send_json(404, {"error": f"Unknown ComfyUI route: {pathname}"})

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            pathname = parsed.path
            raw = self._read_body()

            if pathname == "/prompt":
                try:
                    body: object = json.loads(raw.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    self._send_json(
                        400,
                        {"error": {"type": "invalid_prompt", "message": "Invalid JSON body"}, "node_errors": {}},
                    )
                    return
                if not isinstance(body, dict) or not isinstance(body.get("prompt"), dict):
                    self._send_json(
                        400,
                        {
                            "error": {"type": "invalid_prompt", "message": "Missing or non-object 'prompt' field"},
                            "node_errors": {},
                        },
                    )
                    return
                body_dict = cast(dict[str, object], body)
                prompt = cast(dict[str, object], body_dict["prompt"])
                raw_req_id = body_dict.get("prompt_id")
                req_id = raw_req_id if isinstance(raw_req_id, str) and raw_req_id else None
                raw_client = body_dict.get("client_id")
                client_id = raw_client if isinstance(raw_client, str) and raw_client else None
                prompt_id, num = state.enqueue(prompt, req_id, client_id)
                self._send_json(200, {"prompt_id": prompt_id, "number": num, "node_errors": {}})
                return

            if pathname == "/queue":
                try:
                    parsed_body: object = json.loads(raw.decode("utf-8")) if raw else {}
                except (UnicodeDecodeError, json.JSONDecodeError):
                    parsed_body = {}
                if isinstance(parsed_body, dict):
                    body_map = cast(dict[str, object], parsed_body)
                    if body_map.get("clear") is True:
                        with state.lock:
                            state.pending.clear()
                    del_ids = body_map.get("delete")
                    if isinstance(del_ids, list):
                        del_set = {str(x) for x in cast(list[object], del_ids)}
                        with state.lock:
                            state.pending = deque(item for item in state.pending if item[1] not in del_set)
                            if state.running_id in del_set:
                                state.interrupted.add(state.running_id)
                self._send_json(200, {"ok": True})
                return

            if pathname == "/interrupt":
                state.interrupt()
                self._send_json(200, {"ok": True})
                return

            if pathname == "/upload/image":
                uploaded = _parse_multipart_image(self.headers.get("Content-Type", ""), raw)
                if uploaded is None:
                    self._send_json(400, {"error": "Missing multipart image part"})
                    return
                filename, data = uploaded
                with state.lock:
                    state.input_files[filename] = data
                self._send_json(200, {"name": filename, "subfolder": "", "type": "input"})
                return

            self._send_json(404, {"error": f"Unknown ComfyUI route: {pathname}"})

        def log_message(self, format: str, *args: object) -> None:
            _ = (format, args)

    return _ComfyHandler


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--listen", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8188)
    args, _ = parser.parse_known_args()
    state = _LocalComfyState()
    server = ThreadingHTTPServer((args.listen, args.port), _make_handler(state))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        state.stop_event.set()
        with contextlib.suppress(OSError):
            server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
