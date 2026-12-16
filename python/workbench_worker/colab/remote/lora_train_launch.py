from __future__ import annotations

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
from typing import cast

from .runtime_probe import extract_tar_safe, load_cfg_b64, read_train_pid, resolve_lora_roots

_CFG_B64 = ""


def _upsert_toml_line(
    out_lines: list[str],
    key: str,
    escaped: str,
    sections: tuple[str, ...],
    last_line_of_sec: dict[str, int],
    saw_sec: bool,
) -> None:
    entry_line = f'{key} = "{escaped}"\n'
    if not saw_sec or not sections:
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


def rewrite_toml_string_key(
    text: str, key: str, new_val: str, *, sections: tuple[str, ...] = (), upsert: bool = False
) -> str:
    escaped = new_val.replace("\\", "/").replace('"', '\\"')
    header_re = re.compile(r"^\s*\[\[?\s*([A-Za-z0-9_.-]+)\s*\]\]?\s*(?:#.*)?$")
    key_re = re.compile(rf"^(\s*{re.escape(key)}\s*=\s*).*$")
    raw_lines = text.splitlines(keepends=True)
    saw_sec = any(header_re.match(ln) is not None for ln in raw_lines)
    target_set = set(sections) if (sections and saw_sec) else None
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
        _upsert_toml_line(out_lines, key, escaped, sections, last_line_of_sec, saw_sec)
    return "".join(out_lines)


def atomic_write_tuning(tuning_path: pathlib.Path, min_free_vram_mib: int) -> None:
    merged: dict[str, object] = {"highVramMib": 21000, "ultraVramMib": 70000}
    if tuning_path.is_file():
        with contextlib.suppress(OSError, ValueError):
            if isinstance(existing := json.loads(tuning_path.read_text(encoding="utf-8")), dict):
                merged.update({str(k): v for k, v in cast("dict[object, object]", existing).items()})
    merged["minFreeVramMib"] = min_free_vram_mib
    tuning_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = tuning_path.with_name(f".{tuning_path.name}.tmp.{os.getpid()}")
    tmp_path.write_text(json.dumps(merged, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp_path, tuning_path)


def _assemble_archive(archive_path: pathlib.Path, raw_parts: object) -> None:
    part_paths = [pathlib.Path(str(p)) for p in cast("list[object]", raw_parts)] if isinstance(raw_parts, list) else []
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


def _stage_toml_and_pkg(
    proj_dir: pathlib.Path, proj_work: pathlib.Path, work_base: pathlib.Path, cfg: dict[str, object]
) -> pathlib.Path:
    out_dir = proj_dir / "04_output"
    out_dir.mkdir(parents=True, exist_ok=True)
    ds_path, tr_path = out_dir / "dataset.toml", out_dir / "train_config.toml"
    for name, dst in (("dataset.toml", ds_path), ("train_config.toml", tr_path)):
        if (src := proj_dir / name).is_file():
            shutil.copy2(src, dst)
    if ds_path.is_file():
        ds_txt = rewrite_toml_string_key(
            ds_path.read_text(encoding="utf-8"),
            "image_dir",
            (proj_work / "dataset" / "1_subject").as_posix(),
            sections=("datasets.subsets",),
        )
        ds_path.write_text(ds_txt, encoding="utf-8")
    if tr_path.is_file():
        tr_txt = tr_path.read_text(encoding="utf-8")
        for k, val, secs in (
            ("dataset_config", ds_path.as_posix(), ("dataset_arguments",)),
            ("output_dir", (proj_work / "output" / "checkpoints").as_posix(), ("saving_arguments",)),
            ("logging_dir", (proj_work / "output" / "logs").as_posix(), ("logging_arguments", "saving_arguments")),
        ):
            tr_txt = rewrite_toml_string_key(tr_txt, k, val, sections=secs, upsert=True)
        tr_path.write_text(tr_txt, encoding="utf-8")
    pkg_dir = work_base / "_wb_remote"
    pkg_dir.mkdir(parents=True, exist_ok=True)
    (pkg_dir / "__init__.py").write_text("", encoding="utf-8")
    for fn, ck in (
        ("runtime_probe.py", "runtime_probe_src"),
        ("run_train.py", "run_train_src"),
        ("train_supervisor.py", "train_supervisor_src"),
    ):
        (pkg_dir / fn).write_text(str(cfg[ck]), encoding="utf-8")
    return tr_path


def _build_train_cmd(
    cfg: dict[str, object],
    proj_dir: pathlib.Path,
    drive_root: pathlib.Path,
    tr_path: pathlib.Path,
    work_base: pathlib.Path,
    tuning_path: pathlib.Path,
) -> list[str]:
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
        str(cfg["base_model"]).strip(),
        "--work-dir",
        work_base.as_posix(),
        "--tuning-config",
        tuning_path.as_posix(),
        "--min-free-vram-mib",
        str(int(str(cfg["min_free_vram_mib"]))),
    ]
    for flag, key in (("--model-url", "model_url"), ("--model-sha256", "model_sha256")):
        if s := str(cfg.get(key) or "").strip():
            cmd.extend([flag, s])
    for flag, key in (
        ("--steps-per-epoch", "steps_per_epoch"),
        ("--max-train-epochs", "max_train_epochs"),
        ("--total-steps", "total_steps"),
    ):
        if isinstance(val := cfg.get(key), int) and not isinstance(val, bool) and val > 0:
            cmd.extend([flag, str(val)])
    if bool(cfg.get("resume", False)):
        cmd.append("--resume")
    return cmd


