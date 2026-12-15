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
import threading
import tomllib
import urllib.parse
import urllib.request
from typing import Protocol, cast

from .runtime_probe import (
    ensure_vram_handoff,
    load_remote_tuning,
    probe_venv_torch,
    query_gpu_info,
    resolve_tuning_int,
    restore_comfy,
    vram_tier,
)


class _TorchModule(Protocol):
    def load(self, f: pathlib.Path, *, map_location: str, weights_only: bool) -> object: ...


VENV_DIR = pathlib.Path("/content/lora_train_venv")
SD_SCRIPTS_DIR = pathlib.Path("/content/sd-scripts")
_GOOGLE_AGENT_UA = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"
_IMAGE_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".bmp", ".avif"})


def _copy_if_newer(item: pathlib.Path, target: pathlib.Path) -> None:
    src_st = item.stat()
    dst_st = target.stat() if target.exists() else None
    if dst_st is None or dst_st.st_size != src_st.st_size or src_st.st_mtime > dst_st.st_mtime:
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(item, target)


def _sync_outputs(local_out: pathlib.Path, drive_out: pathlib.Path) -> None:
    if not local_out.is_dir():
        return
    for folder in ("checkpoints", "logs", "state"):
        src_dir = local_out / folder
        dst_dir = drive_out / folder
        if not src_dir.is_dir():
            continue
        dst_dir.mkdir(parents=True, exist_ok=True)
        for item in src_dir.rglob("*"):
            if item.is_dir():
                (dst_dir / item.relative_to(src_dir)).mkdir(parents=True, exist_ok=True)
            elif item.is_file():
                _copy_if_newer(item, dst_dir / item.relative_to(src_dir))


def sync_latent_caches(local_subset: pathlib.Path, drive_subset: pathlib.Path) -> None:
    if local_subset.is_dir() and drive_subset.is_dir():
        for item in local_subset.glob("*.npz"):
            if item.is_file():
                _copy_if_newer(item, drive_subset / item.name)


def resolve_model(
    drive_root: pathlib.Path, model_name: str, model_url: str | None = None, model_sha256: str | None = None
) -> pathlib.Path:
    clean_name = model_name.strip()
    if (
        not clean_name
        or clean_name.startswith("/")
        or "\\" in clean_name
        or any(p in {"", ".", ".."} for p in clean_name.split("/"))
    ):
        raise ValueError(f"Invalid base checkpoint name: '{model_name}'")
    nvme_dir = pathlib.Path("/content/models_nvme/checkpoints")
    drive_dir = drive_root / "models" / "checkpoints"
    for root in (nvme_dir, drive_dir):
        if (cand := root / clean_name).is_file():
            return cand
    if not model_url:
        raise FileNotFoundError(f"Base checkpoint '{clean_name}' not found under {nvme_dir} or {drive_dir}")
    drive_target = drive_dir / clean_name
    drive_target.parent.mkdir(parents=True, exist_ok=True)
    part = drive_target.with_name(f"{drive_target.name}.part")
    headers = {"User-Agent": _GOOGLE_AGENT_UA}
    parsed_url = urllib.parse.urlsplit(model_url)
    if (
        (tok := os.environ.get("HF_TOKEN", "").strip())
        and parsed_url.scheme == "https"
        and parsed_url.hostname in {"huggingface.co", "hf-mirror.com"}
    ):
        headers["Authorization"] = f"Bearer {tok}"
    digest = hashlib.sha256()
    with (
        urllib.request.urlopen(urllib.request.Request(model_url, headers=headers), timeout=120.0) as r,
        part.open("wb") as fh,
    ):
        while chunk := r.read(1024 * 1024):
            fh.write(chunk)
            digest.update(chunk)
    if model_sha256 and digest.hexdigest().lower() != model_sha256.strip().lower():
        part.unlink(missing_ok=True)
        raise RuntimeError(f"SHA256 mismatch for downloaded base model {drive_target.name}")
    os.replace(part, drive_target)
    nvme_target = nvme_dir / clean_name
    nvme_target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(drive_target, nvme_target)
    return nvme_target


def _read_scheduler_step(scheduler_path: pathlib.Path) -> int:
    if not scheduler_path.is_file():
        return 0
    try:
        data = cast("_TorchModule", importlib.import_module("torch")).load(
            scheduler_path, map_location="cpu", weights_only=False
        )
    except (ImportError, OSError, RuntimeError, ValueError):
        return 0
    raw = cast("dict[object, object]", data).get("last_epoch", 0) if isinstance(data, dict) else 0
    return max(0, raw) if isinstance(raw, int) and not isinstance(raw, bool) else 0


