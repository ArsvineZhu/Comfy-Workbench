"""Standalone Computer-Use (CDP + Wails bridge) debugging toolkit and REPL for Comfy Workbench."""

from __future__ import annotations

import argparse
import base64
import ctypes
import ctypes.wintypes
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import cast

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from scripts.smoke_desktop_cdp import CdpWebSocket, discover_cdp_page_ws_url

JsonMap = dict[str, object]

_BRIDGE_JS_PATH = Path(__file__).with_name("cua_bridge.js")


class CuaError(RuntimeError):
    """Raised when a desktop CDP or Wails bridge action fails."""


E2EError = CuaError


def as_map(val: object) -> JsonMap:
    return {str(k): v for k, v in cast("dict[object, object]", val).items()} if isinstance(val, dict) else {}


def as_list(val: object) -> list[object]:
    return list(cast("list[object]", val)) if isinstance(val, list) else []


def as_str(val: object) -> str:
    return val if isinstance(val, str) else ""


def as_int(val: object, default: int = 0) -> int:
    return val if isinstance(val, int) and not isinstance(val, bool) else default


def seed_vision_cache(cache_dir: Path | None, data_dir: Path) -> None:
    if cache_dir is None or not cache_dir.is_dir():
        return
    dst = data_dir / "models" / "vision"
    for src in cache_dir.rglob("*"):
        if src.is_file():
            target = dst / src.relative_to(cache_dir)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, target)


def save_vision_cache(cache_dir: Path | None, data_dir: Path) -> None:
    if cache_dir is None or not (src_root := data_dir / "models" / "vision").is_dir():
        return
    for src in src_root.rglob("*"):
        if src.is_file() and not src.name.endswith(".part"):
            target = cache_dir / src.relative_to(src_root)
            if not target.is_file() or target.stat().st_size != src.stat().st_size:
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, target)


def terminate_tree(proc: subprocess.Popen[bytes]) -> None:
    if os.name == "nt":
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, check=False)
    else:
        proc.terminate()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()


def maximize_process_window(pid: int) -> None:
    windll = getattr(ctypes, "windll", None)
    if os.name != "nt" or windll is None:
        return
    user32 = windll.user32
    enum_cb_type = ctypes.WINFUNCTYPE(ctypes.wintypes.BOOL, ctypes.wintypes.HWND, ctypes.wintypes.LPARAM)

    def _on_window(hwnd: int, _lparam: int) -> bool:
        if user32.IsWindowVisible(hwnd):
            win_pid = ctypes.wintypes.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(win_pid))
            if win_pid.value == pid:
                user32.ShowWindow(hwnd, 3)
        return True

    user32.EnumWindows(enum_cb_type(_on_window), 0)


