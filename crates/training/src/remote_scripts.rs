use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use serde_json::Value;

use crate::error::TrainingError;

pub const DEFAULT_DRIVE_ROOT: &str = "/content/drive/MyDrive/ComfyUI_Cloud";
pub const DEFAULT_LORA_CLOUD_ROOT: &str = "/content/drive/MyDrive/ComfyUI_Cloud/lora";

const SETUP_TRAIN_ENV_PY: &str =
    include_str!("../../../python/workbench_worker/colab/remote/setup_train_env.py");
const RUN_TRAIN_PY: &str =
    include_str!("../../../python/workbench_worker/colab/remote/run_train.py");
const RUNTIME_PROBE_PY: &str =
    include_str!("../../../python/workbench_worker/colab/remote/runtime_probe.py");

#[must_use]
pub fn default_lora_root(drive_root: &str) -> String {
    let trimmed = drive_root.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        DEFAULT_LORA_CLOUD_ROOT.to_owned()
    } else {
        format!("{trimmed}/lora")
    }
}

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
#[allow(clippy::too_many_lines)]
pub fn build_probe_script(
    project: &str,
    base_model: &str,
    drive_root: &str,
    lora_root: &str,
) -> String {
    let work_dir = format!("/content/lora_work/{project}");
    let proj_dir = format!("{lora_root}/projects/{project}");
    format!(
        r#"import json, os, pathlib, subprocess, tomllib, urllib.request
drive_root = {drive_root:?}
base_model = {base_model:?}
work_dir = {work_dir:?}
proj_dir = {proj_dir:?}
drive_ok = os.path.isdir(drive_root) or (
    (drive_root == "/content/drive/MyDrive" or drive_root.startswith("/content/drive/MyDrive/"))
    and os.path.isdir("/content/drive/MyDrive")
)
venv_ok = pathlib.Path("/content/lora_train_venv/bin/accelerate").is_file()
sd_ok = pathlib.Path("/content/sd-scripts/sdxl_train_network.py").is_file()
base_path = ""
if base_model:
    for cand in (
        pathlib.Path("/content/models_nvme/checkpoints") / base_model,
        pathlib.Path(drive_root) / "models" / "checkpoints" / base_model,
    ):
        if cand.is_file():
            base_path = str(cand)
            break
gpu_name, used_mib, free_mib, total_mib = "", 0, 0, 0
try:
    out = subprocess.check_output(
        ["nvidia-smi", "--query-gpu=name,memory.used,memory.free,memory.total", "--format=csv,noheader,nounits"],
        text=True,
    ).strip().splitlines()[0]
    parts = [p.strip() for p in out.split(",")]
    if len(parts) == 4:
        gpu_name, used_mib, free_mib, total_mib = parts[0], int(parts[1]), int(parts[2]), int(parts[3])
except Exception:
    pass
comfy_running, comfy_queue = False, 0
try:
    with urllib.request.urlopen("http://127.0.0.1:8188/queue", timeout=1.5) as resp:
        q = json.loads(resp.read())
    comfy_running = True
    comfy_queue = len(q.get("queue_running", [])) + len(q.get("queue_pending", []))
except Exception:
    pass
w = pathlib.Path(work_dir)
pid_file, exit_file = w / "train.pid", w / "train.exit"
train_pid, train_running = None, False
if pid_file.is_file() and not exit_file.is_file():
    try:
        cand_pid = int(pid_file.read_text().strip())
        if pathlib.Path(f"/proc/{{cand_pid}}").exists():
            train_pid, train_running = cand_pid, True
    except Exception:
        pass
ckpts = []
ckpt_dir = pathlib.Path(proj_dir) / "04_output" / "checkpoints"
if ckpt_dir.is_dir():
    ckpts = [
        p.name
        for p in sorted(
            ckpt_dir.glob("*.safetensors"),
            key=lambda p: (p.stat().st_mtime, p.name),
            reverse=True,
        )
    ]
target_epochs, target_steps = None, None
for cfg_p in (w / "output" / "train_config.toml", pathlib.Path(proj_dir) / "04_output" / "train_config.toml"):
    if cfg_p.is_file():
        try:
            cfg_data = tomllib.loads(cfg_p.read_text(encoding="utf-8"))
            train_args = cfg_data.get("training_arguments", {{}})
            raw_ep = train_args.get("max_train_epochs")
            if isinstance(raw_ep, int) and not isinstance(raw_ep, bool):
                target_epochs = raw_ep
            raw_st = train_args.get("max_train_steps")
            if isinstance(raw_st, int) and not isinstance(raw_st, bool):
                target_steps = raw_st
            if target_epochs is not None or target_steps is not None:
                break
        except Exception:
            pass
proj_toml = pathlib.Path(proj_dir) / "project.toml"
if target_steps is None and proj_toml.is_file():
    try:
        raw_st = tomllib.loads(proj_toml.read_text(encoding="utf-8")).get("target_steps")
        if isinstance(raw_st, int) and not isinstance(raw_st, bool):
            target_steps = raw_st
    except Exception:
        pass
train_log_head, train_log_tail = "", ""
log_p = w / "train.log"
if log_p.is_file():
    size = log_p.stat().st_size
    with log_p.open("rb") as fh:
        train_log_head = fh.read(min(size, 8192)).decode("utf-8", errors="replace")
        fh.seek(max(0, size - 131072))
        train_log_tail = fh.read(131072).decode("utf-8", errors="replace")
print("LORA_PROBE_BEGIN")
print(json.dumps({{
    "sessionOnline": True,
    "driveMounted": drive_ok,
    "venvReady": venv_ok,
    "sdScriptsReady": sd_ok,
    "baseModelReady": bool(base_path),
    "baseModelPath": base_path,
    "gpuName": gpu_name,
    "vramUsedMiB": used_mib,
    "vramFreeMiB": free_mib,
    "vramTotalMiB": total_mib,
    "comfyRunning": comfy_running,
    "comfyQueueRunning": comfy_queue,
    "trainRunning": train_running,
    "trainPid": train_pid,
    "remoteCheckpoints": ckpts,
    "trainTargetEpochs": target_epochs,
    "trainTargetSteps": target_steps,
    "trainLogHead": train_log_head,
    "trainLogTail": train_log_tail,
}}))
print("LORA_PROBE_END")
"#
    )
}

