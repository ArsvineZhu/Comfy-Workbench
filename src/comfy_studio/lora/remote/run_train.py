"""Run SDXL LoCon/LoRA training on Colab VM and mirror outputs continuously to Drive."""

from __future__ import annotations

import argparse
import os
import pathlib
import shutil
import subprocess
import sys
import threading

VENV_DIR = pathlib.Path("/content/lora_train_venv")
SD_SCRIPTS_DIR = pathlib.Path("/content/sd-scripts")
TOOLCHAIN_SRC = pathlib.Path(__file__).resolve().parents[3]


def _sync_outputs(local_out: pathlib.Path, drive_out: pathlib.Path) -> None:
    if not local_out.is_dir():
        return
    for folder in ("checkpoints", "logs", "state"):
        src_dir = local_out / folder
        if not src_dir.is_dir():
            continue
        dst_dir = drive_out / folder
        dst_dir.mkdir(parents=True, exist_ok=True)
        for item in src_dir.rglob("*"):
            if not item.is_file():
                continue
            rel = item.relative_to(src_dir)
            target = dst_dir / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            if (
                not target.exists()
                or target.stat().st_size != item.stat().st_size
                or item.stat().st_mtime > target.stat().st_mtime
            ):
                shutil.copy2(item, target)


def _resolve_model(drive_root: pathlib.Path, model_name: str) -> pathlib.Path:
    for root in (pathlib.Path("/content/models_nvme/checkpoints"), drive_root / "models" / "checkpoints"):
        cand = root / model_name
        if cand.is_file():
            return cand
    raise FileNotFoundError(f"Base checkpoint '{model_name}' not found under /content/models_nvme/checkpoints or Drive")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--project-dir", required=True, type=pathlib.Path)
    parser.add_argument("--drive-root", required=True, type=pathlib.Path)
    parser.add_argument("--preset", default=None)
    parser.add_argument("--target-steps", type=int, default=None)
    parser.add_argument("--resume", action="store_true")
    args = parser.parse_args()

    sys.path.insert(0, str(TOOLCHAIN_SRC))
    from comfy_studio.lora.project import ProjectPaths, load_project_config
    from comfy_studio.lora.train_builder import build_train_plan

    proj_dir = args.project_dir.resolve()
    paths = ProjectPaths(proj_dir)
    cfg = load_project_config(proj_dir)
    model_path = _resolve_model(args.drive_root.resolve(), cfg.base_model)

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
        base_model_path=str(model_path),
        runtime_subset_dir=str(local_subset),
        runtime_output_dir=str(local_ckpts),
        runtime_logging_dir=str(local_logs),
        out_config_dir=local_out,
    )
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
    if args.resume and (paths.state_dir).is_dir():
        states = sorted((p for p in paths.state_dir.iterdir() if p.is_dir()), key=lambda p: p.stat().st_mtime)
        if states:
            cmd.extend(["--resume", str(states[-1])])

    stop_sync = threading.Event()

    def _bg_sync() -> None:
        while not stop_sync.wait(60.0):
            _sync_outputs(local_out, paths.output_dir)

    syncer = threading.Thread(target=_bg_sync, daemon=True)
    syncer.start()
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    try:
        print("+", " ".join(cmd), flush=True)
        res = subprocess.run(cmd, env=env, check=False)
        if res.returncode != 0:
            raise SystemExit(res.returncode)
    finally:
        stop_sync.set()
        syncer.join(timeout=10.0)
        _sync_outputs(local_out, paths.output_dir)
        print("LORA_TRAIN_SYNCED", paths.output_dir, flush=True)


if __name__ == "__main__":
    main()
