from __future__ import annotations

import contextlib
import json
import pathlib
import shutil
import sys

from .runtime_probe import collect_checkpoints, load_cfg_b64, read_train_pid, resolve_lora_roots

_CFG_B64 = ""
_WORK_ROOT = pathlib.Path("/content/lora_work")
_NVME_LORAS = pathlib.Path("/content/models_nvme/loras")


def _copy_if_newer(src: pathlib.Path, dst: pathlib.Path) -> None:
    src_st = src.stat()
    dst_st = dst.stat() if dst.exists() else None
    if dst_st is None or dst_st.st_size != src_st.st_size or src_st.st_mtime > dst_st.st_mtime:
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)


def _sync_dir_outputs(local_out: pathlib.Path, drive_out: pathlib.Path) -> None:
    for folder in ("checkpoints", "logs", "state"):
        s_dir, d_dir = local_out / folder, drive_out / folder
        if s_dir.is_dir():
            d_dir.mkdir(parents=True, exist_ok=True)
            for item in s_dir.rglob("*"):
                if item.is_file() and not item.name.endswith(".part"):
                    _copy_if_newer(item, d_dir / item.relative_to(s_dir))


def _deploy_checkpoint(
    selected_ckpt: str, local_out: pathlib.Path, drive_out: pathlib.Path, drive_root: pathlib.Path
) -> str | None:
    if "/" in selected_ckpt or "\\" in selected_ckpt or ".." in selected_ckpt or selected_ckpt in {".", ".."}:
        print(f"Invalid checkpoint basename: {selected_ckpt!r}", file=sys.stderr)
        return None
    ckpt_src = next(
        (
            c
            for c in (local_out / "checkpoints" / selected_ckpt, drive_out / "checkpoints" / selected_ckpt)
            if c.is_file()
        ),
        None,
    )
    if ckpt_src is None:
        print(f"Selected checkpoint not found on Colab: {selected_ckpt}", file=sys.stderr)
        return None
    deploy_dst = drive_root / "models" / "loras" / selected_ckpt
    _copy_if_newer(ckpt_src, deploy_dst)
    if _NVME_LORAS.parent.is_dir():
        _NVME_LORAS.mkdir(parents=True, exist_ok=True)
        nvme_dst = _NVME_LORAS / selected_ckpt
        if nvme_dst.is_symlink() or not nvme_dst.exists():
            nvme_dst.unlink(missing_ok=True)
            nvme_dst.symlink_to(deploy_dst)
    return selected_ckpt


def main() -> int:
    cfg = load_cfg_b64(_CFG_B64)
    project_name = str(cfg["project_name"]).strip()
    drive_root, lora_root = resolve_lora_roots(str(cfg["drive_root"]), str(cfg["lora_root"]))
    selected_ckpt = str(cfg.get("checkpoint") or "").strip()
    tail_lines = max(1, int(str(cfg["tail_lines"])))
    proj_work = _WORK_ROOT / project_name
    local_out, drive_out = proj_work / "output", lora_root / project_name / "04_output"
    if local_out.is_dir() and lora_root.exists():
        _sync_dir_outputs(local_out, drive_out)
    train_running, train_pid = read_train_pid(proj_work)
    exit_code = None
    if not train_running and (exit_path := proj_work / "train.exit").is_file():
        with contextlib.suppress(OSError, ValueError):
            exit_code = int(exit_path.read_text(encoding="utf-8").strip())
    ckpts = collect_checkpoints(local_out / "checkpoints", drive_out / "checkpoints")
    synced_checkpoint = ""
    if selected_ckpt:
        if (deployed := _deploy_checkpoint(selected_ckpt, local_out, drive_out, drive_root)) is None:
            return 2
        synced_checkpoint = deployed
    tail_log = ""
    if (log_path := proj_work / "train.log").is_file():
        tail_log = "\n".join(log_path.read_text(encoding="utf-8", errors="replace").splitlines()[-tail_lines:])
    result: dict[str, object] = {
        "projectName": project_name,
        "trainRunning": train_running,
        "trainPid": train_pid,
        "exitCode": exit_code,
        "remoteCheckpoints": ckpts,
        "tailLog": tail_log,
    }
    if synced_checkpoint:
        result["syncedCheckpoint"] = synced_checkpoint
    print(json.dumps(result, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
