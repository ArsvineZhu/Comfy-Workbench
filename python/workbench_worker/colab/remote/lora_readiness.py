from __future__ import annotations

import json
import pathlib

from .runtime_probe import (
    collect_checkpoints,
    load_cfg_b64,
    query_free_vram_mib,
    query_gpu_info,
    read_train_pid,
    resolve_lora_roots,
)

_CFG_B64 = ""


def main() -> int:
    cfg = load_cfg_b64(_CFG_B64)
    project_name = str(cfg.get("project_name") or "").strip()
    base_model = str(cfg.get("base_model") or "").strip()
    drive_root, lora_root = resolve_lora_roots(
        str(cfg.get("drive_root") or "/content/drive/MyDrive/ComfyUI_Cloud"),
        str(cfg["lora_root"]) if cfg.get("lora_root") else None,
    )
    venv_dir, sd_dir = pathlib.Path("/content/lora_train_venv"), pathlib.Path("/content/sd-scripts")
    gpu_name, vram_total = query_gpu_info()
    vram_free = query_free_vram_mib()
    venv_ready = (venv_dir / "bin" / "accelerate").is_file() and (venv_dir / "bin" / "python").is_file()
    sd_ready = (sd_dir / "sdxl_train_network.py").is_file()
    base_ready = (
        bool(base_model)
        and "/" not in base_model
        and "\\" not in base_model
        and base_model not in {".", ".."}
        and any(
            (d / base_model).is_file()
            for d in (pathlib.Path("/content/models_nvme/checkpoints"), drive_root / "models" / "checkpoints")
        )
    )
    work_dir = pathlib.Path("/content/lora_work") / project_name if project_name else None
    train_running, raw_pid = read_train_pid(work_dir) if work_dir is not None else (False, None)
    ckpts = (
        collect_checkpoints(
            work_dir / "output" / "checkpoints" if work_dir else pathlib.Path(),
            lora_root / project_name / "04_output" / "checkpoints",
        )
        if project_name
        else []
    )
    report: dict[str, object] = {
        "venvReady": venv_ready,
        "sdScriptsReady": sd_ready,
        "baseModelReady": base_ready,
        "gpuName": "" if gpu_name == "unknown" else gpu_name,
        "vramFreeMib": vram_free,
        "vramTotalMib": vram_total,
        "trainRunning": train_running,
        "trainPid": raw_pid if train_running else None,
        "remoteCheckpoints": ckpts,
    }
    print(json.dumps(report, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
