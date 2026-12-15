from __future__ import annotations

import re

from . import sdk_adapter


def validate_checkpoint_basename(raw: str) -> str:
    clean = raw.strip()
    if not clean or "/" in clean or "\\" in clean or ".." in clean or clean in {".", ".."}:
        raise sdk_adapter.ColabCliError(f"Invalid checkpoint basename: {raw!r}", error_code="INVALID_INPUT")
    return clean


def rewrite_toml_string_key(
    text: str,
    key: str,
    new_val: str,
    *,
    sections: tuple[str, ...] = (),
    upsert: bool = False,
) -> str:
    escaped = new_val.replace("\\", "/").replace('"', '\\"')
    header_re = re.compile(r"^\s*\[\[?\s*([A-Za-z0-9_.-]+)\s*\]\]?\s*(?:#.*)?$")
    key_re = re.compile(rf"^(\s*{re.escape(key)}\s*=\s*).*$")
    raw_lines = text.splitlines(keepends=True)
    saw_section = any(header_re.match(ln) is not None for ln in raw_lines)
    target_set = set(sections) if (sections and saw_section) else None
    cur_sec, replaced = "", False
    last_line_of_sec: dict[str, int] = {}
    out_lines: list[str] = []
    for ln in raw_lines:
        if (hm := header_re.match(ln)) is not None:
            cur_sec = hm.group(1)
            out_lines.append(ln)
            last_line_of_sec[cur_sec] = len(out_lines)
            continue
        if (target_set is None or cur_sec in target_set) and (km := key_re.match(ln)) is not None:
            nl = "\r\n" if ln.endswith("\r\n") else ("\n" if ln.endswith("\n") else "")
            out_lines.append(f'{km.group(1)}"{escaped}"{nl}')
            replaced = True
        else:
            out_lines.append(ln)
        if cur_sec and ln.strip():
            last_line_of_sec[cur_sec] = len(out_lines)
    if not replaced and upsert:
        entry_line = f'{key} = "{escaped}"\n'
        if not saw_section or not sections:
            if out_lines and not out_lines[-1].endswith("\n"):
                out_lines[-1] += "\n"
            out_lines.append(entry_line)
        elif (chosen := next((s for s in sections if s in last_line_of_sec), None)) is not None:
            ins = last_line_of_sec[chosen]
            if ins > 0 and not out_lines[ins - 1].endswith("\n"):
                out_lines[ins - 1] += "\n"
            out_lines.insert(ins, entry_line)
        else:
            if out_lines and not out_lines[-1].endswith("\n"):
                out_lines[-1] += "\n"
            out_lines.append(f"\n[{sections[-1]}]\n{entry_line}")
    return "".join(out_lines)


_PID_HELPER_SRC = """
def _is_train_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        raw = pathlib.Path(f"/proc/{pid}/cmdline").read_bytes()
    except OSError:
        return False
    return bool(raw) and "run_train" in raw.replace(b"\\x00", b" ").decode("utf-8", errors="replace")
"""

