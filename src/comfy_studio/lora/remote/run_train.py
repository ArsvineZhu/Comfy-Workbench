"""Run SDXL LoCon/LoRA training on Colab VM with VRAM handoff, resume, and Drive sync."""

from __future__ import annotations

import argparse
import hashlib
import importlib
import json
import os
import pathlib
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from typing import Protocol, cast


class _TorchModule(Protocol):
    def load(self, f: pathlib.Path, *, map_location: str, weights_only: bool) -> object: ...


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


def _copy_if_newer(item: pathlib.Path, target: pathlib.Path) -> None:
    src_st = item.stat()
    dst_st = target.stat() if target.exists() else None
    if dst_st is None or dst_st.st_size != src_st.st_size or src_st.st_mtime > dst_st.st_mtime:
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(item, target)


def _sync_tree(src_dir: pathlib.Path, dst_dir: pathlib.Path) -> None:
    if not src_dir.is_dir():
        return
    dst_dir.mkdir(parents=True, exist_ok=True)
    for item in src_dir.rglob("*"):
        if item.is_dir():
            (dst_dir / item.relative_to(src_dir)).mkdir(parents=True, exist_ok=True)
        elif item.is_file():
            _copy_if_newer(item, dst_dir / item.relative_to(src_dir))


def _sync_outputs(local_out: pathlib.Path, drive_out: pathlib.Path) -> None:
    if not local_out.is_dir():
        return
    for folder in ("checkpoints", "logs", "state"):
        _sync_tree(local_out / folder, drive_out / folder)


def sync_latent_caches(local_subset: pathlib.Path, drive_subset: pathlib.Path) -> None:
    if not (local_subset.is_dir() and drive_subset.is_dir()):
        return
    for item in local_subset.glob("*.npz"):
        if item.is_file():
            _copy_if_newer(item, drive_subset / item.name)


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


def _is_complete_state(state_dir: pathlib.Path) -> bool:
    return all((state_dir / name).is_file() for name in ("model.safetensors", "optimizer.bin", "scheduler.bin"))


def _read_scheduler_step(scheduler_path: pathlib.Path) -> int:
    if not scheduler_path.is_file():
        return 0
    try:
        torch_mod = cast(_TorchModule, importlib.import_module("torch"))
        data = torch_mod.load(scheduler_path, map_location="cpu", weights_only=False)
    except (ImportError, OSError, RuntimeError, ValueError):
        return 0
    if isinstance(data, dict):
        raw_epoch = cast(dict[object, object], data).get("last_epoch", 0)
        if isinstance(raw_epoch, int) and not isinstance(raw_epoch, bool):
            return max(0, raw_epoch)
    return 0


def read_resume_progress(state_dir: pathlib.Path, steps_per_epoch: int = 1) -> tuple[int, int]:
    match = re.search(r"-(\d+)-state$", state_dir.name)
    name_epoch = int(match.group(1)) if match else 0
    json_epoch = 0
    json_step = 0
    state_file = state_dir / "train_state.json"
    if state_file.is_file():
        try:
            raw: object = json.loads(state_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raw = None
        if isinstance(raw, dict):
            table = cast(dict[object, object], raw)
            raw_ep = table.get("current_epoch", 0)
            raw_st = table.get("current_step", 0)
            if isinstance(raw_ep, int) and not isinstance(raw_ep, bool):
                json_epoch = max(0, raw_ep)
            if isinstance(raw_st, int) and not isinstance(raw_st, bool):
                json_step = max(0, raw_st)
    sched_step = _read_scheduler_step(state_dir / "scheduler.bin")
    recorded_epoch = max(json_epoch, name_epoch)
    completed_step = max(sched_step, json_step, recorded_epoch * steps_per_epoch)
    step_epoch = completed_step // steps_per_epoch if steps_per_epoch > 0 else 0
    completed_epoch = recorded_epoch if recorded_epoch > 0 else step_epoch
    return completed_epoch, completed_step


def find_latest_resume_state(
    checkpoints_dir: pathlib.Path,
    state_dir: pathlib.Path,
    steps_per_epoch: int = 1,
) -> pathlib.Path | None:
    candidates: list[pathlib.Path] = []
    if checkpoints_dir.is_dir():
        candidates.extend(p for p in checkpoints_dir.iterdir() if p.is_dir() and p.name.endswith("-state"))
    if state_dir.is_dir():
        candidates.extend(p for p in state_dir.iterdir() if p.is_dir())
    if not candidates:
        return None
    pool = [p for p in candidates if _is_complete_state(p)] or candidates
    return max(pool, key=lambda p: (*read_resume_progress(p, steps_per_epoch), p.stat().st_mtime))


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
    from comfy_studio.lora.project import ProjectPaths, load_project_config, persist_project_target_steps
    from comfy_studio.lora.train_builder import build_train_plan, clear_resume_states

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

    if args.target_steps is not None:
        persist_project_target_steps(paths.root, args.target_steps)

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

    train_cfg = tomllib.loads(plan.train_config_path.read_text(encoding="utf-8"))
    train_sec = cast(dict[str, object], train_cfg.get("training_arguments", {}))
    mixed_prec = str(train_sec.get("mixed_precision", "bf16")).strip() or "bf16"

    cmd = [
        str(VENV_DIR / "bin" / "accelerate"),
        "launch",
        "--num_cpu_threads_per_process",
        "2",
        "--mixed_precision",
        mixed_prec,
        str(SD_SCRIPTS_DIR / "sdxl_train_network.py"),
        "--config_file",
        str(plan.train_config_path),
    ]
    if args.resume:
        latest_state = find_latest_resume_state(paths.checkpoints_dir, paths.state_dir, plan.steps_per_epoch)
        if latest_state is not None:
            completed_epoch, completed_step = read_resume_progress(latest_state, plan.steps_per_epoch)
            if completed_epoch >= plan.max_train_epochs:
                msg = f"[run_train] Already completed {completed_epoch}/{plan.max_train_epochs} in {latest_state.name}."
                print(msg, flush=True)
                raise SystemExit(2)
            local_resume = work_root / "resume_state" / latest_state.name
            if local_resume.exists():
                shutil.rmtree(local_resume)
            shutil.copytree(latest_state, local_resume)
            state_payload = {"current_epoch": completed_epoch, "current_step": completed_step}
            (local_resume / "train_state.json").write_text(json.dumps(state_payload), encoding="utf-8")
            print(
                f"[run_train] Resuming {latest_state.name}: epoch {completed_epoch}/{plan.max_train_epochs}"
                f" (step {completed_step}/{plan.total_steps}) -> epoch {completed_epoch + 1}",
                flush=True,
            )
            cmd.extend(["--resume", str(local_resume), "--initial_epoch", str(completed_epoch + 1)])
    elif clear_resume_states(paths.checkpoints_dir, paths.state_dir):
        print("[run_train] Cleared stale checkpoints/*-state directories for fresh run.", flush=True)

    def _sync_all() -> None:
        _sync_outputs(local_out, paths.output_dir)
        sync_latent_caches(local_subset, paths.dataset_subset_dir)

    def _sync_worker() -> None:
        while not stop_sync.wait(60.0):
            _sync_all()

    stop_sync = threading.Event()
    syncer = threading.Thread(target=_sync_worker, daemon=True)
    syncer.start()
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env.setdefault("TRITON_DEFAULT_FP_FUSION", "0")
    env.setdefault("TF_CPP_MIN_LOG_LEVEL", "3")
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
        _sync_all()
        print("LORA_TRAIN_SYNCED", paths.output_dir, flush=True)
        _restore_comfy(saved_comfy)


if __name__ == "__main__":
    main()
