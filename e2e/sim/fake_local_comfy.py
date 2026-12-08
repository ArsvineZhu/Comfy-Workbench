"""Minimal fake local ComfyUI HTTP entrypoint (invoked as `<python> main.py --listen ... --port ...`)."""

from __future__ import annotations

import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class _ComfyHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path == "/system_stats":
            body = json.dumps(
                {
                    "system": {"os": "nt", "python_version": "3.12.0", "comfyui_version": "0.18.2"},
                    "devices": [{"name": "E2E Simulated Local GPU", "type": "cuda", "vram_total": 12_884_901_888}],
                }
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if self.path == "/object_info":
            body = b"{}"
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        self.send_response(404)
        self.end_headers()

    def log_message(self, format: str, *args: object) -> None:
        _ = (format, args)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--listen", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8188)
    args, _ = parser.parse_known_args()
    server = ThreadingHTTPServer((args.listen, args.port), _ComfyHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