LORA_READINESS_HARNESS = (
    '\n_CFG_B64 = ""\n'
    + _PID_HELPER_SRC
    + """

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
    train_running, train_pid = False, None
    if work_dir is not None and (pid_file := work_dir / "train.pid").is_file():
        with contextlib.suppress(OSError, ValueError):
            pid_val = int(pid_file.read_text(encoding="utf-8").strip())
            if _is_train_pid_alive(pid_val):
                train_running, train_pid = True, pid_val
    ckpts: set[str] = set()
    if project_name:
        for cdir in (
            pathlib.Path("/content/lora_work") / project_name / "output" / "checkpoints",
            lora_root / project_name / "04_output" / "checkpoints",
        ):
            if cdir.is_dir():
                ckpts.update(e.name for e in cdir.glob("*.safetensors") if e.is_file())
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
)

LORA_TRAIN_LAUNCH_TEMPLATE = (
    """from __future__ import annotations

import base64, contextlib, json, os, pathlib, re, shutil, subprocess, sys, tarfile, time

_CFG_B64 = ""
"""
    + _PID_HELPER_SRC
    + """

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
                if (extracted := tf.extractfile(member)) is not None:
                    with extracted, open(target, "wb") as out_fh:
                        shutil.copyfileobj(extracted, out_fh)


def _rewrite_toml_string_key(
    text: str, key: str, new_val: str, *, sections: tuple[str, ...] = (), upsert: bool = False
) -> str:
    escaped = new_val.replace("\\\\", "/").replace('"', '\\\\"')
    header_re = re.compile(r"^\\s*\\[\\[?\\s*([A-Za-z0-9_.-]+)\\s*\\]\\]?\\s*(?:#.*)?$")
    key_re = re.compile(rf"^(\\s*{re.escape(key)}\\s*=\\s*).*$")
    raw_lines = text.splitlines(keepends=True)
    saw_section = any(header_re.match(ln) is not None for ln in raw_lines)
    target_set = set(sections) if (sections and saw_section) else None
    cur_sec, replaced = "", False
    last_line_of_sec: dict[str, int] = {}
    out_lines: list[str] = []
    for ln in raw_lines:
        if (hm := header_re.match(ln)) is not None:
            cur_sec = hm.group(1)
            out_lines.append(ln)
            last_line_of_sec[cur_sec] = len(out_lines)
            continue
        if (target_set is None or cur_sec in target_set) and (km := key_re.match(ln)) is not None:
            nl = "\\r\\n" if ln.endswith("\\r\\n") else ("\\n" if ln.endswith("\\n") else "")
            out_lines.append(f'{km.group(1)}"{escaped}"{nl}')
            replaced = True
        else:
            out_lines.append(ln)
        if cur_sec and ln.strip():
            last_line_of_sec[cur_sec] = len(out_lines)
    if not replaced and upsert:
        entry_line = f'{key} = "{escaped}"\\n'
        if not saw_section or not sections:
            if out_lines and not out_lines[-1].endswith("\\n"):
                out_lines[-1] += "\\n"
            out_lines.append(entry_line)
        elif (chosen := next((s for s in sections if s in last_line_of_sec), None)) is not None:
            ins = last_line_of_sec[chosen]
            if ins > 0 and not out_lines[ins - 1].endswith("\\n"):
                out_lines[ins - 1] += "\\n"
            out_lines.insert(ins, entry_line)
        else:
            if out_lines and not out_lines[-1].endswith("\\n"):
                out_lines[-1] += "\\n"
            out_lines.append(f"\\n[{sections[-1]}]\\n{entry_line}")
    return "".join(out_lines)


def _atomic_write_tuning(tuning_path: pathlib.Path, min_free_vram_mib: int) -> None:
    merged: dict[str, object] = {"highVramMib": 21000, "ultraVramMib": 70000}
    if tuning_path.is_file():
        with contextlib.suppress(OSError, ValueError):
            existing = json.loads(tuning_path.read_text(encoding="utf-8"))
            if isinstance(existing, dict):
                merged.update({str(k): v for k, v in existing.items()})
    merged["minFreeVramMib"] = min_free_vram_mib
    tuning_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = tuning_path.with_name(f".{tuning_path.name}.tmp.{os.getpid()}")
    tmp_path.write_text(json.dumps(merged, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp_path, tuning_path)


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
    pid_path, exit_path, log_path = proj_work / "train.pid", proj_work / "train.exit", proj_work / "train.log"
    if pid_path.is_file():
        with contextlib.suppress(OSError, ValueError):
            old_pid = int(pid_path.read_text(encoding="utf-8").strip())
            if _is_train_pid_alive(old_pid):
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
    ds_path, tr_path = out_dir / "dataset.toml", out_dir / "train_config.toml"
    if (root_ds := proj_dir / "dataset.toml").is_file():
        shutil.copy2(root_ds, ds_path)
    if (root_tr := proj_dir / "train_config.toml").is_file():
        shutil.copy2(root_tr, tr_path)
    if ds_path.is_file():
        ds_txt = _rewrite_toml_string_key(
            ds_path.read_text(encoding="utf-8"),
            "image_dir",
            (proj_work / "dataset" / "1_subject").as_posix(),
            sections=("datasets.subsets",),
        )
        ds_path.write_text(ds_txt, encoding="utf-8")
    if tr_path.is_file():
        tr_txt = tr_path.read_text(encoding="utf-8")
        tr_txt = _rewrite_toml_string_key(
            tr_txt, "dataset_config", ds_path.as_posix(), sections=("dataset_arguments",), upsert=True
        )
        tr_txt = _rewrite_toml_string_key(
            tr_txt,
            "output_dir",
            (proj_work / "output" / "checkpoints").as_posix(),
            sections=("saving_arguments",),
            upsert=True,
        )
        tr_txt = _rewrite_toml_string_key(
            tr_txt,
            "logging_dir",
            (proj_work / "output" / "logs").as_posix(),
            sections=("logging_arguments", "saving_arguments"),
            upsert=True,
        )
        tr_path.write_text(tr_txt, encoding="utf-8")
    pkg_dir = work_base / "_wb_remote"
    pkg_dir.mkdir(parents=True, exist_ok=True)
    (pkg_dir / "__init__.py").write_text("", encoding="utf-8")
    (pkg_dir / "runtime_probe.py").write_text(str(cfg["runtime_probe_src"]), encoding="utf-8")
    (pkg_dir / "run_train.py").write_text(str(cfg["run_train_src"]), encoding="utf-8")
    tuning_path = pathlib.Path("/content/workbench_tuning.json")
    _atomic_write_tuning(tuning_path, min_free_vram_mib)
    exit_path.unlink(missing_ok=True)
    cmd = [
        sys.executable,
        "-m",
        "_wb_remote.run_train",
        "--project-dir",
        proj_dir.as_posix(),
        "--drive-root",
        drive_root.as_posix(),
        "--train-config",
        tr_path.as_posix(),
        "--base-model",
        base_model,
        "--work-dir",
        work_base.as_posix(),
        "--tuning-config",
        tuning_path.as_posix(),
        "--min-free-vram-mib",
        str(min_free_vram_mib),
    ]
    if model_url:
        cmd.extend(["--model-url", model_url])
    if model_sha256:
        cmd.extend(["--model-sha256", model_sha256])
    for flag, key in (
        ("--steps-per-epoch", "steps_per_epoch"),
        ("--max-train-epochs", "max_train_epochs"),
        ("--total-steps", "total_steps"),
    ):
        val = cfg.get(key)
        if isinstance(val, int) and not isinstance(val, bool) and val > 0:
            cmd.extend([flag, str(val)])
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
            "py_path": work_base.as_posix(),
            "log": log_path.as_posix(),
            "pid": pid_path.as_posix(),
            "exit": exit_path.as_posix(),
        }
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", sup_code, sup_arg],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    deadline, train_pid = time.monotonic() + 3.0, proc.pid
    while time.monotonic() < deadline:
        if pid_path.is_file():
            with contextlib.suppress(OSError, ValueError):
                train_pid = int(pid_path.read_text(encoding="utf-8").strip())
                break
        if proc.poll() is not None:
            break
        time.sleep(0.1)
    time.sleep(0.2)
    if exit_path.is_file() and (rc_val := int(exit_path.read_text(encoding="utf-8").strip() or "0")) != 0:
        tail = log_path.read_text(encoding="utf-8", errors="replace") if log_path.is_file() else ""
        print(f"Training exited immediately with code {rc_val}:\\n{tail}", file=sys.stderr)
        return rc_val
    print(json.dumps({"trainPid": train_pid, "projectName": project_name, "logPath": log_path.as_posix()}), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
"""
)

LORA_TRAIN_SYNC_TEMPLATE = (
    """from __future__ import annotations

import base64, contextlib, json, pathlib, shutil, sys

_CFG_B64 = ""
"""
    + _PID_HELPER_SRC
    + """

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
    drive_root = pathlib.Path(str(cfg["drive_root"]))
    selected_ckpt = str(cfg.get("checkpoint") or "").strip()
    tail_lines = max(1, int(cfg["tail_lines"]))
    proj_work = pathlib.Path("/content/lora_work") / project_name
    local_out, drive_out = proj_work / "output", lora_root / project_name / "04_output"
    if local_out.is_dir() and lora_root.exists():
        for folder in ("checkpoints", "logs", "state"):
            s_dir, d_dir = local_out / folder, drive_out / folder
            if s_dir.is_dir():
                d_dir.mkdir(parents=True, exist_ok=True)
                for item in s_dir.rglob("*"):
                    if item.is_file() and not item.name.endswith(".part"):
                        _copy_if_newer(item, d_dir / item.relative_to(s_dir))
    train_running, train_pid = False, None
    if (pid_path := proj_work / "train.pid").is_file():
        with contextlib.suppress(OSError, ValueError):
            if (pid_val := int(pid_path.read_text(encoding="utf-8").strip())) > 0:
                train_pid = pid_val
                train_running = _is_train_pid_alive(pid_val)
    exit_code = None
    if not train_running and (exit_path := proj_work / "train.exit").is_file():
        with contextlib.suppress(OSError, ValueError):
            exit_code = int(exit_path.read_text(encoding="utf-8").strip())
    ckpts: set[str] = set()
    for cdir in (local_out / "checkpoints", drive_out / "checkpoints"):
        if cdir.is_dir():
            ckpts.update(e.name for e in cdir.glob("*.safetensors") if e.is_file())
    synced_checkpoint = ""
    if selected_ckpt:
        if "/" in selected_ckpt or "\\\\" in selected_ckpt or ".." in selected_ckpt or selected_ckpt in {".", ".."}:
            print(f"Invalid checkpoint basename: {selected_ckpt!r}", file=sys.stderr)
            return 2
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
            return 2
        deploy_dst = drive_root / "models" / "loras" / selected_ckpt
        _copy_if_newer(ckpt_src, deploy_dst)
        nvme_loras = pathlib.Path("/content/models_nvme/loras")
        if nvme_loras.parent.is_dir():
            nvme_loras.mkdir(parents=True, exist_ok=True)
            nvme_dst = nvme_loras / selected_ckpt
            if nvme_dst.is_symlink() or not nvme_dst.exists():
                nvme_dst.unlink(missing_ok=True)
                nvme_dst.symlink_to(deploy_dst)
        synced_checkpoint = selected_ckpt
    tail_log = ""
    if (log_path := proj_work / "train.log").is_file():
        tail_log = "\\n".join(log_path.read_text(encoding="utf-8", errors="replace").splitlines()[-tail_lines:])
    result: dict[str, object] = {
        "projectName": project_name,
        "trainRunning": train_running,
        "trainPid": train_pid,
        "exitCode": exit_code,
        "remoteCheckpoints": sorted(ckpts),
        "tailLog": tail_log,
    }
    if synced_checkpoint:
        result["syncedCheckpoint"] = synced_checkpoint
    print(json.dumps(result, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
"""
)
