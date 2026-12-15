from __future__ import annotations

import threading
from collections.abc import Callable
from typing import cast

from . import cloud_comfy, runner, sdk_adapter

_LORA_READINESS_HARNESS = """

_CFG_B64 = ""


def _workbench_probe_main() -> int:
    import base64 as _b64

    cfg = json.loads(_b64.b64decode(_CFG_B64).decode("utf-8"))
    project_name = str(cfg.get("project_name") or "").strip()
    base_model = str(cfg.get("base_model") or "").strip()
    drive_root = pathlib.Path(str(cfg.get("drive_root") or "/content/drive/MyDrive/ComfyUI_Cloud"))
    lora_root = pathlib.Path(str(cfg.get("lora_root") or (drive_root / "LoRA_Projects")))
    venv_dir = pathlib.Path("/content/lora_train_venv")
    sd_scripts_dir = pathlib.Path("/content/sd-scripts")
    gpu_name, vram_total = query_gpu_info()
    vram_free = query_free_vram_mib()
    venv_ready = (venv_dir / "bin" / "accelerate").is_file() and (venv_dir / "bin" / "python").is_file()
    sd_ready = (sd_scripts_dir / "sdxl_train_network.py").is_file()
    base_ready = False
    if base_model and "/" not in base_model and "\\\\" not in base_model and base_model not in {".", ".."}:
        for cand_dir in (pathlib.Path("/content/models_nvme/checkpoints"), drive_root / "models" / "checkpoints"):
            if (cand_dir / base_model).is_file():
                base_ready = True
                break
    work_dir = pathlib.Path("/content/lora_work") / project_name if project_name else None
    train_running = False
    train_pid = None
    if work_dir is not None and (pid_file := work_dir / "train.pid").is_file():
        with contextlib.suppress(OSError, ValueError):
            pid_val = int(pid_file.read_text(encoding="utf-8").strip())
            if pid_val > 0 and pathlib.Path(f"/proc/{pid_val}").exists():
                train_running = True
                train_pid = pid_val
    ckpts: set[str] = set()
    if project_name:
        ckpt_dirs = [
            pathlib.Path("/content/lora_work") / project_name / "output" / "checkpoints",
            lora_root / project_name / "04_output" / "checkpoints",
        ]
        for cdir in ckpt_dirs:
            if cdir.is_dir():
                for entry in cdir.glob("*.safetensors"):
                    if entry.is_file():
                        ckpts.add(entry.name)
    report = {
        "venvReady": venv_ready,
        "sdScriptsReady": sd_ready,
        "baseModelReady": base_ready,
        "gpuName": "" if gpu_name == "unknown" else gpu_name,
        "vramFreeMib": vram_free,
        "vramTotalMib": vram_total,
        "trainRunning": train_running,
        "trainPid": train_pid,
        "remoteCheckpoints": sorted(ckpts),
    }
    print(json.dumps(report, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(_workbench_probe_main())
"""


def lora_readiness(
    session: str,
    *,
    project_name: str,
    base_model: str,
    drive_root: str,
    lora_root: str,
    query_timeout: float,
    cancel_event: threading.Event | None = None,
) -> dict[str, object]:
    payload: dict[str, object] = {
        "project_name": project_name,
        "base_model": base_model,
        "drive_root": drive_root,
        "lora_root": lora_root,
    }
    template = cloud_comfy.read_remote_script("runtime_probe.py") + _LORA_READINESS_HARNESS
    script = cloud_comfy.inject_cfg_b64(template, payload)
    rc, out = runner.exec_script(
        session,
        script,
        query_timeout=query_timeout,
        stream=False,
        cancel_event=cancel_event,
    )
    if rc != 0:
        raise sdk_adapter.ColabCliError(f"LoRA readiness probe failed (exit={rc}): {out.strip()}")
    parsed = cloud_comfy.parse_last_json_object(out)
    if parsed is None:
        raise sdk_adapter.ColabCliError("LoRA readiness probe returned malformed JSON output.")
    return parsed


