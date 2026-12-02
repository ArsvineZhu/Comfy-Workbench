"""Run SDXL LoCon/LoRA training on Colab VM with VRAM handoff, resume, and Drive sync."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

VENV_DIR = pathlib.Path("/content/lora_train_venv")
SD_SCRIPTS_DIR = pathlib.Path("/content/sd-scripts")
TOOLCHAIN_SRC = pathlib.Path(__file__).resolve().parents[3]
MIN_FREE_VRAM_MIB = 18000


def _vram_free_mib() -> int:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
            text=True,
        ).strip()
        return max((int(line.strip()) for line in out.splitlines() if line.strip()), default=0)
    except (OSError, ValueError, subprocess.SubprocessError):
        return 0


def _find_comfy_process() -> tuple[int, list[str], str] | None:
    proc_root = pathlib.Path("/proc")
    if not proc_root.is_dir():
        return None
    for entry in proc_root.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            raw_cmd = (entry / "cmdline").read_bytes()
            if not raw_cmd:
                continue
            args = [part.decode("utf-8", errors="replace") for part in raw_cmd.split(b"\x00") if part]
            if any("ComfyUI/main.py" in a or (a.endswith("/main.py") and "ComfyUI" in "".join(args)) for a in args):
                cwd = os.readlink(entry / "cwd")
                return int(entry.name), args, cwd
        except OSError:
            continue
    return None


def _ensure_vram_handoff() -> tuple[list[str], str] | None:
    free_mib = _vram_free_mib()
    if free_mib >= MIN_FREE_VRAM_MIB:
        return None

    try:
        with urllib.request.urlopen("http://127.0.0.1:8188/queue", timeout=2.0) as resp:
            queue_data = json.loads(resp.read())
        running = queue_data.get("queue_running", [])
        if running:
            raise RuntimeError("ComfyUI is currently executing generation jobs; wait for completion before training.")
    except urllib.error.URLError:
        pass

    try:
        req = urllib.request.Request(
            "http://127.0.0.1:8188/free",
            data=json.dumps({"unload_models": True, "free_memory": True}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5.0):
            pass
        time.sleep(2.0)
    except (OSError, urllib.error.URLError):
        pass

    if _vram_free_mib() >= MIN_FREE_VRAM_MIB:
        return None

    comfy_proc = _find_comfy_process()
    if comfy_proc is None:
        return None
    pid, saved_args, saved_cwd = comfy_proc
    print(f"[run_train] Freeing GPU VRAM from ComfyUI (pid={pid}, free={_vram_free_mib()} MiB)...", flush=True)
    os.kill(pid, signal.SIGTERM)
    deadline = time.monotonic() + 8.0
    while time.monotonic() < deadline:
        if not pathlib.Path(f"/proc/{pid}").exists():
            break
        time.sleep(0.3)
    if pathlib.Path(f"/proc/{pid}").exists():
        os.kill(pid, signal.SIGKILL)
        time.sleep(1.0)
    for _ in range(15):
        if _vram_free_mib() >= MIN_FREE_VRAM_MIB:
            break
        time.sleep(1.0)
    print(f"[run_train] VRAM ready: {_vram_free_mib()} MiB free", flush=True)
    return saved_args, saved_cwd


def _restore_comfy(saved: tuple[list[str], str] | None) -> None:
    if saved is None or _find_comfy_process() is not None:
        return
    args, cwd = saved
    log_path = pathlib.Path("/content/comfyui.log")
    print("[run_train] Restoring ComfyUI process...", flush=True)
    with log_path.open("ab") as fh:
        subprocess.Popen(
            args,
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            stdout=fh,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )


def _sync_tree(src_dir: pathlib.Path, dst_dir: pathlib.Path) -> None:
    if not src_dir.is_dir():
        return
    dst_dir.mkdir(parents=True, exist_ok=True)
    for item in src_dir.rglob("*"):
        if item.is_dir():
            (dst_dir / item.relative_to(src_dir)).mkdir(parents=True, exist_ok=True)
            continue
        if not item.is_file():
            continue
        target = dst_dir / item.relative_to(src_dir)
        target.parent.mkdir(parents=True, exist_ok=True)
        if (
            not target.exists()
            or target.stat().st_size != item.stat().st_size
            or item.stat().st_mtime > target.stat().st_mtime
        ):
            shutil.copy2(item, target)


def _sync_outputs(local_out: pathlib.Path, drive_out: pathlib.Path) -> None:
    if not local_out.is_dir():
        return
    for folder in ("checkpoints", "logs", "state"):
        _sync_tree(local_out / folder, drive_out / folder)


def _download_model(url: str, dest: pathlib.Path, expected_sha256: str | None) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(f"{dest.name}.part")
    headers: dict[str, str] = {"User-Agent": "comfy-studio/0.3"}
    token = os.environ.get("HF_TOKEN", "").strip()
    if token and urllib.parse.urlsplit(url).hostname in {"huggingface.co", "hf-mirror.com"}:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers)
    digest = hashlib.sha256()
    print(f"[run_train] Downloading base model {dest.name}...", flush=True)
    with urllib.request.urlopen(req, timeout=120.0) as resp, part.open("wb") as fh:
        while chunk := resp.read(1024 * 1024):
            fh.write(chunk)
            digest.update(chunk)
    if expected_sha256 and digest.hexdigest().lower() != expected_sha256.strip().lower():
        part.unlink(missing_ok=True)
        raise RuntimeError(f"SHA256 mismatch for downloaded base model {dest.name}")
    os.replace(part, dest)


def resolve_model(
    drive_root: pathlib.Path,
    model_name: str,
    model_url: str | None = None,
    model_sha256: str | None = None,
) -> pathlib.Path:
    nvme_dir = pathlib.Path("/content/models_nvme/checkpoints")
    drive_dir = drive_root / "models" / "checkpoints"
    for root in (nvme_dir, drive_dir):
        cand = root / model_name
        if cand.is_file():
            return cand
    if model_url:
        drive_target = drive_dir / model_name
        _download_model(model_url, drive_target, model_sha256)
        nvme_dir.mkdir(parents=True, exist_ok=True)
        nvme_target = nvme_dir / model_name
        shutil.copy2(drive_target, nvme_target)
        return nvme_target
    raise FileNotFoundError(f"Base checkpoint '{model_name}' not found under {nvme_dir} or {drive_dir}")


def find_latest_resume_state(checkpoints_dir: pathlib.Path, state_dir: pathlib.Path) -> pathlib.Path | None:
    candidates: list[pathlib.Path] = []
    if checkpoints_dir.is_dir():
        candidates.extend(p for p in checkpoints_dir.iterdir() if p.is_dir() and p.name.endswith("-state"))
    if state_dir.is_dir():
        candidates.extend(p for p in state_dir.iterdir() if p.is_dir())
    if not candidates:
        return None
    return max(candidates, key=lambda p: p.stat().st_mtime)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--project-dir", required=True, type=pathlib.Path)
    parser.add_argument("--drive-root", required=True, type=pathlib.Path)
    parser.add_argument("--preset", default=None)
    parser.add_argument("--target-steps", type=int, default=None)
    parser.add_argument("--max-train-steps", type=int, default=None)
    parser.add_argument("--model-url", default=None)
    parser.add_argument("--model-sha256", default=None)
    parser.add_argument("--resume", action="store_true")
    args = parser.parse_args()

    sys.path.insert(0, str(TOOLCHAIN_SRC))
    from comfy_studio.lora.project import ProjectPaths, load_project_config
    from comfy_studio.lora.train_builder import build_train_plan

    proj_dir = args.project_dir.resolve()
    paths = ProjectPaths(proj_dir)
    cfg = load_project_config(proj_dir)
    model_path = resolve_model(args.drive_root.resolve(), cfg.base_model, args.model_url, args.model_sha256)
    saved_comfy = _ensure_vram_handoff()

    work_root = pathlib.Path("/content/lora_work") / proj_dir.name
    local_subset = work_root / "dataset" / "1_style"
    local_out = work_root / "output"
    local_ckpts = local_out / "checkpoints"
    local_logs = local_out / "logs"
    for d in (local_ckpts, local_logs, local_out / "state"):
        d.mkdir(parents=True, exist_ok=True)

    print(f"[run_train] Copying dataset {paths.dataset_subset_dir} -> {local_subset}", flush=True)
    if local_subset.exists():
        shutil.rmtree(local_subset)
    shutil.copytree(paths.dataset_subset_dir, local_subset)

    plan = build_train_plan(
        proj_dir,
        preset=args.preset,
        target_steps=args.target_steps,
        max_train_steps_override=args.max_train_steps,
        base_model_path=str(model_path),
        runtime_subset_dir=str(local_subset),
        runtime_output_dir=str(local_ckpts),
        runtime_logging_dir=str(local_logs),
        out_config_dir=local_out,
    )
    paths.output_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(plan.train_config_path, paths.output_dir / "train_config.toml")
    shutil.copy2(plan.dataset_config_path, paths.output_dir / "dataset.toml")

    cmd = [
        str(VENV_DIR / "bin" / "accelerate"),
        "launch",
        "--num_cpu_threads_per_process",
        "2",
        str(SD_SCRIPTS_DIR / "sdxl_train_network.py"),
        "--config_file",
        str(plan.train_config_path),
    ]
    if args.resume:
        latest_state = find_latest_resume_state(paths.checkpoints_dir, paths.state_dir)
        if latest_state is not None:
            local_resume = work_root / "resume_state" / latest_state.name
            if local_resume.exists():
                shutil.rmtree(local_resume)
            shutil.copytree(latest_state, local_resume)
            cmd.extend(["--resume", str(local_resume)])

    stop_sync = threading.Event()
    syncer = threading.Thread(
        target=lambda: _sync_loop(stop_sync, local_out, paths.output_dir),
        daemon=True,
    )
    syncer.start()
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    proc = subprocess.Popen(cmd, env=env)

    def _forward_sigterm(_signum: int, _frame: object) -> None:
        if proc.poll() is None:
            proc.terminate()

    signal.signal(signal.SIGTERM, _forward_sigterm)
    try:
        print("+", " ".join(cmd), flush=True)
        rc = proc.wait()
        if rc != 0:
            raise SystemExit(rc)
    finally:
        stop_sync.set()
        syncer.join(timeout=10.0)
        _sync_outputs(local_out, paths.output_dir)
        print("LORA_TRAIN_SYNCED", paths.output_dir, flush=True)
        _restore_comfy(saved_comfy)


def _sync_loop(stop_sync: threading.Event, local_out: pathlib.Path, drive_out: pathlib.Path) -> None:
    while not stop_sync.wait(60.0):
        _sync_outputs(local_out, drive_out)


if __name__ == "__main__":
    main()
