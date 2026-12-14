"""Tests for NDJSON JSON-RPC 2.0 stdio framing, 4-channel notifications, cancellation, and prompts."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import unittest
from pathlib import Path
from typing import cast

from workbench_worker.rpc import JsonDict, JsonRpcServer, RequestContext, WorkerRpcError

_PYTHON_ROOT = Path(__file__).resolve().parent.parent


class RpcServerTests(unittest.TestCase):
    def test_stdio_framing_shields_noisy_stdout_and_separates_four_channels(self) -> None:
        script = (
            "from workbench_worker.rpc import JsonRpcServer\n"
            "srv = JsonRpcServer()\n"
            "def noisy(params, ctx):\n"
            "    print('STRAY COLAB CLI STDOUT NOISE', flush=True)\n"
            "    ctx.progress('step', 1, 2, 'working')\n"
            "    ctx.output('epoch 1/10 loss=0.042', stream='stdout')\n"
            "    ctx.output('checkpoint saved', stream='milestone')\n"
            "    ctx.log('info', 'demo.diagnostic', {'attempt': 1})\n"
            "    return {'echo': params.get('value')}\n"
            "srv.register('demo.noisy', noisy)\n"
            "raise SystemExit(srv.serve_forever(protect_stdio=True))\n"
        )
        env = {**os.environ, "PYTHONPATH": str(_PYTHON_ROOT), "PYTHONUTF8": "1"}
        proc = subprocess.Popen(
            [sys.executable, "-c", script],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
        assert proc.stdin is not None and proc.stdout is not None and proc.stderr is not None
        req = (
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "demo.noisy",
                    "params": {"value": "ok"},
                    "traceId": "tr-1",
                }
            )
            + "\n"
        )
        out_bytes, err_bytes = proc.communicate(req.encode("utf-8"), timeout=15.0)
        self.assertEqual(proc.returncode, 0, msg=err_bytes.decode("utf-8", errors="replace"))
        self.assertIn("STRAY COLAB CLI STDOUT NOISE", err_bytes.decode("utf-8", errors="replace"))

        frames = [json.loads(line) for line in out_bytes.decode("utf-8").splitlines() if line.strip()]
        self.assertEqual(len(frames), 5)
        self.assertEqual(frames[0]["method"], "$/progress")
        self.assertEqual(
            frames[0]["params"],
            {"id": 1, "phase": "step", "current": 1, "total": 2, "message": "working", "traceId": "tr-1"},
        )
        self.assertEqual(frames[1]["method"], "$/output")
        self.assertEqual(frames[1]["params"], {"id": 1, "stream": "stdout", "line": "epoch 1/10 loss=0.042"})
        self.assertEqual(frames[2]["method"], "$/output")
        self.assertEqual(frames[2]["params"], {"id": 1, "stream": "milestone", "line": "checkpoint saved"})
        self.assertEqual(frames[3]["method"], "$/log")
        self.assertEqual(
            frames[3]["params"],
            {"traceId": "tr-1", "level": "info", "name": "demo.diagnostic", "fields": {"attempt": 1}},
        )
        self.assertEqual(frames[4], {"jsonrpc": "2.0", "id": 1, "result": {"echo": "ok"}})

    def test_cooperative_cancel_and_prompt_bridge(self) -> None:
        in_r, in_w = os.pipe()
        out_r, out_w = os.pipe()
        server_in = os.fdopen(in_r, "rb", buffering=0)
        client_in = os.fdopen(in_w, "wb", buffering=0)
        client_out = os.fdopen(out_r, "rb", buffering=0)
        server_out = os.fdopen(out_w, "wb", buffering=0)

        server = JsonRpcServer(stdin=server_in, stdout=server_out)
        started_cancelable = threading.Event()

        def handle_wait_cancel(_params: JsonDict, ctx: RequestContext) -> JsonDict:
            started_cancelable.set()
            while not ctx.cancelled.wait(0.05):
                pass
            ctx.check_cancelled()
            return {"ok": True}

        def handle_prompt(_params: JsonDict, ctx: RequestContext) -> JsonDict:
            value = ctx.prompt(
                "p-1",
                title="Google Drive Authorization",
                message="Paste token from https://example.test/auth",
                secret=True,
                timeout_s=5.0,
            )
            return {"value": value}

        def handle_custom_err(_params: JsonDict, _ctx: RequestContext) -> JsonDict:
            raise WorkerRpcError("GPU busy", error_code="GPU_UNAVAILABLE", details={"gpu": "T4"})

        server.register("demo.wait", handle_wait_cancel)
        server.register("demo.prompt", handle_prompt)
        server.register("demo.err", handle_custom_err)

        thread = threading.Thread(target=lambda: server.serve_forever(protect_stdio=False), daemon=True)
        thread.start()

        def send(obj: dict[str, object]) -> None:
            client_in.write((json.dumps(obj) + "\n").encode("utf-8"))
            client_in.flush()

        def recv() -> dict[str, object]:
            line = client_out.readline()
            self.assertTrue(line, "Unexpected EOF from RPC server")
            return cast("dict[str, object]", json.loads(line.decode("utf-8")))

        try:
            # 1. Interactive prompt bridge
            send({"jsonrpc": "2.0", "id": "req-p", "method": "demo.prompt", "params": {}})
            prompt_msg = recv()
            self.assertEqual(prompt_msg["method"], "$/prompt_request")
            prompt_params = cast("dict[str, object]", prompt_msg["params"])
            self.assertEqual(
                prompt_params,
                {
                    "id": "req-p",
                    "promptId": "p-1",
                    "title": "Google Drive Authorization",
                    "message": "Paste token from https://example.test/auth",
                    "secret": True,
                },
            )
            send(
                {
                    "jsonrpc": "2.0",
                    "method": "$/prompt_reply",
                    "params": {"promptId": "p-1", "value": "auth-code-123", "cancelled": False},
                }
            )
            prompt_resp = recv()
            self.assertEqual(prompt_resp, {"jsonrpc": "2.0", "id": "req-p", "result": {"value": "auth-code-123"}})

            # 2. Cooperative cancellation
            send({"jsonrpc": "2.0", "id": 42, "method": "demo.wait", "params": {}})
            self.assertTrue(started_cancelable.wait(2.0))
            send({"jsonrpc": "2.0", "method": "$/cancel", "params": {"id": 42}})
            cancel_resp = recv()
            self.assertEqual(cancel_resp["id"], 42)
            cancel_err = cast("dict[str, object]", cancel_resp["error"])
            self.assertEqual(cast("dict[str, object]", cancel_err["data"])["errorCode"], "CANCELLED")

            # 3. Structured error mapping & unknown method
            send({"jsonrpc": "2.0", "id": 99, "method": "demo.err", "params": {}})
            err_resp = recv()
            err_data = cast("dict[str, object]", cast("dict[str, object]", err_resp["error"])["data"])
            self.assertEqual(err_data["errorCode"], "GPU_UNAVAILABLE")
            self.assertEqual(err_data["details"], {"gpu": "T4"})

            send({"jsonrpc": "2.0", "id": 100, "method": "no.such.method", "params": {}})
            missing_resp = recv()
            self.assertEqual(cast("dict[str, object]", missing_resp["error"])["code"], -32601)
        finally:
            client_in.close()
            thread.join(timeout=5.0)
            client_out.close()
            server_in.close()
            server_out.close()


    def test_duplicate_request_id_and_remote_io_path_traversal(self) -> None:
        from workbench_worker.colab.remote_io import upload_chunked_or_ssh

        c2s_r, c2s_w = os.pipe()
        s2c_r, s2c_w = os.pipe()
        server_in = os.fdopen(c2s_r, "rb", buffering=0)
        client_in = os.fdopen(c2s_w, "wb", buffering=0)
        client_out = os.fdopen(s2c_r, "rb")
        server_out = os.fdopen(s2c_w, "wb", buffering=0)

        server = JsonRpcServer(stdin=server_in, stdout=server_out)
        entered = threading.Event()
        release = threading.Event()

        def handle_hold(_params: JsonDict, _ctx: RequestContext) -> JsonDict:
            entered.set()
            release.wait(2.0)
            return {"ok": True}

        server.register("demo.hold", handle_hold)
        thread = threading.Thread(target=lambda: server.serve_forever(protect_stdio=False), daemon=True)
        thread.start()
        try:
            req_raw = (json.dumps({"jsonrpc": "2.0", "id": 7, "method": "demo.hold", "params": {}}) + "\n").encode()
            client_in.write(req_raw)
            client_in.flush()
            self.assertTrue(entered.wait(2.0))
            client_in.write(req_raw)
            client_in.flush()
            dup_resp = cast("dict[str, object]", json.loads(client_out.readline().decode()))
            self.assertEqual(dup_resp["id"], 7)
            self.assertEqual(cast("dict[str, object]", dup_resp["error"])["code"], -32600)
            release.set()
            ok_resp = cast("dict[str, object]", json.loads(client_out.readline().decode()))
            self.assertEqual(ok_resp["result"], {"ok": True})
        finally:
            release.set()
            client_in.close()
            thread.join(timeout=5.0)
            client_out.close()
            server_in.close()
            server_out.close()

        with self.assertRaises(ValueError):
            upload_chunked_or_ssh(
                "s1",
                b"abc",
                part_prefix="../evil",
                upload_part_bytes=1024,
                remote_tmp_path="/tmp/ok.bin",
            )
        with self.assertRaises(ValueError):
            upload_chunked_or_ssh(
                "s1",
                b"abc",
                part_prefix="safe_part",
                upload_part_bytes=1024,
                remote_tmp_path="/tmp/../etc/passwd",
            )


if __name__ == "__main__":
    unittest.main()
