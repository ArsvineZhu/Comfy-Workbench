"""Remote script: ensure per-file model skeleton, launch background stager, and start ComfyUI."""

from __future__ import annotations

import base64
import json
import os
import pathlib
import shutil
import subprocess
import sys
import time
import urllib.request
from typing import cast

if sys.platform != "win32":
    import fcntl as _fcntl
else:
    _fcntl = None

_CFG_B64 = ""
# __INJECT_CFG__


def _load_cfg() -> dict[str, object]:
    if not _CFG_B64:
        raise RuntimeError("Missing injected _CFG_B64")
    decoded: object = json.loads(base64.b64decode(_CFG_B64).decode("utf-8"))
    if not isinstance(decoded, dict):
        raise TypeError("Expected mapping payload")
    raw = cast(dict[object, object], decoded)
    return {str(k): v for k, v in raw.items()}


def _as_str(val: object, ctx: str = "value") -> str:
    if not isinstance(val, str):
        raise TypeError(f"Expected string for {ctx}")
    return val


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


def _format_stager_status(work_dir: pathlib.Path) -> str | None:
    status_path = work_dir / ".nvme_stage_status.json"
    if not status_path.is_file():
        return None
    try:
        raw: object = json.loads(status_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return None
        st = cast(dict[object, object], raw)
        ready = int(cast(int, st.get("bytes_ready", 0)))
        total = int(cast(int, st.get("bytes_total", 0)))
        pct = int(ready * 100 / total) if total > 0 else 100
        return (
            f"[stager] state={st.get('state')} profile={st.get('profile')} "
            f"{ready / (1024**3):.2f}/{total / (1024**3):.2f} GiB ({pct}%) "
            f"| hf={st.get('promoted_hf', 0)} drive={st.get('promoted_drive', 0)} "
            f"cached={st.get('cached_files', 0)}"
        )
    except (OSError, ValueError, TypeError):
        return None


def _is_stager_active(lock_path: pathlib.Path) -> bool:
    if _fcntl is None or not lock_path.exists():
        return False
    fd = os.open(lock_path, os.O_RDONLY)
    try:
        _fcntl.flock(fd, _fcntl.LOCK_EX | _fcntl.LOCK_NB)
        _fcntl.flock(fd, _fcntl.LOCK_UN)
        return False
    except BlockingIOError:
        return True
    except OSError:
        return False
    finally:
        os.close(fd)


def _ensure_models_and_stager(
    cfg: dict[str, object],
    drive_root: pathlib.Path,
    nvme_models_dir: pathlib.Path,
) -> pathlib.Path:
    stager_script = str(cfg.get("stager_script", ""))
    if not stager_script:
        return drive_root / "models"

    work_dir = nvme_models_dir.parent
    work_dir.mkdir(parents=True, exist_ok=True)
    if _is_stager_active(work_dir / ".nvme_stager.lock"):
        summary = _format_stager_status(work_dir)
        print(summary or "[stager] Background NVMe promotion already active.", flush=True)
        return nvme_models_dir

    stager_py = work_dir / "_nvme_stager.py"
    cfg_json = work_dir / "_nvme_stager_cfg.json"
    stager_py.write_text(stager_script, encoding="utf-8")
    stager_payload: dict[str, object] = {
        "drive_models": str(drive_root / "models"),
        "nvme_models": str(nvme_models_dir),
        "stage_profile": str(cfg.get("stage_profile", "none")),
        "stage_source": str(cfg.get("stage_source", "auto")),
        "stage_models": cfg.get("stage_models", []),
    }
    cfg_json.write_text(json.dumps(stager_payload, ensure_ascii=False), encoding="utf-8")

    subprocess.run([sys.executable, str(stager_py), "--skeleton-only", str(cfg_json)], check=True)
    if stager_payload["stage_profile"] != "none" and stager_payload["stage_models"]:
        log_path = work_dir / "nvme_stager.log"
        with open(log_path, "a", encoding="utf-8") as log_fh:
            subprocess.Popen(
                [sys.executable, str(stager_py), str(cfg_json)],
                stdin=subprocess.DEVNULL,
                stdout=log_fh,
                stderr=subprocess.STDOUT,
                start_new_session=True,
                env=os.environ.copy(),
            )

    summary = _format_stager_status(work_dir)
    if summary:
        print(summary, flush=True)
    return nvme_models_dir


def check_stats(port: int) -> dict[str, object] | None:
    url = f"http://127.0.0.1:{port}/system_stats"
    with urllib.request.urlopen(url, timeout=3) as resp:
        if getattr(resp, "status", 200) == 200:
            raw_bytes: object = resp.read()
            if isinstance(raw_bytes, (bytes, bytearray)):
                decoded: object = json.loads(bytes(raw_bytes).decode("utf-8"))
                if isinstance(decoded, dict):
                    raw = cast(dict[object, object], decoded)
                    return {str(k): v for k, v in raw.items()}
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
    cfg = _load_cfg()
    drive_root = pathlib.Path(_as_str(cfg["drive_root"], "drive_root"))
    comfy_root = pathlib.Path(_as_str(cfg["remote_comfy_root"], "remote_comfy_root"))
    nvme_models_dir = pathlib.Path(_as_str(cfg["remote_nvme_models"], "remote_nvme_models"))
    log_path = comfy_root.parent / "comfyui.log"

    ephemeral_output = bool(cfg.get("ephemeral_output", False))
    persist_prompt_ide = bool(cfg.get("persist_prompt_ide", True))
    remote_port = _port(cfg["remote_port"])
    restart_comfy = bool(cfg.get("restart_comfyui", False))

    if not drive_root.exists():
        print(f"Google Drive not mounted at {drive_root} — run colab drivemount first", file=sys.stderr)
        return 1
    if not (comfy_root / "main.py").exists():
        print(f"ComfyUI not found at {comfy_root} — run setup first", file=sys.stderr)
        return 1

    local_configs = comfy_root / "models/configs"
    drive_configs = drive_root / "models/configs"
    if local_configs.is_dir() and not (comfy_root / "models").is_symlink() and not drive_configs.exists():
        shutil.copytree(local_configs, drive_configs)

    models_target = _ensure_models_and_stager(cfg, drive_root, nvme_models_dir)

    link_dir(models_target, comfy_root / "models")
    print(f"Models path : {comfy_root / 'models'} -> {(comfy_root / 'models').resolve()}", flush=True)
    link_dir(drive_root / "input", comfy_root / "input")
    (comfy_root / "user/default").mkdir(parents=True, exist_ok=True)
    link_dir(drive_root / "workflows", comfy_root / "user/default/workflows")

    if not ephemeral_output:
        link_dir(drive_root / "output", comfy_root / "output")
        print(f"Output mode : Drive persistent -> {(comfy_root / 'output').resolve()}", flush=True)
    else:
        ensure_local_dir(comfy_root / "output")
        print(f"Output mode : Ephemeral local NVMe -> {comfy_root / 'output'}", flush=True)

    if persist_prompt_ide:
        link_dir(drive_root / "prompt-ide", comfy_root / "user/prompt-ide")
        print(f"PromptIDE   : Drive persistent -> {(comfy_root / 'user/prompt-ide').resolve()}", flush=True)
    else:
        ensure_local_dir(comfy_root / "user/prompt-ide")
        print(f"PromptIDE   : Ephemeral local NVMe -> {comfy_root / 'user/prompt-ide'}", flush=True)

    if restart_comfy:
        print(f"Stopping any running ComfyUI on port {remote_port} for restart...", flush=True)
        stop_existing_comfy(remote_port)
    else:
        try:
            stats = check_stats(remote_port)
            if stats is not None:
                print(
                    f"ComfyUI already running on 127.0.0.1:{remote_port}. Devices: {stats.get('devices', [])}",
                    flush=True,
                )
                print(f"COMFYUI_READY on 127.0.0.1:{remote_port} (already running)", flush=True)
                return 0
        except (OSError, ValueError):
            pass

    print(f"Starting ComfyUI in background on 127.0.0.1:{remote_port}...", flush=True)
    with open(log_path, "w", encoding="utf-8") as log_fh:
        proc = subprocess.Popen(
            [
                sys.executable,
                "main.py",
                "--listen",
                "127.0.0.1",
                "--port",
                str(remote_port),
                "--enable-manager",
                "--dont-print-server",
            ],
            cwd=str(comfy_root),
            stdin=subprocess.DEVNULL,
            stdout=log_fh,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )

    deadline = time.time() + 120.0
    while time.time() < deadline:
        rc = proc.poll()
        if rc is not None:
            print(f"ERROR: ComfyUI exited early with code {rc}. Last 60 lines of {log_path}:", file=sys.stderr)
            if log_path.exists():
                lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
                print("\n".join(lines[-60:]), file=sys.stderr)
            return 1
        try:
            stats = check_stats(remote_port)
            if stats is not None:
                print(f"COMFYUI_READY on 127.0.0.1:{remote_port} (pid={proc.pid})", flush=True)
                print("GPU / Devices:", json.dumps(stats.get("devices", []), ensure_ascii=False), flush=True)
                if log_path.exists():
                    lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
                    summary = [
                        ln
                        for ln in lines
                        if "Import times" in ln or "seconds" in ln or "IMPORT FAILED" in ln or "Error" in ln
                    ]
                    if summary:
                        print("Startup log highlights:\n" + "\n".join(summary[-25:]), flush=True)
                return 0
        except (OSError, ValueError):
            pass
        time.sleep(1.5)

    print(f"ERROR: Timed out waiting for ComfyUI on port {remote_port}. Last 60 lines of {log_path}:", file=sys.stderr)
    if log_path.exists():
        lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
        print("\n".join(lines[-60:]), file=sys.stderr)
    return 1


if __name__ == "__main__":
    rc = main()
    if rc != 0:
        sys.exit(rc)
