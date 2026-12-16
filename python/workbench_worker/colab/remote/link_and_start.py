from __future__ import annotations

import json
import os
import pathlib
import shutil
import struct
import subprocess
import sys
import time
import urllib.request
import zlib
from typing import cast

from .runtime_probe import as_str, is_stager_active, load_cfg_b64, resolve_drive_root

_CFG_B64 = ""
_GOOGLE_AGENT_UA = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"


def _port(val: object) -> int:
    if type(val) is not int or not 1 <= val <= 65535:
        raise ValueError("Invalid remote_port")
    return val


def link_dir(src_target: pathlib.Path, dst_local: pathlib.Path) -> None:
    src_target.mkdir(parents=True, exist_ok=True)
    dst_local.parent.mkdir(parents=True, exist_ok=True)
    if dst_local.is_symlink():
        dst_local.unlink()
    elif dst_local.exists():
        shutil.rmtree(dst_local)
    dst_local.symlink_to(src_target)


def ensure_local_dir(dst_local: pathlib.Path) -> None:
    if dst_local.is_symlink():
        dst_local.unlink()
    dst_local.mkdir(parents=True, exist_ok=True)


def _blank_rgba_png_bytes(width: int = 64, height: int = 64) -> bytes:
    def _chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    raw_scanlines = (b"\x00" + b"\x00" * (width * 4)) * height
    return (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", ihdr)
        + _chunk(b"IDAT", zlib.compress(raw_scanlines, level=6))
        + _chunk(b"IEND", b"")
    )


def _seed_comfy_input_dir(comfy_root: pathlib.Path, drive_input: pathlib.Path) -> None:
    drive_input.mkdir(parents=True, exist_ok=True)
    local_input = comfy_root / "input"
    if local_input.is_dir() and not local_input.is_symlink():
        for src in local_input.rglob("*"):
            if src.is_file():
                dst = drive_input / src.relative_to(local_input)
                if not dst.exists():
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(src, dst)
    bundled_erase = comfy_root / "custom_nodes/ComfyUI-Prompt-IDE/workflows/erase-mask.png"
    stub_png: bytes | None = None
    for rel, src_override in (
        ("example.png", None),
        ("prompt-ide/drawn-pose.png", None),
        ("prompt-ide/erase-mask.png", bundled_erase),
    ):
        target = drive_input / rel
        if target.is_file():
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        if src_override is not None and src_override.is_file():
            shutil.copy2(src_override, target)
        else:
            if stub_png is None:
                stub_png = _blank_rgba_png_bytes()
            target.write_bytes(stub_png)


def _format_stager_status(work_dir: pathlib.Path) -> str | None:
    if not (status_path := work_dir / ".nvme_stage_status.json").is_file():
        return None
    try:
        if not isinstance(raw := json.loads(status_path.read_text(encoding="utf-8")), dict):
            return None
        st = cast("dict[object, object]", raw)
        ready = int(cast("int", st.get("bytes_ready", 0)))
        total = int(cast("int", st.get("bytes_total", 0)))
        pct = int(ready * 100 / total) if total > 0 else 100
        gib_r = ready / (1024**3)
        gib_t = total / (1024**3)
        return (
            f"[stager] state={st.get('state')} profile={st.get('profile')} {gib_r:.2f}/{gib_t:.2f} GiB ({pct}%) "
            f"| hf={st.get('promoted_hf', 0)} drive={st.get('promoted_drive', 0)} cached={st.get('cached_files', 0)}"
        )
    except (OSError, ValueError, TypeError):
        return None


def _ensure_models_and_stager(
    cfg: dict[str, object], drive_root: pathlib.Path, nvme_models_dir: pathlib.Path
) -> pathlib.Path:
    work_dir = nvme_models_dir.parent
    work_dir.mkdir(parents=True, exist_ok=True)
    if isinstance(tr := cfg.get("tuning"), dict):
        tmp_t = work_dir / f".workbench_tuning.json.tmp.{os.getpid()}"
        tmp_t.write_text(
            json.dumps({str(k): v for k, v in cast("dict[object, object]", tr).items()}, ensure_ascii=False),
            encoding="utf-8",
        )
        os.replace(tmp_t, work_dir / "workbench_tuning.json")
    stager_py = work_dir / "_nvme_stager.py"
    cfg_json = work_dir / "_nvme_stager_cfg.json"
    stager_script = str(cfg.get("stager_script", ""))
    if is_stager_active(work_dir / ".nvme_stager.lock"):
        print(_format_stager_status(work_dir) or "[stager] Background NVMe promotion already active.", flush=True)
        return nvme_models_dir
    if stager_script:
        stager_py.write_text(stager_script, encoding="utf-8")
        payload: dict[str, object] = {
            "drive_models": str(drive_root / "models"),
            "nvme_models": str(nvme_models_dir),
            "stage_profile": str(cfg.get("stage_profile", "none")),
            "stage_drive_loras": bool(cfg.get("stage_drive_loras", False)),
            "stage_source": str(cfg.get("stage_source", "auto")),
            "stage_models": cfg.get("stage_models", []),
            **({"tuning": tr} if isinstance(tr, dict) else {}),
        }
        cfg_json.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    elif stager_py.is_file() and cfg_json.is_file():
        loaded: object = json.loads(cfg_json.read_text(encoding="utf-8"))
        payload = (
            {str(k): v for k, v in cast("dict[object, object]", loaded).items()} if isinstance(loaded, dict) else {}
        )
    else:
        return drive_root / "models"
    subprocess.run([sys.executable, str(stager_py), "--skeleton-only", str(cfg_json)], check=True)
    if (
        bool(payload.get("stage_models"))
        or bool(payload.get("stage_drive_loras"))
        or payload.get("stage_profile") == "all"
    ):
        with open(work_dir / "nvme_stager.log", "a", encoding="utf-8") as log_fh:
            subprocess.Popen(
                [sys.executable, str(stager_py), str(cfg_json)],
                stdin=subprocess.DEVNULL,
                stdout=log_fh,
                stderr=subprocess.STDOUT,
                start_new_session=True,
                env=os.environ.copy(),
            )
    if summary := _format_stager_status(work_dir):
        print(summary, flush=True)
    return nvme_models_dir