@dataclass
class DesktopDriver:
    """Interactive controller driving a live Comfy Workbench WebView2 window over CDP."""

    cdp: CdpWebSocket
    shots_dir: Path | None = None
    steps: list[JsonMap] = field(default_factory=list)
    shot_seq: int = 0

    def eval_json(self, expression: str) -> object:
        res = self.cdp.call("Runtime.evaluate", {"awaitPromise": True, "expression": expression, "returnByValue": True})
        if "exceptionDetails" in res:
            raise CuaError(f"Browser exception: {json.dumps(res['exceptionDetails'], ensure_ascii=False)}")
        return as_map(res.get("result")).get("value")

    def _ensure_bridge(self) -> None:
        if not self.eval_json("typeof globalThis.cwCuaBridge === 'object' && globalThis.cwCuaBridge !== null"):
            self.eval_json(_BRIDGE_JS_PATH.read_text(encoding="utf-8"))

    def _call_bridge(self, fn_name: str, *args: object) -> object:
        self._ensure_bridge()
        js_args = ", ".join(json.dumps(arg, ensure_ascii=False) for arg in args)
        return self.eval_json(f"globalThis.cwCuaBridge.{fn_name}({js_args})")

    def dispatch(self, op_name: str, payload: JsonMap | None = None) -> object:
        return self._call_bridge("dispatch", op_name, json.dumps(payload or {}, ensure_ascii=False))

    def boot_status(self) -> JsonMap:
        return as_map(self._call_bridge("bootStatus"))

    def inspect(self, scope: str = "document", limit: int = 80) -> list[JsonMap]:
        return [as_map(item) for item in as_list(self._call_bridge("inspect", scope, limit))]

    def viewport(self) -> JsonMap:
        return as_map(self._call_bridge("viewport"))

    def fetch_media_bytes(self, sha: str, variant: str = "blob") -> bytes:
        return base64.b64decode(as_str(self._call_bridge("fetchMediaBase64", sha, variant)))

    def record(self, name: str, detail: object = "ok") -> None:
        self.steps.append({"step": name, "detail": detail})
        print(f"[e2e] OK: {name} -> {detail}", flush=True)

    def shot(self, label_or_path: str | Path) -> str | None:
        if isinstance(label_or_path, Path) or ("/" in str(label_or_path) or "\\" in str(label_or_path)):
            out = Path(label_or_path)
            out.parent.mkdir(parents=True, exist_ok=True)
        else:
            if self.shots_dir is None:
                return None
            self.shots_dir.mkdir(parents=True, exist_ok=True)
            self.shot_seq += 1
            out = self.shots_dir / f"{self.shot_seq:02d}_{label_or_path}.png"
        try:
            self._ensure_bridge()
            self.eval_json("globalThis.cwCuaBridge.waitFrame()")
            res = self.cdp.call("Page.captureScreenshot", {"format": "png", "optimizeForSpeed": True})
        except TimeoutError:
            print(f"[cua] WARN: screenshot {out.name} timed out (compositor idle)", flush=True)
            return None
        if isinstance(data := res.get("data"), str):
            out.write_bytes(base64.b64decode(data))
            return str(out)
        return None

    def click_text(self, labels: list[str], *, scope: str = "document", exact: bool = False) -> str:
        if isinstance(hit := self._call_bridge("clickText", labels, scope, exact), str):
            time.sleep(0.25)
            return hit
        raise CuaError(f"Interactive element not found: {labels} in {scope}")

    def click_selector(self, selector: str) -> None:
        if not self._call_bridge("clickSelector", selector):
            raise CuaError(f"Selector not found: {selector}")
        time.sleep(0.25)

    def click_xy(self, x: float, y: float) -> None:
        for ev_type in ("mousePressed", "mouseReleased"):
            self.cdp.call(
                "Input.dispatchMouseEvent",
                {"type": ev_type, "x": float(x), "y": float(y), "button": "left", "clickCount": 1},
            )
        time.sleep(0.2)

    def press_key(self, key: str) -> None:
        self.cdp.call("Input.dispatchKeyEvent", {"type": "keyDown", "key": key, "code": key})
        self.cdp.call("Input.dispatchKeyEvent", {"type": "keyUp", "key": key, "code": key})
        time.sleep(0.15)

    def fill_input(self, selectors: list[str], value: str, *, press_enter: bool = False) -> None:
        if not self._call_bridge("fillInput", selectors, value):
            raise CuaError(f"Input not found: {selectors}")
        if press_enter:
            self.press_key("Enter")
        time.sleep(0.25)

    def set_switch(self, aria_label: str, desired: bool) -> bool:
        res = self._call_bridge("setSwitch", aria_label, desired)
        if not isinstance(res, bool):
            raise CuaError(f"Switch not found: {aria_label}")
        time.sleep(0.25)
        return res

    def select_radix_option(self, trigger_selectors: list[str], option_substr: str) -> str:
        if not self._call_bridge("openTrigger", trigger_selectors):
            raise CuaError(f"Select trigger not found: {trigger_selectors}")
        time.sleep(0.35)
        picked = self._call_bridge("pickOption", option_substr)
        if not isinstance(picked, str) or picked.startswith("OPTS:"):
            raise CuaError(f"Option {option_substr!r} missing after {trigger_selectors}: {picked}")
        time.sleep(0.3)
        return picked

    def close_overlays(self) -> None:
        for _ in range(4):
            closed = bool(self._call_bridge("closeOverlay"))
            time.sleep(0.25)
            if not closed:
                break

    def wait_text(self, substr: str, timeout_s: float = 20.0) -> None:
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            if self._call_bridge("hasText", substr):
                return
            time.sleep(0.3)
        raise CuaError(f"Timed out waiting for text: {substr!r}")

    def body_text(self) -> str:
        return as_str(self._call_bridge("bodyText"))

    def wait_desktop_ready(self, timeout_s: float = 30.0) -> str:
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            if not str(self.eval_json("window.location?.href || ''")).startswith("http"):
                time.sleep(0.25)
                continue
            st = as_map(self.boot_status().get("status"))
            if st.get("kind") == "ready" and "提示词编排" in self.body_text():
                return as_str(st.get("build"))
            time.sleep(0.35)
        raise CuaError("Desktop host did not become ready in time")

    def uncaught_errors(self) -> list[str]:
        return [e for e in self.cdp.uncaught_errors if "/wails/custom.js" not in e]


