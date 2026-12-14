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

_fcntl = None if sys.platform == "win32" else __import__("fcntl")

_CFG_B64 = ""
# __INJECT_CFG__

_GOOGLE_AGENT_UA = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"


def _load_cfg() -> dict[str, object]:
    if not _CFG_B64:
        raise RuntimeError("Missing injected _CFG_B64")
    if not isinstance(decoded := json.loads(base64.b64decode(_CFG_B64).decode("utf-8")), dict):
        raise TypeError("Expected mapping payload")
    return {str(k): v for k, v in cast("dict[object, object]", decoded).items()}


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
    if not (status_path := work_dir / ".nvme_stage_status.json").is_file():
        return None
    try:
        if not isinstance(raw := json.loads(status_path.read_text(encoding="utf-8")), dict):
            return None
        st = cast("dict[object, object]", raw)
        ready, total = int(cast("int", st.get("bytes_ready", 0))), int(cast("int", st.get("bytes_total", 0)))
        pct = int(ready * 100 / total) if total > 0 else 100
        return (
            f"[stager] state={st.get('state')} profile={st.get('profile')} "
            f"{ready / (1024**3):.2f}/{total / (1024**3):.2f} GiB ({pct}%) "
            f"| hf={st.get('promoted_hf', 0)} drive={st.get('promoted_drive', 0)} cached={st.get('cached_files', 0)}"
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
    cfg: dict[str, object], drive_root: pathlib.Path, nvme_models_dir: pathlib.Path
) -> pathlib.Path:
    work_dir = nvme_models_dir.parent
    work_dir.mkdir(parents=True, exist_ok=True)
    if isinstance(tuning_raw := cfg.get("tuning"), dict):
        tmp_t = work_dir / f".workbench_tuning.json.tmp.{os.getpid()}"
        tmp_t.write_text(
            json.dumps({str(k): v for k, v in cast("dict[object, object]", tuning_raw).items()}, ensure_ascii=False),
            encoding="utf-8",
        )
        os.replace(tmp_t, work_dir / "workbench_tuning.json")
    stager_py, cfg_json, stager_script = (
        work_dir / "_nvme_stager.py",
        work_dir / "_nvme_stager_cfg.json",
        str(cfg.get("stager_script", "")),
    )
    if _is_stager_active(work_dir / ".nvme_stager.lock"):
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
            **({"tuning": tuning_raw} if isinstance(tuning_raw, dict) else {}),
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
            and isinstance(raw_bytes := resp.read(), bytes | bytearray)
            and isinstance(decoded := json.loads(bytes(raw_bytes).decode("utf-8")), dict)
        ):
            return {str(k): v for k, v in cast("dict[object, object]", decoded).items()}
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
    log_path, remote_port = comfy_root.parent / "comfyui.log", _port(cfg["remote_port"])
    startup_timeout_s = float(cast("int | float", cfg.get("startup_timeout_s", 120.0)))
    if not drive_root.exists():
        print(f"Google Drive not mounted at {drive_root} — run colab drivemount first", file=sys.stderr)
        return 1
    if not (comfy_root / "main.py").exists():
        print(f"ComfyUI not found at {comfy_root} — run setup first", file=sys.stderr)
        return 1

    local_cfg, drive_cfg = comfy_root / "models/configs", drive_root / "models/configs"
    if local_cfg.is_dir() and not (comfy_root / "models").is_symlink() and not drive_cfg.exists():
        shutil.copytree(local_cfg, drive_cfg)

    link_dir(_ensure_models_and_stager(cfg, drive_root, nvme_models_dir), comfy_root / "models")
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
