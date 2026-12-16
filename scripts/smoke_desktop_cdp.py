from __future__ import annotations

import argparse
import base64
import json
import os
import socket
import struct
import subprocess
import tempfile
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import cast

DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"
ZERO_SHA = "0" * 64


@dataclass(frozen=True, slots=True)
class CdpSmokeReport:
    ok: bool
    window_booted: bool
    uncaught_errors: tuple[str, ...]
    ipc_status_kind: str
    ipc_build: str
    media_probe_status: int
    reduced_motion_static: bool


def discover_cdp_page_ws_url(cdp_http_base: str, timeout_sec: float = 15.0) -> str:
    list_url = f"{cdp_http_base.rstrip('/')}/json/list"
    deadline = time.monotonic() + timeout_sec
    last_err = "no page targets returned"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    while time.monotonic() < deadline:
        try:
            with opener.open(
                urllib.request.Request(list_url, headers={"User-Agent": DEFAULT_USER_AGENT}), timeout=2.0
            ) as resp:
                raw = cast("object", json.loads(resp.read().decode("utf-8")))
            if isinstance(raw, list):
                for item in cast("list[object]", raw):
                    if isinstance(item, dict):
                        e = cast("dict[str, object]", item)
                        if (
                            isinstance(ws := e.get("webSocketDebuggerUrl"), str)
                            and ws.startswith("ws://")
                            and e.get("type") in {"page", None}
                        ):
                            return ws
        except (OSError, ValueError) as exc:
            last_err = str(exc)
        time.sleep(0.2)
    raise TimeoutError(f"Timed out waiting for WebView2 CDP page target at {list_url}: {last_err}")


class CdpWebSocket:
    def __init__(self, ws_url: str, timeout_sec: float = 10.0) -> None:
        p = urllib.parse.urlparse(ws_url)
        host = p.hostname or "127.0.0.1"
        port = p.port or 80
        path = f"{p.path or '/'}?{p.query}" if p.query else (p.path or "/")
        self._sock = socket.create_connection((host, port), timeout=timeout_sec)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\n"
        req += f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
        self._sock.sendall(req.encode("ascii"))
        buf = b""
        while b"\r\n\r\n" not in buf:
            if not (chunk := self._sock.recv(1024)):
                raise ConnectionError("CDP WebSocket closed during HTTP upgrade")
            buf += chunk
        head, self._leftover = buf.split(b"\r\n\r\n", 1)
        if b" 101 " not in head.splitlines()[0]:
            raise ConnectionError("CDP WebSocket handshake rejected")
        self._next_id = 0
        self.uncaught_errors = list[str]()

    def close(self) -> None:
        self._sock.close()

    def _recv_exact(self, size: int) -> bytes:
        while len(self._leftover) < size:
            if not (chunk := self._sock.recv(max(4096, size - len(self._leftover)))):
                raise ConnectionError("Unexpected EOF reading CDP WebSocket frame")
            self._leftover += chunk
        out = self._leftover[:size]
        self._leftover = self._leftover[size:]
        return out

    def _send_text(self, text: str) -> None:
        payload = text.encode("utf-8")
        mask_key = os.urandom(4)
        n = len(payload)
        hdr = bytearray([0x81])
        hdr.extend(
            [0x80 | n]
            if n < 126
            else (0x80 | 126, *struct.pack("!H", n))
            if n < 65536
            else (0x80 | 127, *struct.pack("!Q", n))
        )
        self._sock.sendall(bytes(hdr) + mask_key + bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload)))

    def _read_frame_json(self) -> dict[str, object]:
        while True:
            b0, b1 = self._recv_exact(2)
            opcode = b0 & 0x0F
            masked = (b1 & 0x80) != 0
            n = b1 & 0x7F
            if n in {126, 127}:
                (n,) = struct.unpack("!H" if n == 126 else "!Q", self._recv_exact(2 if n == 126 else 8))
            mask_b = self._recv_exact(4) if masked else b""
            body = self._recv_exact(n)
            if masked:
                body = bytes(b ^ mask_b[i % 4] for i, b in enumerate(body))
            if opcode == 0x8:
                raise ConnectionError("CDP WebSocket closed by target")
            if opcode == 0x1 and isinstance(parsed := cast("object", json.loads(body.decode("utf-8"))), dict):
                return cast("dict[str, object]", parsed)

    def call(self, method: str, params: dict[str, object] | None = None) -> dict[str, object]:
        self._next_id += 1
        req_id = self._next_id
        self._send_text(json.dumps({"id": req_id, "method": method, "params": params or {}}))
        while True:
            msg = self._read_frame_json()
            if msg.get("method") == "Runtime.exceptionThrown":
                self.uncaught_errors.append(json.dumps(msg.get("params", {})))
            elif msg.get("method") == "Log.entryAdded" and isinstance(p := msg.get("params"), dict):
                if (
                    isinstance(inner := cast("dict[str, object]", p).get("entry"), dict)
                    and cast("dict[str, object]", inner).get("level") == "error"
                ):
                    entry_map = cast("dict[str, object]", inner)
                    msg_txt = str(entry_map.get("text", "console error"))
                    if entry_url := str(entry_map.get("url") or ""):
                        msg_txt = f"{msg_txt} [{entry_url}]"
                    self.uncaught_errors.append(msg_txt)
            elif msg.get("id") == req_id:
                if "error" in msg:
                    raise RuntimeError(f"CDP {method} failed: {msg['error']}")
                return cast("dict[str, object]", res) if isinstance(res := msg.get("result"), dict) else {}

    def eval_json(self, expression: str) -> dict[str, object]:
        res = self.call("Runtime.evaluate", {"awaitPromise": True, "expression": expression, "returnByValue": True})
        if isinstance(inner := res.get("result"), dict) and isinstance(
            val := cast("dict[str, object]", inner).get("value"), dict
        ):
            return cast("dict[str, object]", val)
        return {}