def check_stats(port: int) -> dict[str, object] | None:
    req = urllib.request.Request(f"http://127.0.0.1:{port}/system_stats", headers={"User-Agent": _GOOGLE_AGENT_UA})
    with urllib.request.urlopen(req, timeout=3) as resp:
        if (
            getattr(resp, "status", 200) == 200
            and isinstance(rb := resp.read(), bytes | bytearray)
            and isinstance(dec := json.loads(bytes(rb).decode("utf-8")), dict)
        ):
            return {str(k): v for k, v in cast("dict[object, object]", dec).items()}
    return None


def stop_existing_comfy(port: int) -> None:
    subprocess.run(["pkill", "-f", f"main.py.*--port {port}"], check=False)
    for _ in range(15):
        try:
            check_stats(port)
            time.sleep(0.5)
        except (OSError, ValueError):
            break


def main() -> int:
    cfg = load_cfg_b64(_CFG_B64)
    try:
        drive_root = resolve_drive_root(cfg, default_fallback=False)
    except RuntimeError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    comfy_root = pathlib.Path(as_str(cfg["remote_comfy_root"], "remote_comfy_root"))
    nvme_dir = pathlib.Path(as_str(cfg["remote_nvme_models"], "remote_nvme_models"))
    log_path = comfy_root.parent / "comfyui.log"
    remote_port = _port(cfg["remote_port"])
    startup_timeout_s = float(cast("int | float", cfg.get("startup_timeout_s", 120.0)))
    if not (comfy_root / "main.py").exists():
        print(f"ComfyUI not found at {comfy_root} — run setup first", file=sys.stderr)
        return 1
    local_cfg = comfy_root / "models/configs"
    drive_cfg = drive_root / "models/configs"
    if local_cfg.is_dir() and not (comfy_root / "models").is_symlink() and not drive_cfg.exists():
        shutil.copytree(local_cfg, drive_cfg)
    link_dir(_ensure_models_and_stager(cfg, drive_root, nvme_dir), comfy_root / "models")
    _seed_comfy_input_dir(comfy_root, drive_root / "input")
    link_dir(drive_root / "input", comfy_root / "input")
    (comfy_root / "user/default").mkdir(parents=True, exist_ok=True)
    link_dir(drive_root / "workflows", comfy_root / "user/default/workflows")
    if bool(cfg.get("ephemeral_output", False)):
        ensure_local_dir(comfy_root / "output")
    else:
        link_dir(drive_root / "output", comfy_root / "output")
    if bool(cfg.get("restart_comfyui", False)):
        stop_existing_comfy(remote_port)
    else:
        try:
            if check_stats(remote_port) is not None:
                print(f"COMFYUI_READY on 127.0.0.1:{remote_port} (already running)", flush=True)
                return 0
        except (OSError, ValueError):
            pass
    cmd = [
        sys.executable,
        "main.py",
        "--listen",
        "127.0.0.1",
        "--port",
        str(remote_port),
        "--enable-manager",
        "--dont-print-server",
    ]
    with open(log_path, "w", encoding="utf-8") as log_fh:
        proc = subprocess.Popen(
            cmd,
            cwd=str(comfy_root),
            stdin=subprocess.DEVNULL,
            stdout=log_fh,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    deadline = time.time() + startup_timeout_s
    while time.time() < deadline:
        if (rc := proc.poll()) is not None:
            print(f"ERROR: ComfyUI exited early with code {rc}.", file=sys.stderr)
            if log_path.exists():
                print(
                    "\n".join(log_path.read_text(encoding="utf-8", errors="replace").splitlines()[-60:]),
                    file=sys.stderr,
                )
            return 1
        try:
            if (stats := check_stats(remote_port)) is not None:
                print(f"COMFYUI_READY on 127.0.0.1:{remote_port} (pid={proc.pid})", flush=True)
                print("GPU / Devices:", json.dumps(stats.get("devices", []), ensure_ascii=False), flush=True)
                return 0
        except (OSError, ValueError):
            pass
        time.sleep(1.5)
    print(f"ERROR: Timed out waiting for ComfyUI on port {remote_port}.", file=sys.stderr)
    return 1


if __name__ == "__main__":
    if (rc := main()) != 0:
        sys.exit(rc)