#[must_use]
pub fn build_setup_train_env_script() -> String {
    SETUP_TRAIN_ENV_PY.to_owned()
}

#[must_use]
pub fn build_extract_dataset_script(
    remote_tar_path: &str,
    part_paths: &[String],
    project_dir: &str,
) -> String {
    let parts_json = serde_json::to_string(part_paths).unwrap_or_else(|_| "[]".to_owned());
    format!(
        r#"import json, pathlib, shutil, tarfile

tar_file = pathlib.Path({remote_tar_path:?})
part_paths = [pathlib.Path(p) for p in json.loads({parts_json:?})]
if part_paths:
    tar_file.parent.mkdir(parents=True, exist_ok=True)
    with tar_file.open("wb") as dst_fh:
        for part in part_paths:
            dst_fh.write(part.read_bytes())
            part.unlink(missing_ok=True)

dst = pathlib.Path({project_dir:?})
dst.mkdir(parents=True, exist_ok=True)
subset_dir = dst / "02_dataset" / "1_subject"
if subset_dir.is_dir():
    shutil.rmtree(subset_dir)
dst_resolved = dst.resolve()
with tarfile.open(tar_file, "r:gz") as tf:
    for member in tf.getmembers():
        target = (dst_resolved / member.name).resolve()
        if not target.is_relative_to(dst_resolved):
            raise RuntimeError(f"Unsafe tar member path: {{member.name}}")
        if member.issym() or member.islnk():
            continue
        tf.extract(member, dst_resolved)
tar_file.unlink(missing_ok=True)
print("LORA_EXTRACT_OK")
"#
    )
}