def launch_desktop(
    binary: Path,
    data_dir: Path,
    wv_dir: Path,
    cdp_port: int,
    *,
    comfy_dir: Path | None = None,
) -> subprocess.Popen[bytes]:
    resolved_comfy = comfy_dir or (data_dir / "comfyui")
    for sub in ("output", "input", "models/checkpoints"):
        (resolved_comfy / sub).mkdir(parents=True, exist_ok=True)
    wv_args = f"--remote-debugging-port={cdp_port} --remote-allow-origins=*"
    env = {
        **os.environ,
        "WORKBENCH_DATA_DIR": str(data_dir),
        "WORKBENCH_COMFY_ROOT": str(resolved_comfy),
        "WORKBENCH_WEBVIEW_USER_DATA_DIR": str(wv_dir),
        "WORKBENCH_WEBVIEW_ARGS": wv_args,
    }
    return subprocess.Popen(
        [
            str(binary.resolve()),
            "--data-dir",
            str(data_dir),
            "--webview-user-data-dir",
            str(wv_dir),
            "--webview-args",
            wv_args,
        ],
        cwd=str(binary.resolve().parent),
        env=env,
    )


def connect_driver(
    cdp_port: int,
    *,
    shots_dir: Path | None = None,
    timeout_sec: float = 25.0,
    pid: int | None = None,
) -> DesktopDriver:
    ws_url = discover_cdp_page_ws_url(f"http://127.0.0.1:{cdp_port}", timeout_sec=timeout_sec)
    cdp = CdpWebSocket(ws_url, timeout_sec=60.0)
    for m in ("Page.enable", "Runtime.enable", "Log.enable"):
        cdp.call(m)
    if pid is not None:
        maximize_process_window(pid)
    return DesktopDriver(cdp=cdp, shots_dir=shots_dir)


def _exec_repl_payload(drv: DesktopDriver, cmd: str, raw_args: list[str]) -> object:
    if cmd == "status":
        return {"boot": drv.boot_status(), "viewport": drv.viewport(), "errors": drv.uncaught_errors()}
    if cmd == "inspect":
        scope = raw_args[0] if raw_args else "document"
        limit = int(raw_args[1]) if len(raw_args) > 1 else 80
        return drv.inspect(scope=scope, limit=limit)
    if cmd == "shot":
        return {"saved": drv.shot(raw_args[0] if raw_args else "cua_shot.png")}
    if cmd == "click":
        return {"clicked": drv.click_text(raw_args[:1])}
    if cmd == "click-selector":
        drv.click_selector(raw_args[0])
        return {"clickedSelector": raw_args[0]}
    if cmd == "click-xy":
        drv.click_xy(float(raw_args[0]), float(raw_args[1]))
        return {"clickedXY": [float(raw_args[0]), float(raw_args[1])]}
    if cmd == "fill":
        drv.fill_input([raw_args[0]], raw_args[1], press_enter=(len(raw_args) > 2 and raw_args[2] == "--enter"))
        return {"filled": raw_args[0]}
    if cmd == "switch":
        return {"ariaLabel": raw_args[0], "checked": drv.set_switch(raw_args[0], raw_args[1].lower() == "on")}
    if cmd == "select":
        return {"picked": drv.select_radix_option([raw_args[0]], raw_args[1])}
    if cmd == "key":
        drv.press_key(raw_args[0])
        return {"key": raw_args[0]}
    if cmd == "eval":
        return {"value": drv.eval_json(" ".join(raw_args))}
    if cmd == "rpc":
        payload = as_map(json.loads(raw_args[1])) if len(raw_args) > 1 else {}
        return drv.dispatch(raw_args[0], payload)
    if cmd == "errors":
        return {"errors": drv.uncaught_errors()}
    raise CuaError(f"Unknown REPL command: {cmd!r}")


def _run_repl(drv: DesktopDriver) -> int:
    for line in sys.stdin:
        text = line.strip()
        if not text:
            continue
        if text in {"quit", "exit"}:
            return 0
        try:
            if text.startswith("{"):
                msg = as_map(json.loads(text))
                cmd = as_str(msg.get("cmd"))
                args = [str(a) for a in as_list(msg.get("args"))]
            else:
                parts = shlex.split(text)
                cmd, args = parts[0], parts[1:]
            print(
                json.dumps({"ok": True, "result": _exec_repl_payload(drv, cmd, args)}, ensure_ascii=False), flush=True
            )
        except (CuaError, ValueError, KeyError, IndexError, TimeoutError) as exc:
            print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), flush=True)
    return 0