def main() -> int:
    cfg = load_cfg_b64(_CFG_B64)
    project_name = str(cfg["project_name"]).strip()
    if not project_name or "/" in project_name or "\\" in project_name or ".." in project_name:
        raise ValueError(f"Invalid project_name: {project_name!r}")
    drive_root, lora_root = resolve_lora_roots(str(cfg["drive_root"]), str(cfg["lora_root"]))
    drive_root.mkdir(parents=True, exist_ok=True)
    lora_root.mkdir(parents=True, exist_ok=True)
    work_base = pathlib.Path("/content/lora_work")
    proj_work = work_base / project_name
    proj_work.mkdir(parents=True, exist_ok=True)
    pid_path, exit_path, log_path = proj_work / "train.pid", proj_work / "train.exit", proj_work / "train.log"
    alive, old_pid = read_train_pid(proj_work)
    if alive:
        print(f"Training already running for {project_name} (pid={old_pid})", file=sys.stderr)
        return 1
    archive_path = pathlib.Path(str(cfg["archive_path"]))
    _assemble_archive(archive_path, cfg.get("part_paths"))
    proj_dir = lora_root / project_name
    with tarfile.open(archive_path, "r:gz") as tf:
        extract_tar_safe(tf, proj_dir)
    archive_path.unlink(missing_ok=True)
    tr_path = _stage_toml_and_pkg(proj_dir, proj_work, work_base, cfg)
    tuning_path = pathlib.Path("/content/workbench_tuning.json")
    atomic_write_tuning(tuning_path, int(str(cfg["min_free_vram_mib"])))
    exit_path.unlink(missing_ok=True)
    sup_arg = json.dumps(
        {
            "cmd": _build_train_cmd(cfg, proj_dir, drive_root, tr_path, work_base, tuning_path),
            "py_path": work_base.as_posix(),
            "log": log_path.as_posix(),
            "pid": pid_path.as_posix(),
            "exit": exit_path.as_posix(),
        }
    )
    proc = subprocess.Popen(
        [sys.executable, "-m", "_wb_remote.train_supervisor", sup_arg],
        cwd=work_base.as_posix(),
        env={**os.environ, "PYTHONPATH": work_base.as_posix()},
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
        print(f"Training exited immediately with code {rc_val}:\n{tail}", file=sys.stderr)
        return rc_val
    print(json.dumps({"trainPid": train_pid, "projectName": project_name, "logPath": log_path.as_posix()}), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