_PROBE_JS_PATH = Path(__file__).with_name("smoke_desktop_probe.js")


def run_cdp_session_checks(ws_url: str) -> CdpSmokeReport:
    cdp = CdpWebSocket(ws_url)
    try:
        for m in ("Runtime.enable", "Log.enable"):
            cdp.call(m)
        cdp.call("Emulation.setEmulatedMedia", {"features": [{"name": "prefers-reduced-motion", "value": "reduce"}]})
        probe_src = _PROBE_JS_PATH.read_text(encoding="utf-8").strip()
        p = cdp.eval_json(f"{probe_src}\ncwSmokeProbe({json.dumps(ZERO_SHA)});")
        booted = bool(p.get("booted"))
        kind = str(p.get("statusKind", ""))
        build = str(p.get("build", ""))
        reduced = bool(p.get("reducedStatic"))
        media = mr if isinstance(mr := p.get("mediaCode", 0), int) and not isinstance(mr, bool) else 0
        # Exclude Wails v3 desktop optional /wails/custom.js 404 and the probe's own ZERO_SHA 404.
        real_errors = [
            e for e in cdp.uncaught_errors if "/wails/custom.js" not in e and f"/_wb/media/thumb/{ZERO_SHA}" not in e
        ]
        errs = [*real_errors, *(["HostStatus returned forbidden version field"] if p.get("hasVersion") else [])]
        ok = booted and not errs and kind == "ready" and bool(build) and media in {200, 403, 404} and reduced
        return CdpSmokeReport(ok, booted, tuple(errs), kind, build, media, reduced)
    finally:
        cdp.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=None)
    parser.add_argument("--cdp-port", type=int, default=9333)
    parser.add_argument("--cdp-url", default=None)
    parser.add_argument("--timeout", type=float, default=20.0)
    args = parser.parse_args(argv)
    proc = cast("subprocess.Popen[bytes] | None", None)
    tmp_dir = cast("tempfile.TemporaryDirectory[str] | None", None)
    try:
        if args.binary is not None:
            tmp_dir = tempfile.TemporaryDirectory(prefix="cw-cdp-smoke-", ignore_cleanup_errors=True)
            wv_dir = str(Path(tmp_dir.name) / "wv2")
            wv_args = f"--remote-debugging-port={args.cdp_port} --remote-allow-origins=*"
            data_dir = str(Path(tmp_dir.name) / "data")
            env = {
                **os.environ,
                "WORKBENCH_WEBVIEW_USER_DATA_DIR": wv_dir,
                "WORKBENCH_WEBVIEW_ARGS": wv_args,
                "WORKBENCH_DATA_DIR": data_dir,
            }
            proc = subprocess.Popen(
                [
                    str(args.binary.resolve()),
                    "--data-dir",
                    data_dir,
                    "--webview-user-data-dir",
                    wv_dir,
                    "--webview-args",
                    wv_args,
                ],
                cwd=str(args.binary.resolve().parent),
                env=env,
            )
        base_url = str(args.cdp_url) if args.cdp_url else f"http://127.0.0.1:{args.cdp_port}"
        rep = run_cdp_session_checks(discover_cdp_page_ws_url(base_url, float(args.timeout)))
        print(
            json.dumps(
                {
                    "ok": rep.ok,
                    "booted": rep.window_booted,
                    "kind": rep.ipc_status_kind,
                    "build": rep.ipc_build,
                    "media": rep.media_probe_status,
                    "reducedStatic": rep.reduced_motion_static,
                    "errors": list(rep.uncaught_errors),
                }
            )
        )
        return 0 if rep.ok else 1
    finally:
        if proc is not None:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, check=False)
            else:
                proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
        if tmp_dir is not None:
            tmp_dir.cleanup()


if __name__ == "__main__":
    raise SystemExit(main())
