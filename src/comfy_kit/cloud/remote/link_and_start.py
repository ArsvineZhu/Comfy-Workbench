"""Remote script: stage models to local NVMe, symlink Drive assets, and start ComfyUI detached."""

import base64
import json
import os
import pathlib
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import cast

_CFG_B64 = ""
# __INJECT_CFG__

MIN_FREE_BYTES_FOR_NVME = 25 * (1024**3)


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


def _copy_one_model(src: pathlib.Path, dst: pathlib.Path, rel: pathlib.Path) -> tuple[str, int, bool]:
    src_size = src.stat().st_size
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists() and dst.stat().st_size == src_size:
        return (rel.as_posix(), src_size, False)
    part = dst.with_name(dst.name + ".part")
    if part.exists():
        part.unlink()
    try:
        shutil.copyfile(src, part)
        os.replace(part, dst)
    except BaseException:
        if part.exists():
            part.unlink()
        raise
    return (rel.as_posix(), src_size, True)


def stage_models_to_nvme(drive_models: pathlib.Path, nvme_models: pathlib.Path) -> pathlib.Path:
    nvme_models.parent.mkdir(parents=True, exist_ok=True)
    free_bytes = shutil.disk_usage(nvme_models.parent).free
    if free_bytes < MIN_FREE_BYTES_FOR_NVME:
        free_gib = free_bytes / (1024**3)
        print(
            f"[WARN] {nvme_models.parent} free space {free_gib:.2f} GiB < 25 GiB; using Drive FUSE symlink.", flush=True
        )
        return drive_models

    t0 = time.time()
    nvme_models.mkdir(parents=True, exist_ok=True)
    tasks: list[tuple[pathlib.Path, pathlib.Path, pathlib.Path]] = []
    for cur, _dirs, files in os.walk(drive_models):
        cur_p = pathlib.Path(cur)
        rel_dir = cur_p.relative_to(drive_models)
        (nvme_models / rel_dir).mkdir(parents=True, exist_ok=True)
        for fn in files:
            if fn.startswith("put_") or fn.endswith(".part"):
                continue
            src = cur_p / fn
            rel = rel_dir / fn
            tasks.append((src, nvme_models / rel, rel))

    print(f"Staging {len(tasks)} model files from Drive to local NVMe ({nvme_models})...", flush=True)
    copied_bytes = 0
    skipped_count = 0
    copied_count = 0
    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = [pool.submit(_copy_one_model, s, d, r) for s, d, r in tasks]
        for fut in as_completed(futures):
            rel_str, sz, did_copy = fut.result()
            if did_copy:
                copied_bytes += sz
                copied_count += 1
                print(f"  [NVME] {rel_str} ({sz / (1024**2):.2f} MB)", flush=True)
            else:
                skipped_count += 1

    elapsed = time.time() - t0
    print(
        f"NVMe model sync done: copied={copied_count} ({copied_bytes / (1024**3):.2f} GiB), "
        f"cached={skipped_count}, elapsed={elapsed:.1f}s",
        flush=True,
    )
    return nvme_models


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
        except (OSError, urllib.error.URLError, TimeoutError, json.JSONDecodeError):
            break


def main() -> int:
    cfg = _load_cfg()
    drive_root = pathlib.Path(_as_str(cfg["drive_root"], "drive_root"))
    comfy_root = pathlib.Path(_as_str(cfg["remote_comfy_root"], "remote_comfy_root"))
    nvme_models_dir = pathlib.Path(_as_str(cfg["remote_nvme_models"], "remote_nvme_models"))
    log_path = comfy_root.parent / "comfyui.log"

    ephemeral_output = bool(cfg.get("ephemeral_output", False))
    persist_prompt_ide = bool(cfg.get("persist_prompt_ide", True))
    stage_to_nvme = bool(cfg.get("stage_models_to_nvme", True))
    remote_port = _port(cfg["remote_port"])
    restart_comfy = bool(cfg.get("restart_comfyui", False)) or os.environ.get("RESTART_COMFYUI", "0") == "1"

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

    models_target = (
        stage_models_to_nvme(drive_root / "models", nvme_models_dir) if stage_to_nvme else drive_root / "models"
    )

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
        except (OSError, urllib.error.URLError, TimeoutError, json.JSONDecodeError):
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
        except (urllib.error.URLError, OSError, TimeoutError):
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
