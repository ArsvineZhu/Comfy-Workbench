use serde_json::Value;

use crate::error::TrainingError;

pub const DEFAULT_DRIVE_ROOT: &str = "/content/drive/MyDrive/ComfyUI_Workbench";
pub const DEFAULT_LORA_CLOUD_ROOT: &str = "/content/drive/MyDrive/ComfyUI_Workbench/lora";

pub fn parse_marker_json(
    output: &str,
    begin_marker: &str,
    end_marker: &str,
    label: &str,
) -> Result<Value, TrainingError> {
    let start = output.find(begin_marker).ok_or_else(|| {
        TrainingError::Internal(format!(
            "Remote {label} output missing '{begin_marker}' marker"
        ))
    })?;
    let after_begin = &output[start + begin_marker.len()..];
    let end = after_begin.find(end_marker).ok_or_else(|| {
        TrainingError::Internal(format!(
            "Remote {label} output missing '{end_marker}' marker"
        ))
    })?;
    let payload = after_begin[..end].trim();
    serde_json::from_str::<Value>(payload).map_err(TrainingError::from)
}

#[must_use]
pub fn build_probe_script(
    project: &str,
    base_model: &str,
    drive_root: &str,
    lora_root: &str,
) -> String {
    let work_dir = format!("/content/lora_work/{project}");
    let proj_dir = format!("{lora_root}/projects/{project}");
    format!(
        r#"import json, os, pathlib, subprocess
drive_root = {drive_root:?}
base_model = {base_model:?}
work_dir = {work_dir:?}
proj_dir = {proj_dir:?}
drive_ok = os.path.isdir(drive_root)
venv_ok = pathlib.Path("/content/lora_train_venv/bin/accelerate").is_file()
sd_ok = pathlib.Path("/content/sd-scripts/sdxl_train_network.py").is_file()
gpu_name, total_mib = "", 0
try:
    out = subprocess.check_output(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], text=True).strip().splitlines()[0]
    parts = [p.strip() for p in out.split(",")]
    if len(parts) == 2:
        gpu_name, total_mib = parts[0], int(parts[1])
except Exception:
    pass
print("LORA_PROBE_BEGIN")
print(json.dumps({{"driveMounted": drive_ok, "venvReady": venv_ok, "sdScriptsReady": sd_ok, "gpuName": gpu_name, "vramTotalMiB": total_mib}}))
print("LORA_PROBE_END")
"#
    )
}

#[must_use]
pub fn build_setup_train_env_script(drive_root: &str, lora_root: &str) -> String {
    format!(
        r#"import subprocess, sys
script = "{lora_root}/toolchain/python/workbench_worker/colab/remote/setup_train_env.py"
rc = subprocess.call([sys.executable, script, "--drive-root", {drive_root:?}])
if rc != 0:
    raise SystemExit(rc)
"#
    )
}

#[must_use]
pub fn build_extract_dataset_script(remote_tar_path: &str, project_dir: &str) -> String {
    format!(
        r#"import pathlib, tarfile
dst = pathlib.Path({project_dir:?})
dst.mkdir(parents=True, exist_ok=True)
with tarfile.open({remote_tar_path:?}, "r:gz") as tf:
    tf.extractall(dst, filter="data")
print("LORA_EXTRACT_OK")
"#
    )
}