def lora_fetch_models(
    session: str,
    *,
    project_name: str,
    drive_root: str,
    models: list[object],
    verify_existing_sha256: bool = False,
    query_timeout: float,
    stream: bool = True,
    on_output: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> dict[str, object]:
    manifest = cloud_comfy.load_manifest_dict()
    hf_models = cloud_comfy.resolve_hf_model_entries(models, manifest)
    payload: dict[str, object] = {
        "project_name": project_name,
        "drive_root": drive_root,
        "verify_existing_sha256": verify_existing_sha256,
        "hf_models": hf_models,
    }
    script = cloud_comfy.inject_cfg_b64(cloud_comfy.read_remote_script("fetch_hf_models.py"), payload)
    rc, out = runner.exec_script(
        session,
        script,
        query_timeout=query_timeout,
        stream=stream,
        on_output=on_output if stream else None,
        cancel_event=cancel_event,
    )
    return {"exitCode": rc, "output": out}


_LORA_TRAIN_LAUNCH_TEMPLATE = """from __future__ import annotations

import base64
import contextlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tarfile
import time

_CFG_B64 = ""


def _safe_extract_tar(archive_path: pathlib.Path, dest_dir: pathlib.Path) -> None:
    dest_resolved = dest_dir.resolve()
    dest_resolved.mkdir(parents=True, exist_ok=True)
    with tarfile.open(archive_path, "r:gz") as tf:
        for member in tf.getmembers():
            if member.issym() or member.islnk():
                continue
            target = (dest_resolved / member.name).resolve()
            if target != dest_resolved and dest_resolved not in target.parents:
                raise ValueError(f"Unsafe tar member path: {member.name}")
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                target.parent.mkdir(parents=True, exist_ok=True)
                extracted = tf.extractfile(member)
                if extracted is not None:
                    with extracted, open(target, "wb") as out_fh:
                        shutil.copyfileobj(extracted, out_fh)


def _rewrite_toml_string_key(text: str, key: str, new_val: str) -> str:
    escaped = new_val.replace("\\\\", "/").replace('"', '\\\\"')
    pattern = re.compile(rf"^(\\s*{re.escape(key)}\\s*=\\s*).*$", re.MULTILINE)
    if pattern.search(text):
        return pattern.sub(rf'\\g<1>"{escaped}"', text)
    return text


def main() -> int:
    cfg = json.loads(base64.b64decode(_CFG_B64).decode("utf-8"))
    project_name = str(cfg["project_name"]).strip()
    if not project_name or "/" in project_name or "\\\\" in project_name or ".." in project_name:
        raise ValueError(f"Invalid project_name: {project_name!r}")
    archive_path = pathlib.Path(str(cfg["archive_path"]))
    raw_parts = cfg.get("part_paths")
    part_paths = [pathlib.Path(str(p)) for p in raw_parts] if isinstance(raw_parts, list) else []
    drive_root = pathlib.Path(str(cfg["drive_root"]))
    lora_root = pathlib.Path(str(cfg["lora_root"]))
    base_model = str(cfg["base_model"]).strip()
    model_url = str(cfg.get("model_url") or "").strip()
    model_sha256 = str(cfg.get("model_sha256") or "").strip()
    resume = bool(cfg.get("resume", False))
    min_free_vram_mib = int(cfg["min_free_vram_mib"])

    work_base = pathlib.Path("/content/lora_work")
    proj_work = work_base / project_name
    proj_work.mkdir(parents=True, exist_ok=True)
    pid_path = proj_work / "train.pid"
    exit_path = proj_work / "train.exit"
    log_path = proj_work / "train.log"

    if pid_path.is_file():
        with contextlib.suppress(OSError, ValueError):
            old_pid = int(pid_path.read_text(encoding="utf-8").strip())
            if old_pid > 0 and pathlib.Path(f"/proc/{old_pid}").exists():
                print(f"Training already running for {project_name} (pid={old_pid})", file=sys.stderr)
                return 1

    if part_paths:
        archive_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_archive = archive_path.with_suffix(".assembling")
        with open(tmp_archive, "wb") as out_fh:
            for part_p in part_paths:
                if not part_p.is_file():
                    raise FileNotFoundError(f"Missing uploaded archive part: {part_p}")
                with open(part_p, "rb") as in_fh:
                    shutil.copyfileobj(in_fh, out_fh)
        os.replace(tmp_archive, archive_path)
        for part_p in part_paths:
            part_p.unlink(missing_ok=True)

    if not archive_path.is_file():
        raise FileNotFoundError(f"Prepared dataset archive not found at {archive_path}")

    proj_dir = lora_root / project_name
    _safe_extract_tar(archive_path, proj_dir)
    archive_path.unlink(missing_ok=True)

    out_dir = proj_dir / "04_output"
    out_dir.mkdir(parents=True, exist_ok=True)
    root_ds = proj_dir / "dataset.toml"
    root_tr = proj_dir / "train_config.toml"
    ds_path = out_dir / "dataset.toml"
    tr_path = out_dir / "train_config.toml"
    if root_ds.is_file():
        shutil.copy2(root_ds, ds_path)
    if root_tr.is_file():
        shutil.copy2(root_tr, tr_path)

    remote_subset = proj_work / "dataset" / "1_subject"
    remote_ckpts = proj_work / "output" / "checkpoints"
    remote_logs = proj_work / "output" / "logs"
    if ds_path.is_file():
        ds_txt = ds_path.read_text(encoding="utf-8")
        ds_txt = _rewrite_toml_string_key(ds_txt, "image_dir", str(remote_subset))
        ds_path.write_text(ds_txt, encoding="utf-8")
    if tr_path.is_file():
        tr_txt = tr_path.read_text(encoding="utf-8")
        tr_txt = _rewrite_toml_string_key(tr_txt, "dataset_config", str(ds_path))
        tr_txt = _rewrite_toml_string_key(tr_txt, "output_dir", str(remote_ckpts))
        tr_txt = _rewrite_toml_string_key(tr_txt, "logging_dir", str(remote_logs))
        tr_path.write_text(tr_txt, encoding="utf-8")

    pkg_dir = work_base / "_wb_remote"
    pkg_dir.mkdir(parents=True, exist_ok=True)
    (pkg_dir / "__init__.py").write_text("", encoding="utf-8")
    (pkg_dir / "runtime_probe.py").write_text(str(cfg["runtime_probe_src"]), encoding="utf-8")
    (pkg_dir / "run_train.py").write_text(str(cfg["run_train_src"]), encoding="utf-8")

    tuning_path = pathlib.Path("/content/workbench_tuning.json")
    if not tuning_path.is_file():
        tuning_path.write_text(
            json.dumps({"minFreeVramMib": min_free_vram_mib, "highVramMib": 21000, "ultraVramMib": 70000}),
            encoding="utf-8",
        )

    exit_path.unlink(missing_ok=True)
    cmd = [
        sys.executable,
        "-m",
        "_wb_remote.run_train",
        "--project-dir",
        str(proj_dir),
        "--drive-root",
        str(drive_root),
        "--train-config",
        str(tr_path),
        "--base-model",
        base_model,
        "--work-dir",
        str(work_base),
        "--tuning-config",
        str(tuning_path),
        "--min-free-vram-mib",
        str(min_free_vram_mib),
    ]
    if model_url:
        cmd.extend(["--model-url", model_url])
    if model_sha256:
        cmd.extend(["--model-sha256", model_sha256])
    if resume:
        cmd.append("--resume")

    sup_code = (
        "import json, os, pathlib, subprocess, sys\\n"
        "cfg = json.loads(sys.argv[1])\\n"
        "env = {**os.environ, 'PYTHONPATH': cfg['py_path'], 'PYTHONUTF8': '1'}\\n"
        "with open(cfg['log'], 'w', encoding='utf-8') as lf:\\n"
        "    p = subprocess.Popen(\\n"
        "        cfg['cmd'], stdin=subprocess.DEVNULL, stdout=lf, stderr=subprocess.STDOUT, env=env\\n"
        "    )\\n"
        "    pathlib.Path(cfg['pid']).write_text(str(p.pid), encoding='utf-8')\\n"
        "    rc = p.wait()\\n"
        "    pathlib.Path(cfg['exit']).write_text(str(rc), encoding='utf-8')\\n"
        "raise SystemExit(rc)\\n"
    )
    sup_arg = json.dumps(
        {
            "cmd": cmd,
            "py_path": str(work_base),
            "log": str(log_path),
            "pid": str(pid_path),
            "exit": str(exit_path),
        }
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", sup_code, sup_arg],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    deadline = time.monotonic() + 3.0
    train_pid = proc.pid
    while time.monotonic() < deadline:
        if pid_path.is_file():
            with contextlib.suppress(OSError, ValueError):
                train_pid = int(pid_path.read_text(encoding="utf-8").strip())
                break
        if proc.poll() is not None:
            break
        time.sleep(0.1)
    time.sleep(0.2)
    if exit_path.is_file():
        rc_val = int(exit_path.read_text(encoding="utf-8").strip() or "0")
        if rc_val != 0:
            tail = log_path.read_text(encoding="utf-8", errors="replace") if log_path.is_file() else ""
            print(f"Training exited immediately with code {rc_val}:\\n{tail}", file=sys.stderr)
            return rc_val
    print(json.dumps({"trainPid": train_pid, "projectName": project_name, "logPath": str(log_path)}), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
"""


def lora_train_start(
    session: str,
    *,
    project_name: str,
    base_model: str,
    archive_path: str,
    part_paths: list[str] | None,
    drive_root: str,
    lora_root: str,
    resume: bool,
    min_free_vram_mib: int,
    model_url: str | None = None,
    model_sha256: str | None = None,
    query_timeout: float,
    stream: bool = True,
    on_output: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> dict[str, object]:
    manifest = cloud_comfy.load_manifest_dict()
    resolved_url = (model_url or "").strip()
    resolved_sha = (model_sha256 or "").strip().lower()
    if not resolved_url:
        raw_models = manifest.get("models")
        if isinstance(raw_models, list):
            for entry in cast("list[object]", raw_models):
                if isinstance(entry, dict):
                    tbl = {str(k): v for k, v in cast("dict[object, object]", entry).items()}
                    if str(tbl.get("save_as") or "").strip() == base_model or str(tbl.get("id") or "") == base_model:
                        resolved_url = str(tbl.get("url") or "").strip()
                        resolved_sha = str(tbl.get("sha256") or "").strip().lower()
                        save_as = str(tbl.get("save_as") or "").strip()
                        if save_as:
                            base_model = save_as
                        break
    env_check = (
        "import pathlib; "
        "ok = pathlib.Path('/content/lora_train_venv/bin/accelerate').is_file() "
        "and pathlib.Path('/content/sd-scripts/sdxl_train_network.py').is_file(); "
        "print('TRAIN_ENV_OK' if ok else 'TRAIN_ENV_MISSING')"
    )
    chk_rc, chk_out = runner.exec_script(
        session,
        env_check,
        query_timeout=query_timeout,
        stream=False,
        cancel_event=cancel_event,
    )
    logs: list[str] = []
    if chk_rc != 0 or "TRAIN_ENV_OK" not in chk_out:
        setup_env_src = cloud_comfy.read_remote_script("setup_train_env.py")
        env_rc, env_out = runner.exec_script(
            session,
            setup_env_src,
            query_timeout=query_timeout,
            stream=stream,
            on_output=on_output if stream else None,
            cancel_event=cancel_event,
        )
        logs.append(env_out)
        if env_rc != 0:
            return {"exitCode": env_rc, "output": "\n".join(logs), "trainPid": None}
    payload: dict[str, object] = {
        "project_name": project_name,
        "base_model": base_model,
        "model_url": resolved_url,
        "model_sha256": resolved_sha,
        "archive_path": archive_path,
        "part_paths": part_paths or [],
        "drive_root": drive_root,
        "lora_root": lora_root,
        "resume": resume,
        "min_free_vram_mib": min_free_vram_mib,
        "runtime_probe_src": cloud_comfy.read_remote_script("runtime_probe.py"),
        "run_train_src": cloud_comfy.read_remote_script("run_train.py"),
    }
    launch_script = cloud_comfy.inject_cfg_b64(_LORA_TRAIN_LAUNCH_TEMPLATE, payload)
    rc, out = runner.exec_script(
        session,
        launch_script,
        query_timeout=query_timeout,
        stream=stream,
        on_output=on_output if stream else None,
        cancel_event=cancel_event,
    )
    logs.append(out)
    parsed = cloud_comfy.parse_last_json_object(out) or {}
    raw_pid = parsed.get("trainPid")
    train_pid = raw_pid if isinstance(raw_pid, int) and not isinstance(raw_pid, bool) else None
    return {"exitCode": rc, "output": "\n".join(x for x in logs if x), "trainPid": train_pid}


_LORA_TRAIN_SYNC_TEMPLATE = """from __future__ import annotations

import base64
import contextlib
import json
import pathlib
import shutil

_CFG_B64 = ""


def _copy_if_newer(src: pathlib.Path, dst: pathlib.Path) -> None:
    src_st = src.stat()
    dst_st = dst.stat() if dst.exists() else None
    if dst_st is None or dst_st.st_size != src_st.st_size or src_st.st_mtime > dst_st.st_mtime:
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)


def main() -> int:
    cfg = json.loads(base64.b64decode(_CFG_B64).decode("utf-8"))
    project_name = str(cfg["project_name"]).strip()
    lora_root = pathlib.Path(str(cfg["lora_root"]))
    tail_lines = max(1, int(cfg.get("tail_lines") or 80))

    proj_work = pathlib.Path("/content/lora_work") / project_name
    local_out = proj_work / "output"
    drive_out = lora_root / project_name / "04_output"
    if local_out.is_dir() and lora_root.exists():
        for folder in ("checkpoints", "logs", "state"):
            s_dir = local_out / folder
            d_dir = drive_out / folder
            if not s_dir.is_dir():
                continue
            d_dir.mkdir(parents=True, exist_ok=True)
            for item in s_dir.rglob("*"):
                if item.is_file() and not item.name.endswith(".part"):
                    _copy_if_newer(item, d_dir / item.relative_to(s_dir))

    train_running = False
    train_pid = None
    pid_path = proj_work / "train.pid"
    if pid_path.is_file():
        with contextlib.suppress(OSError, ValueError):
            pid_val = int(pid_path.read_text(encoding="utf-8").strip())
            if pid_val > 0:
                train_pid = pid_val
                train_running = pathlib.Path(f"/proc/{pid_val}").exists()

    exit_code = None
    exit_path = proj_work / "train.exit"
    if not train_running and exit_path.is_file():
        with contextlib.suppress(OSError, ValueError):
            exit_code = int(exit_path.read_text(encoding="utf-8").strip())

    ckpts: set[str] = set()
    for cdir in (local_out / "checkpoints", drive_out / "checkpoints"):
        if cdir.is_dir():
            for entry in cdir.glob("*.safetensors"):
                if entry.is_file():
                    ckpts.add(entry.name)

    tail_log = ""
    log_path = proj_work / "train.log"
    if log_path.is_file():
        lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
        tail_log = "\\n".join(lines[-tail_lines:])

    result = {
        "projectName": project_name,
        "trainRunning": train_running,
        "trainPid": train_pid,
        "exitCode": exit_code,
        "remoteCheckpoints": sorted(ckpts),
        "tailLog": tail_log,
    }
    print(json.dumps(result, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
"""


def lora_train_sync(
    session: str,
    *,
    project_name: str,
    lora_root: str,
    tail_lines: int,
    query_timeout: float,
    cancel_event: threading.Event | None = None,
) -> dict[str, object]:
    payload: dict[str, object] = {
        "project_name": project_name,
        "lora_root": lora_root,
        "tail_lines": max(1, tail_lines),
    }
    script = cloud_comfy.inject_cfg_b64(_LORA_TRAIN_SYNC_TEMPLATE, payload)
    rc, out = runner.exec_script(
        session,
        script,
        query_timeout=query_timeout,
        stream=False,
        cancel_event=cancel_event,
    )
    if rc != 0:
        raise sdk_adapter.ColabCliError(f"LoRA training sync failed (exit={rc}): {out.strip()}")
    parsed = cloud_comfy.parse_last_json_object(out)
    if parsed is None:
        raise sdk_adapter.ColabCliError("LoRA training sync returned malformed JSON output.")
    return parsed