def read_resume_progress(state_dir: pathlib.Path, *, steps_per_epoch: int) -> tuple[int, int]:
    match = re.search(r"-(\d+)-state$", state_dir.name)
    name_epoch = int(match.group(1)) if match else 0
    json_epoch = 0
    json_step = 0
    if (state_file := state_dir / "train_state.json").is_file():
        try:
            raw: object = json.loads(state_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raw = None
        if isinstance(raw, dict):
            tbl = cast("dict[object, object]", raw)
            ep = tbl.get("current_epoch", 0)
            st = tbl.get("current_step", 0)
            json_epoch = max(0, ep) if isinstance(ep, int) and not isinstance(ep, bool) else 0
            json_step = max(0, st) if isinstance(st, int) and not isinstance(st, bool) else 0
    rec_epoch = max(json_epoch, name_epoch)
    comp_step = max(_read_scheduler_step(state_dir / "scheduler.bin"), json_step, rec_epoch * steps_per_epoch)
    return (rec_epoch if rec_epoch > 0 else (comp_step // steps_per_epoch if steps_per_epoch > 0 else 0)), comp_step


def find_latest_resume_state(
    checkpoints_dir: pathlib.Path, state_dir: pathlib.Path, *, steps_per_epoch: int
) -> pathlib.Path | None:
    ck = [
        p
        for p in (checkpoints_dir.iterdir() if checkpoints_dir.is_dir() else ())
        if p.is_dir() and p.name.endswith("-state")
    ]
    st = [p for p in (state_dir.iterdir() if state_dir.is_dir() else ()) if p.is_dir()]
    if not (cands := [*ck, *st]):
        return None
    complete = [
        p for p in cands if all((p / n).is_file() for n in ("model.safetensors", "optimizer.bin", "scheduler.bin"))
    ]
    return max(
        complete or cands, key=lambda p: (*read_resume_progress(p, steps_per_epoch=steps_per_epoch), p.stat().st_mtime)
    )


def clear_resume_states(checkpoints_dir: pathlib.Path, state_dir: pathlib.Path) -> int:
    removed = 0
    for directory, state_only in ((checkpoints_dir, True), (state_dir, False)):
        if directory.is_dir():
            for entry in directory.iterdir():
                if entry.is_dir() and (not state_only or entry.name.endswith("-state")):
                    shutil.rmtree(entry, ignore_errors=True)
                    removed += 1
    return removed


def _pos_toml_int(sec: dict[str, object], key: str) -> int | None:
    return val if isinstance(val := sec.get(key), int) and not isinstance(val, bool) and val > 0 else None


def _count_subset_images(directory: pathlib.Path) -> int:
    if not directory.is_dir():
        return 0
    return sum(1 for f in directory.iterdir() if f.is_file() and f.suffix.lower() in _IMAGE_EXTS)


def infer_steps_per_epoch_from_dataset_toml(
    train_doc: dict[str, object],
    train_cfg_path: pathlib.Path,
    proj_dir: pathlib.Path,
    drive_subset: pathlib.Path,
) -> int | None:
    ds_sec = train_doc.get("dataset_arguments")
    raw_ds_cfg: object = (
        cast("dict[str, object]", ds_sec).get("dataset_config")
        if isinstance(ds_sec, dict)
        else train_doc.get("dataset_config")
    )
    candidates: list[pathlib.Path] = []
    if isinstance(raw_ds_cfg, str) and raw_ds_cfg.strip():
        p = pathlib.Path(raw_ds_cfg.strip())
        candidates.append(p if p.is_absolute() else (train_cfg_path.parent / p))
    candidates.extend([train_cfg_path.parent / "dataset.toml", proj_dir / "dataset.toml"])
    ds_path = next((c for c in candidates if c.is_file()), None)
    if ds_path is None:
        return None
    try:
        ds_doc = tomllib.loads(ds_path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError):
        return None
    general_raw = ds_doc.get("general")
    general = (
        {str(k): v for k, v in cast("dict[object, object]", general_raw).items()}
        if isinstance(general_raw, dict)
        else {}
    )
    train_raw = train_doc.get("training_arguments")
    train_sec = (
        {str(k): v for k, v in cast("dict[object, object]", train_raw).items()}
        if isinstance(train_raw, dict)
        else train_doc
    )
    fallback_batch = _pos_toml_int(general, "batch_size") or _pos_toml_int(train_sec, "train_batch_size") or 1
    raw_datasets = ds_doc.get("datasets")
    if not isinstance(raw_datasets, list):
        return None
    total_steps = 0
    for ds_item in cast("list[object]", raw_datasets):
        if not isinstance(ds_item, dict):
            continue
        ds_tbl = {str(k): v for k, v in cast("dict[object, object]", ds_item).items()}
        batch_size = _pos_toml_int(ds_tbl, "batch_size") or fallback_batch
        raw_subsets = ds_tbl.get("subsets")
        if not isinstance(raw_subsets, list):
            continue
        ds_samples = 0
        for sub_item in cast("list[object]", raw_subsets):
            if not isinstance(sub_item, dict):
                continue
            sub_tbl = {str(k): v for k, v in cast("dict[object, object]", sub_item).items()}
            num_repeats = _pos_toml_int(sub_tbl, "num_repeats") or 1
            raw_img_dir = str(sub_tbl.get("image_dir") or "").strip()
            img_count = 0
            if raw_img_dir:
                cand_dir = pathlib.Path(raw_img_dir)
                if not cand_dir.is_absolute():
                    cand_dir = ds_path.parent / cand_dir
                img_count = _count_subset_images(cand_dir)
            if img_count == 0:
                img_count = _count_subset_images(drive_subset)
            ds_samples += num_repeats * img_count
        if ds_samples > 0:
            total_steps += max(1, ds_samples // batch_size)
    return total_steps if total_steps > 0 else None


def _parse_train_args() -> argparse.Namespace:
    p = argparse.ArgumentParser()
    for f in ("--project-dir", "--drive-root", "--train-config"):
        p.add_argument(f, required=True, type=pathlib.Path)
    for f in ("--work-dir", "--tuning-config"):
        p.add_argument(f, type=pathlib.Path)
    for f in (
        "--min-free-vram-mib",
        "--high-vram-mib",
        "--ultra-vram-mib",
        "--steps-per-epoch",
        "--max-train-epochs",
        "--total-steps",
    ):
        p.add_argument(f, type=int)
    for f in ("--base-model", "--model-url", "--model-sha256"):
        p.add_argument(f, required=(f == "--base-model"))
    p.add_argument("--sync-interval-s", type=float)
    p.add_argument("--resume", action="store_true")
    return p.parse_args()


def _resolve_resume_target(
    args: argparse.Namespace,
    train_doc: dict[str, object],
    train_sec: dict[str, object],
    train_cfg_path: pathlib.Path,
    proj_dir: pathlib.Path,
    drive_subset: pathlib.Path,
    drive_ckpts: pathlib.Path,
    drive_state: pathlib.Path,
) -> tuple[pathlib.Path, int, int, int, int] | None:
    if not args.resume:
        return None
    steps_ep = args.steps_per_epoch
    if not steps_ep or steps_ep <= 0:
        steps_ep = infer_steps_per_epoch_from_dataset_toml(train_doc, train_cfg_path, proj_dir, drive_subset)
    max_ep = args.max_train_epochs or _pos_toml_int(train_sec, "max_train_epochs")
    tot_st = args.total_steps or _pos_toml_int(train_sec, "max_train_steps")
    if steps_ep and steps_ep > 0:
        if max_ep is not None and tot_st is None:
            tot_st = max_ep * steps_ep
        elif tot_st is not None and max_ep is None:
            max_ep = max(1, (tot_st + steps_ep - 1) // steps_ep)
    if not steps_ep or steps_ep <= 0 or max_ep is None or tot_st is None:
        raise ValueError("--steps-per-epoch, --max-train-epochs, and --total-steps are required for --resume.")
    if (latest := find_latest_resume_state(drive_ckpts, drive_state, steps_per_epoch=steps_ep)) is None:
        return None
    c_ep, c_st = read_resume_progress(latest, steps_per_epoch=steps_ep)
    if c_st >= tot_st or c_ep >= max_ep:
        print(
            f"[run_train] Already completed step {c_st}/{tot_st} (epoch {c_ep}/{max_ep}) in {latest.name}.",
            flush=True,
        )
        raise SystemExit(2)
    return (latest, c_ep, c_st, max_ep, tot_st)


def main() -> None:
    args = _parse_train_args()
    tuning = load_remote_tuning(args.tuning_config)
    min_free_vram_mib = resolve_tuning_int(
        tuning, "min_free_vram_mib", "minFreeVramMib", explicit=args.min_free_vram_mib
    )
    high_vram = args.high_vram_mib or int(
        cast("int", tuning.get("high_vram_mib") or tuning.get("highVramMib") or 21000)
    )
    ultra_vram = args.ultra_vram_mib or int(
        cast("int", tuning.get("ultra_vram_mib") or tuning.get("ultraVramMib") or 70000)
    )
    sync_s = float(
        args.sync_interval_s
        or cast("int | float", tuning.get("sync_interval_s") or tuning.get("syncIntervalS") or 60.0)
    )
    proj_dir = args.project_dir.resolve()
    train_cfg_path = args.train_config.resolve()
    drive_subset = proj_dir / "02_dataset" / "1_subject"
    drive_out = proj_dir / "04_output"
    drive_ckpts = drive_out / "checkpoints"
    drive_state = drive_out / "state"
    train_doc = {str(k): v for k, v in tomllib.loads(train_cfg_path.read_text(encoding="utf-8")).items()}
    raw_train_sec = train_doc.get("training_arguments")
    train_sec = (
        {str(k): v for k, v in cast("dict[object, object]", raw_train_sec).items()}
        if isinstance(raw_train_sec, dict)
        else train_doc
    )
    mixed_prec = str(train_sec.get("mixed_precision", "bf16")).strip() or "bf16"
    model_path = resolve_model(args.drive_root.resolve(), args.base_model, args.model_url, args.model_sha256)
    saved_comfy = ensure_vram_handoff(min_free_vram_mib=min_free_vram_mib)
    try:
        gpu_name, gpu_mib = query_gpu_info()
        tier = vram_tier(gpu_mib or None, high_vram_mib=high_vram, ultra_vram_mib=ultra_vram)
        pt = probe_venv_torch(VENV_DIR / "bin/python")
        print(
            f"[run_train] Runtime: gpu={gpu_name!r} vram_mib={gpu_mib} tier={tier} model={model_path} {pt}", flush=True
        )
        resume_target = _resolve_resume_target(
            args, train_doc, train_sec, train_cfg_path, proj_dir, drive_subset, drive_ckpts, drive_state
        )
        work_root = (args.work_dir or pathlib.Path("/content/lora_work")) / proj_dir.name
        local_subset = work_root / "dataset" / "1_subject"
        local_out = work_root / "output"
        for sub in ("checkpoints", "logs", "state"):
            (local_out / sub).mkdir(parents=True, exist_ok=True)
        if local_subset.exists():
            shutil.rmtree(local_subset)
        shutil.copytree(drive_subset, local_subset)
        if train_cfg_path != (local_cfg := (local_out / "train_config.toml").resolve()):
            shutil.copy2(train_cfg_path, local_cfg)
        cmd = [
            str(VENV_DIR / "bin/accelerate"),
            "launch",
            "--num_cpu_threads_per_process",
            "2",
            "--mixed_precision",
            mixed_prec,
            str(SD_SCRIPTS_DIR / "sdxl_train_network.py"),
            "--config_file",
            str(train_cfg_path),
            "--pretrained_model_name_or_path",
            str(model_path),
        ]
        if resume_target is not None:
            latest, c_ep, c_st, max_ep, tot_st = resume_target
            if (local_res := work_root / "resume_state" / latest.name).exists():
                shutil.rmtree(local_res)
            shutil.copytree(latest, local_res)
            (local_res / "train_state.json").write_text(
                json.dumps({"current_epoch": c_ep, "current_step": c_st}), encoding="utf-8"
            )
            print(
                f"[run_train] Resuming {latest.name}: epoch {c_ep}/{max_ep} (step {c_st}/{tot_st}) -> epoch {c_ep + 1}",
                flush=True,
            )
            cmd.extend(["--resume", str(local_res), "--initial_epoch", str(c_ep + 1)])
        elif not args.resume and clear_resume_states(drive_ckpts, drive_state):
            print("[run_train] Cleared stale checkpoints/*-state directories for fresh run.", flush=True)

        def _sync_all() -> None:
            _sync_outputs(local_out, drive_out)
            sync_latent_caches(local_subset, drive_subset)

        stop_sync = threading.Event()
        syncer = threading.Thread(
            target=lambda: [None for _ in iter(lambda: stop_sync.wait(sync_s), True) if _sync_all() is None],
            daemon=True,
        )
        syncer.start()
        env = {
            "TRITON_DEFAULT_FP_FUSION": "0",
            "TF_CPP_MIN_LOG_LEVEL": "3",
            "PYTORCH_CUDA_ALLOC_CONF": "expandable_segments:True",
            **os.environ,
            "PYTHONUTF8": "1",
        }
        proc = subprocess.Popen(cmd, env=env)
        signal.signal(signal.SIGTERM, lambda _s, _f: proc.terminate() if proc.poll() is None else None)
        try:
            print("+", " ".join(cmd), flush=True)
            if (rc := proc.wait()) != 0:
                raise SystemExit(rc)
        finally:
            stop_sync.set()
            syncer.join(timeout=10.0)
            _sync_all()
            print("LORA_TRAIN_SYNCED", drive_out, flush=True)
    finally:
        restore_comfy(saved_comfy)


if __name__ == "__main__":
    main()