#[derive(Debug, Clone, Copy)]
pub struct KernelTrainLaunchSpec<'a> {
    pub project: &'a str,
    pub drive_root: &'a str,
    pub lora_root: &'a str,
    pub base_model: &'a str,
    pub steps_per_epoch: u32,
    pub max_train_epochs: u32,
    pub total_steps: u32,
    pub model_url: Option<&'a str>,
    pub model_sha256: Option<&'a str>,
    pub resume: bool,
}

#[must_use]
pub fn build_kernel_train_code(spec: &KernelTrainLaunchSpec<'_>) -> String {
    let work_dir = format!("/content/lora_work/{}", spec.project);
    let proj_dir = format!("{}/projects/{}", spec.lora_root, spec.project);
    let train_cfg = format!("{proj_dir}/04_output/train_config.toml");
    let steps_per_epoch = spec.steps_per_epoch.to_string();
    let max_train_epochs = spec.max_train_epochs.to_string();
    let total_steps = spec.total_steps.to_string();
    let mut cli_args = vec![
        "--project-dir".to_owned(),
        proj_dir,
        "--drive-root".to_owned(),
        spec.drive_root.to_owned(),
        "--train-config".to_owned(),
        train_cfg,
        "--base-model".to_owned(),
        spec.base_model.to_owned(),
        "--steps-per-epoch".to_owned(),
        steps_per_epoch,
        "--max-train-epochs".to_owned(),
        max_train_epochs,
        "--total-steps".to_owned(),
        total_steps,
    ];
    if let Some(url) = spec.model_url.map(str::trim).filter(|s| !s.is_empty()) {
        cli_args.push("--model-url".to_owned());
        cli_args.push(url.to_owned());
    }
    if let Some(sha) = spec.model_sha256.map(str::trim).filter(|s| !s.is_empty()) {
        cli_args.push("--model-sha256".to_owned());
        cli_args.push(sha.to_owned());
    }
    if spec.resume {
        cli_args.push("--resume".to_owned());
    }
    let args_json = serde_json::to_string(&cli_args).unwrap_or_else(|_| "[]".to_owned());
    let run_b64 = BASE64_STD.encode(RUN_TRAIN_PY.as_bytes());
    let probe_b64 = BASE64_STD.encode(RUNTIME_PROBE_PY.as_bytes());
    format!(
        r#"import base64, json, os, pathlib, subprocess, sys
tc_root = pathlib.Path("/content/lora_work/_toolchain")
remote_pkg = tc_root / "workbench_worker" / "colab" / "remote"
remote_pkg.mkdir(parents=True, exist_ok=True)
for pkg in (tc_root / "workbench_worker", tc_root / "workbench_worker" / "colab", remote_pkg):
    (pkg / "__init__.py").write_text("", encoding="utf-8")
(remote_pkg / "runtime_probe.py").write_bytes(base64.b64decode({probe_b64:?}))
(remote_pkg / "run_train.py").write_bytes(base64.b64decode({run_b64:?}))

w = pathlib.Path({work_dir:?})
w.mkdir(parents=True, exist_ok=True)
for stale in ("train.exit", "train.exit.tmp", "train.pid"):
    (w / stale).unlink(missing_ok=True)
argv = [sys.executable, "-m", "workbench_worker.colab.remote.run_train", *json.loads({args_json:?})]
env = os.environ.copy()
env["PYTHONPATH"] = str(tc_root) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
log_f = (w / "train.log").open("wb")
proc = subprocess.Popen(argv, stdout=log_f, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, env=env, start_new_session=True)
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
chunk, head, next_off = "", "", offset
if log_p.is_file():
    size = log_p.stat().st_size
    with log_p.open("rb") as fh:
        start = max(0, size - tail_bytes) if (offset == 0 and size > tail_bytes) else min(offset, size)
        if offset == 0 and start > 0:
            head = fh.read(min(start, 8192)).decode("utf-8", errors="replace")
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
print(json.dumps({{"running": running, "pid": pid, "exitCode": exit_code, "nextOffset": next_off, "head": head, "chunk": chunk}}))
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
