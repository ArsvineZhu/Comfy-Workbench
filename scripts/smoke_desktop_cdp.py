"""Chrome DevTools Protocol (CDP) WebView2 desktop runtime smoke harness for Comfy Workbench."""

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
    """Poll CDP /json/list until a page target exposes webSocketDebuggerUrl."""
    list_url = f"{cdp_http_base.rstrip('/')}/json/list"
    deadline, last_err = time.monotonic() + timeout_sec, "no page targets returned"
    while time.monotonic() < deadline:
        try:
            req = urllib.request.Request(list_url, headers={"User-Agent": DEFAULT_USER_AGENT})
            with urllib.request.urlopen(req, timeout=2.0) as resp:
                raw = cast("object", json.loads(resp.read().decode("utf-8")))
            if isinstance(raw, list):
                for item in cast("list[object]", raw):
                    if isinstance(item, dict):
                        entry = cast("dict[str, object]", item)
                        ws, kind = entry.get("webSocketDebuggerUrl"), entry.get("type")
                        if isinstance(ws, str) and ws.startswith("ws://") and kind in {"page", None}:
                            return ws
        except (OSError, ValueError) as exc:
            last_err = str(exc)
        time.sleep(0.2)
    raise TimeoutError(f"Timed out waiting for WebView2 CDP page target at {list_url}: {last_err}")


class CdpWebSocket:
    """Minimal stdlib RFC 6455 client for local loopback CDP JSON-RPC sessions."""

    def __init__(self, ws_url: str, timeout_sec: float = 10.0) -> None:
        p = urllib.parse.urlparse(ws_url)
        host, port = p.hostname or "127.0.0.1", p.port or 80
        path = f"{p.path or '/'}?{p.query}" if p.query else (p.path or "/")
        self._sock = socket.create_connection((host, port), timeout=timeout_sec)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\n"
            f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
        )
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
        self.uncaught_errors: list[str] = []

    def close(self) -> None:
        self._sock.close()

    def _recv_exact(self, size: int) -> bytes:
        while len(self._leftover) < size:
            if not (chunk := self._sock.recv(max(4096, size - len(self._leftover)))):
                raise ConnectionError("Unexpected EOF reading CDP WebSocket frame")
            self._leftover += chunk
        out, self._leftover = self._leftover[:size], self._leftover[size:]
        return out

    def _send_text(self, text: str) -> None:
        payload, mask_key = text.encode("utf-8"), os.urandom(4)
        n = len(payload)
        hdr = bytearray([0x81])
        if n < 126:
            hdr.append(0x80 | n)
        elif n < 65536:
            hdr.extend((0x80 | 126, *struct.pack("!H", n)))
        else:
            hdr.extend((0x80 | 127, *struct.pack("!Q", n)))
        self._sock.sendall(bytes(hdr) + mask_key + bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload)))

    def _read_frame_json(self) -> dict[str, object]:
        while True:
            b0, b1 = self._recv_exact(2)
            opcode, masked, n = b0 & 0x0F, (b1 & 0x80) != 0, b1 & 0x7F
            if n == 126:
                (n,) = struct.unpack("!H", self._recv_exact(2))
            elif n == 127:
                (n,) = struct.unpack("!Q", self._recv_exact(8))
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
            elif msg.get("method") == "Log.entryAdded" and isinstance(msg.get("params"), dict):
                inner = cast("dict[str, object]", msg["params"]).get("entry")
                if isinstance(inner, dict) and cast("dict[str, object]", inner).get("level") == "error":
                    self.uncaught_errors.append(str(cast("dict[str, object]", inner).get("text", "console error")))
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


SMOKE_JS_PROBE = f"""(async () => {{
  const booted = document.readyState === "complete" && Boolean(document.querySelector("#root"));
  let s = {{ kind: "unknown", build: "" }};
  if (globalThis.wails?.Call?.ByName) s = await globalThis.wails.Call.ByName("main.Bridge.HostStatus");
  else if (typeof globalThis.__cwHostStatus === "function") s = await globalThis.__cwHostStatus();
  let mediaCode = -1;
  try {{ mediaCode = (await fetch("/_wb/media/thumb/{ZERO_SHA}")).status; }} catch {{}}
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const c1 = document.querySelector("canvas")?.toDataURL?.() ?? "static";
  await new Promise((r) => setTimeout(r, 40));
  const c2 = document.querySelector("canvas")?.toDataURL?.() ?? "static";
  return {{ booted, statusKind: String(s?.kind ?? ""), build: String(s?.build ?? ""),
    hasVersion: Boolean(s && ("version" in s)), mediaCode, reducedStatic: reduced && c1 === c2 }};
}})()"""


def run_cdp_session_checks(ws_url: str) -> CdpSmokeReport:
    """Connect to a CDP WebSocket page target and run the 5 desktop smoke checks."""
    cdp = CdpWebSocket(ws_url)
    try:
        cdp.call("Runtime.enable")
        cdp.call("Log.enable")
        cdp.call("Emulation.setEmulatedMedia", {"features": [{"name": "prefers-reduced-motion", "value": "reduce"}]})
        p = cdp.eval_json(SMOKE_JS_PROBE)
        booted, kind, build = bool(p.get("booted")), str(p.get("statusKind", "")), str(p.get("build", ""))
        m_raw = p.get("mediaCode", 0)
        media = m_raw if isinstance(m_raw, int) and not isinstance(m_raw, bool) else 0
        reduced = bool(p.get("reducedStatic"))
        errs = [*cdp.uncaught_errors, *(["HostStatus returned forbidden version field"] if p.get("hasVersion") else [])]
        ok = booted and not errs and kind == "ready" and bool(build) and media in {200, 403, 404} and reduced
        return CdpSmokeReport(ok, booted, tuple(errs), kind, build, media, reduced)
    finally:
        cdp.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=None)
    parser.add_argument("--cdp-port", type=int, default=9333)
    parser.add_argument("--timeout", type=float, default=20.0)
    args = parser.parse_args(argv)

    proc: subprocess.Popen[bytes] | None = None
    tmp_dir: tempfile.TemporaryDirectory[str] | None = None
    try:
        if args.binary is not None:
            tmp_dir = tempfile.TemporaryDirectory(prefix="cw-cdp-smoke-")
            env = {
                **os.environ,
                "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS": f"--remote-debugging-port={args.cdp_port}",
                "WORKBENCH_DATA_DIR": tmp_dir.name,
            }
            proc = subprocess.Popen([str(args.binary.resolve())], env=env)
        rep = run_cdp_session_checks(discover_cdp_page_ws_url(f"http://127.0.0.1:{args.cdp_port}", float(args.timeout)))
        print(
            json.dumps(
                {
                    "ok": rep.ok,
                    "build": rep.ipc_build,
                    "media": rep.media_probe_status,
                    "errors": list(rep.uncaught_errors),
                }
            )
        )
        return 0 if rep.ok else 1
    finally:
        if proc is not None:
            proc.terminate()
            proc.wait(timeout=10)
        if tmp_dir is not None:
            tmp_dir.cleanup()


if __name__ == "__main__":
    raise SystemExit(main())