def _run_launch(args: argparse.Namespace) -> int:
    tmp_dir = (
        tempfile.TemporaryDirectory(prefix="cw-cua-", ignore_cleanup_errors=True) if args.data_dir is None else None
    )
    data_dir = args.data_dir or (Path(tmp_dir.name) / "data" if tmp_dir else Path("data"))
    wv_dir = args.webview_user_data_dir or (data_dir.parent / "wv2")
    seed_vision_cache(args.vision_cache_dir, data_dir)
    proc = launch_desktop(args.binary, data_dir, wv_dir, args.cdp_port)
    try:
        drv = connect_driver(args.cdp_port, timeout_sec=25.0, pid=proc.pid)
        try:
            build = drv.wait_desktop_ready()
        finally:
            drv.cdp.close()
        print(
            json.dumps(
                {"ok": True, "pid": proc.pid, "cdpPort": args.cdp_port, "build": build, "dataDir": str(data_dir)}
            ),
            flush=True,
        )
        proc.wait()
        return 0
    finally:
        terminate_tree(proc)
        if tmp_dir is not None:
            tmp_dir.cleanup()


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cdp-port", type=int, default=9335)
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_launch = sub.add_parser("launch", help="Launch a persistent CDP-enabled desktop window for interactive CUA")
    p_launch.add_argument("--binary", type=Path, required=True)
    p_launch.add_argument("--data-dir", type=Path, default=None)
    p_launch.add_argument("--webview-user-data-dir", type=Path, default=None)
    p_launch.add_argument("--vision-cache-dir", type=Path, default=None)

    sub.add_parser("status", help="Inspect desktop boot status, viewport, and uncaught errors")
    p_insp = sub.add_parser("inspect", help="List visible interactive controls with geometry")
    p_insp.add_argument("--scope", default="document")
    p_insp.add_argument("--limit", type=int, default=80)

    p_shot = sub.add_parser("shot", help="Capture a screenshot PNG to path")
    p_shot.add_argument("out", type=Path)

    p_click = sub.add_parser("click", help="Click button/tab/option by label text or CSS selector")
    p_click.add_argument("label", nargs="?")
    p_click.add_argument("--selector", default=None)
    p_click.add_argument("--scope", default="document")
    p_click.add_argument("--exact", action="store_true")

    p_xy = sub.add_parser("click-xy", help="Dispatch raw left mouse click at viewport (x, y)")
    p_xy.add_argument("x", type=float)
    p_xy.add_argument("y", type=float)

    p_fill = sub.add_parser("fill", help="Fill input/textarea by CSS selector")
    p_fill.add_argument("selector")
    p_fill.add_argument("value")
    p_fill.add_argument("--enter", action="store_true")

    p_sw = sub.add_parser("switch", help="Toggle switch with aria-label to on/off")
    p_sw.add_argument("aria_label")
    p_sw.add_argument("state", choices=("on", "off"))

    p_sel = sub.add_parser("select", help="Pick an option from a Radix Select combobox")
    p_sel.add_argument("trigger_selector")
    p_sel.add_argument("option")

    p_key = sub.add_parser("key", help="Send keyboard key press (e.g. Enter, Escape)")
    p_key.add_argument("key")

    p_eval = sub.add_parser("eval", help="Evaluate JavaScript expression in the live WebView2")
    p_eval.add_argument("expression")

    p_rpc = sub.add_parser("rpc", help="Call DesktopBridge.Dispatch operation directly")
    p_rpc.add_argument("op")
    p_rpc.add_argument("payload", nargs="?", default="{}")

    sub.add_parser("repl", help="Persistent stdin/stdout JSON-line interactive CUA session")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    if args.cmd == "launch":
        return _run_launch(args)
    drv = connect_driver(args.cdp_port)
    try:
        if args.cmd == "repl":
            return _run_repl(drv)
        if args.cmd == "click" and args.selector:
            out = _exec_repl_payload(drv, "click-selector", [str(args.selector)])
        elif args.cmd == "click":
            if not args.label:
                raise CuaError("click requires <label> or --selector")
            out = {"clicked": drv.click_text([str(args.label)], scope=str(args.scope), exact=bool(args.exact))}
        elif args.cmd == "inspect":
            out = drv.inspect(scope=str(args.scope), limit=int(args.limit))
        elif args.cmd == "shot":
            out = {"saved": drv.shot(args.out)}
        elif args.cmd == "click-xy":
            out = _exec_repl_payload(drv, "click-xy", [str(args.x), str(args.y)])
        elif args.cmd == "fill":
            out = _exec_repl_payload(
                drv, "fill", [str(args.selector), str(args.value), *(["--enter"] if args.enter else [])]
            )
        elif args.cmd == "switch":
            out = _exec_repl_payload(drv, "switch", [str(args.aria_label), str(args.state)])
        elif args.cmd == "select":
            out = _exec_repl_payload(drv, "select", [str(args.trigger_selector), str(args.option)])
        elif args.cmd == "key":
            out = _exec_repl_payload(drv, "key", [str(args.key)])
        elif args.cmd == "eval":
            out = _exec_repl_payload(drv, "eval", [str(args.expression)])
        elif args.cmd == "rpc":
            out = _exec_repl_payload(drv, "rpc", [str(args.op), str(args.payload)])
        else:
            out = _exec_repl_payload(drv, str(args.cmd), [])
        print(json.dumps({"ok": True, "result": out}, indent=2, ensure_ascii=False))
        return 0
    finally:
        drv.cdp.close()


if __name__ == "__main__":
    raise SystemExit(main())