#[must_use]
pub fn build_kernel_train_code(
    project: &str,
    preset: &str,
    drive_root: &str,
    lora_root: &str,
    resume: bool,
    target_steps: Option<u32>,
) -> String {
    let work_dir = format!("/content/lora_work/{project}");
    let proj_dir = format!("{lora_root}/projects/{project}");
    let run_py = format!("{lora_root}/toolchain/python/workbench_worker/colab/remote/run_train.py");
    let mut args = vec![
        "/usr/bin/python3".to_owned(),
        run_py,
        "--project-dir".to_owned(),
        proj_dir,
        "--drive-root".to_owned(),
        drive_root.to_owned(),
        "--preset".to_owned(),
        preset.to_owned(),
    ];
    if let Some(steps) = target_steps {
        args.push("--target-steps".to_owned());
        args.push(steps.to_string());
    }
    if resume {
        args.push("--resume".to_owned());
    }
    let argv_json = serde_json::to_string(&args).unwrap_or_else(|_| "[]".to_owned());
    format!(
        r#"import json, pathlib, subprocess, time
w = pathlib.Path({work_dir:?})
w.mkdir(parents=True, exist_ok=True)
for stale in ("train.exit", "train.exit.tmp", "train.pid"):
    (w / stale).unlink(missing_ok=True)
argv = json.loads({argv_json:?})
log_f = (w / "train.log").open("wb")
proc = subprocess.Popen(argv, stdout=log_f, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)
(w / "train.pid").write_text(str(proc.pid), encoding="utf-8")
print(f"LORA_DETACHED_PID {{proc.pid}}", flush=True)
rc = 1
try:
    rc = proc.wait()
finally:
    log_f.close()
tmp = w / "train.exit.tmp"
tmp.write_text(str(rc), encoding="utf-8")
tmp.replace(w / "train.exit")
"#
    )
}

#[must_use]
pub fn build_poll_script(project: &str, byte_offset: u64, tail_bytes: u64) -> String {
    let work_dir = format!("/content/lora_work/{project}");
    format!(
        r#"import json, pathlib
w = pathlib.Path({work_dir:?})
log_p, pid_p, exit_p = w / "train.log", w / "train.pid", w / "train.exit"
offset, tail_bytes = {byte_offset}, {tail_bytes}
chunk, next_off = "", offset
if log_p.is_file():
    size = log_p.stat().st_size
    with log_p.open("rb") as fh:
        start = max(0, size - tail_bytes) if (offset == 0 and size > tail_bytes) else min(offset, size)
        fh.seek(start)
        chunk = fh.read(65536).decode("utf-8", errors="replace")
        next_off = fh.tell()
running, pid, exit_code = False, None, None
if exit_p.is_file():
    try:
        exit_code = int(exit_p.read_text().strip())
    except Exception:
        exit_code = 1
elif pid_p.is_file():
    try:
        pid = int(pid_p.read_text().strip())
        running = pathlib.Path(f"/proc/{{pid}}").exists()
    except Exception:
        pass
print("LORA_POLL_BEGIN")
print(json.dumps({{"running": running, "pid": pid, "exitCode": exit_code, "nextOffset": next_off, "chunk": chunk}}))
print("LORA_POLL_END")
"#
    )
}

#[must_use]
pub fn build_stop_train_script(project: &str) -> String {
    let pid_file = format!("/content/lora_work/{project}/train.pid");
    format!(
        r"import os, pathlib, signal
p = pathlib.Path({pid_file:?})
if p.is_file():
    try:
        os.kill(int(p.read_text().strip()), signal.SIGTERM)
    except Exception:
        pass
"
    )
}

#[must_use]
pub fn build_deploy_lora_script(
    project: &str,
    drive_root: &str,
    lora_root: &str,
    checkpoint_name: Option<&str>,
) -> String {
    let ckpt_dir = format!("{lora_root}/projects/{project}/04_output/checkpoints");
    let dest_dir = format!("{drive_root}/models/loras");
    let chosen = checkpoint_name.unwrap_or("");
    format!(
        r#"import json, pathlib, shutil
src_dir = pathlib.Path({ckpt_dir:?})
dst_dir = pathlib.Path({dest_dir:?})
dst_dir.mkdir(parents=True, exist_ok=True)
chosen = {chosen:?}
if chosen:
    src = src_dir / chosen
else:
    cands = sorted(src_dir.glob("*.safetensors"), key=lambda p: p.stat().st_mtime)
    src = cands[-1] if cands else None
if src is None or not src.is_file():
    raise SystemExit("No trained .safetensors checkpoint found")
dst = dst_dir / src.name
shutil.copy2(src, dst)
print("LORA_DEPLOY_BEGIN")
print(json.dumps({{"deployed": src.name}}))
print("LORA_DEPLOY_END")
"#
    )
}
