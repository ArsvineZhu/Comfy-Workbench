"""Remote Python script builders executed inside Colab runtimes for LoRA training."""

from __future__ import annotations

_PROBE_TEMPLATE = r"""import json, os, pathlib, re, subprocess, tomllib, urllib.request
drive_root = __DRIVE_ROOT__
base_model = __BASE_MODEL__
work_dir = __WORK_DIR__
proj_dir = __PROJ_DIR__
drive_ok = os.path.isdir(drive_root)
venv_ok = pathlib.Path("/content/lora_train_venv/bin/accelerate").is_file()
sd_ok = pathlib.Path("/content/sd-scripts/sdxl_train_network.py").is_file()
base_path = ""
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
        if pathlib.Path(f"/proc/{cand_pid}").exists():
            train_pid, train_running = cand_pid, True
    except Exception:
        pass
ckpts = []
ckpt_dir = pathlib.Path(proj_dir) / "04_output" / "checkpoints"
if ckpt_dir.is_dir():
    ckpts = sorted(p.name for p in ckpt_dir.glob("*.safetensors"))
target_epochs, target_steps = None, None
for cfg_p in (w / "output" / "train_config.toml", pathlib.Path(proj_dir) / "04_output" / "train_config.toml"):
    if cfg_p.is_file():
        try:
            cfg_data = tomllib.loads(cfg_p.read_text(encoding="utf-8"))
            raw_ep = cfg_data.get("training_arguments", {}).get("max_train_epochs")
            if isinstance(raw_ep, int) and not isinstance(raw_ep, bool):
                target_epochs = raw_ep
                break
        except Exception:
            pass
proj_toml = pathlib.Path(proj_dir) / "project.toml"
if proj_toml.is_file():
    try:
        raw_st = tomllib.loads(proj_toml.read_text(encoding="utf-8")).get("target_steps")
        if isinstance(raw_st, int) and not isinstance(raw_st, bool):
            target_steps = raw_st
    except Exception:
        pass
progress = None
log_p = w / "train.log"
if log_p.is_file():
    size = log_p.stat().st_size
    with log_p.open("rb") as fh:
        head_txt = fh.read(min(size, 8192)).decode("utf-8", errors="replace")
        fh.seek(max(0, size - 131072))
        tail_txt = fh.read(131072).decode("utf-8", errors="replace")
    resumed, resume_base = False, 0
    cur_ep, tot_ep = None, target_epochs
    sess_step, tot_steps, sec_per_it, avr_loss = 0, 0, None, None
    m_res = re.search(r"\[run_train\] Resuming .*\(step (\d+)/(\d+)\)\s*->\s*epoch (\d+)", head_txt)
    if m_res:
        resumed, resume_base, cur_ep = True, int(m_res.group(1)), int(m_res.group(3))
    combined_txt = head_txt + "\n" + tail_txt
    for seg in re.split(r"[\r\n]+", combined_txt):
        m_ep = re.match(r"^\s*epoch (\d+)/(\d+)\b", seg)
        if m_ep:
            cur_ep, tot_ep = int(m_ep.group(1)), int(m_ep.group(2))
        m_tot = re.search(r"total optimization steps[^:]*:\s*(\d+)", seg)
        if m_tot:
            tot_steps = int(m_tot.group(1))
        m_st = re.search(r"steps:\s*\d+%\|[^|]*\|\s*(\d+)/(\d+)\s*\[([^\]]*)\]", seg)
        if m_st:
            sess_step, tot_steps = int(m_st.group(1)), int(m_st.group(2))
            inner = m_st.group(3)
            m_sp = re.search(r"([0-9]+(?:\.[0-9]+)?)\s*(s/it|it/s)", inner)
            if m_sp:
                val = float(m_sp.group(1))
                sec_per_it = val if m_sp.group(2) == "s/it" else (1.0 / val if val > 0 else None)
            m_ls = re.search(r"avr_loss=([0-9.eE+-]+)", inner)
            if m_ls:
                avr_loss = float(m_ls.group(1))
    ep_inc = re.findall(r"epoch is incremented\.[\s\S]{0,120}?\bepoch:\s*(\d+)", combined_txt)
    if ep_inc:
        cur_ep = int(ep_inc[-1])
    if tot_steps > 0 or cur_ep is not None or sess_step > 0:
        cum = min(tot_steps, resume_base + sess_step) if tot_steps > 0 else resume_base + sess_step
        pct = round(100.0 * cum / tot_steps, 1) if tot_steps > 0 else 0.0
        eta = round(max(0, tot_steps - cum) * sec_per_it) if sec_per_it is not None and tot_steps > 0 else None
        progress = {
            "resumed": resumed, "resumeBaseStep": resume_base, "sessionStep": sess_step,
            "cumulativeStep": cum, "totalSteps": tot_steps, "currentEpoch": cur_ep,
            "totalEpochs": tot_ep, "percent": pct,
            "secPerIt": round(sec_per_it, 3) if sec_per_it is not None else None,
            "avrLoss": avr_loss, "etaSeconds": eta,
        }
print("LORA_PROBE_BEGIN")
print(json.dumps({
    "sessionOnline": True, "driveMounted": drive_ok, "venvReady": venv_ok, "sdScriptsReady": sd_ok,
    "baseModelReady": bool(base_path), "baseModelPath": base_path, "gpuName": gpu_name,
    "vramUsedMiB": used_mib, "vramFreeMiB": free_mib, "vramTotalMiB": total_mib,
    "comfyRunning": comfy_running, "comfyQueueRunning": comfy_queue,
    "trainRunning": train_running, "trainPid": train_pid, "remoteCheckpoints": ckpts,
    "trainTargetEpochs": target_epochs, "trainTargetSteps": target_steps, "trainProgress": progress,
}))
print("LORA_PROBE_END")
"""

_POLL_TEMPLATE = r"""import json, pathlib, re
w = pathlib.Path(__WORK_DIR__)
log_p, pid_p, exit_p, kernel_p = w / "train.log", w / "train.pid", w / "train.exit", w / "train.kernel"
offset, tail_bytes = __BYTE_OFFSET__, __TAIL_BYTES__
chunk, next_off = "", offset
if log_p.is_file():
    size = log_p.stat().st_size
    prefix_lines = []
    with log_p.open("rb") as fh:
        read_start = max(0, size - tail_bytes) if (offset == 0 and size > tail_bytes) else min(offset, size)
        fh.seek(read_start)
        chunk = fh.read(65536).decode("utf-8", errors="replace")
        next_off = fh.tell()
        if offset == 0 and size > tail_bytes and tail_bytes > 0:
            fh.seek(0)
            head_txt = fh.read(min(read_start, 4096)).decode("utf-8", errors="replace")
            tot_ep = None
            for ln in head_txt.splitlines():
                if "[run_train] Resuming " in ln:
                    prefix_lines.append(ln.strip())
                    m_tot_ep = re.search(r": epoch \d+/(\d+)\b", ln)
                    if m_tot_ep:
                        tot_ep = int(m_tot_ep.group(1))
                    break
            has_ep = any(re.match(r"^\s*epoch \d+/\d+\b", s) for s in re.split(r"[\r\n]+", chunk)) or bool(
                re.search(r"epoch is incremented\.[\s\S]{0,120}?\bepoch:\s*\d+", chunk)
            )
            if not has_ep:
                scan_from = max(0, read_start - 262144)
                fh.seek(scan_from)
                pre_txt = fh.read(read_start - scan_from).decode("utf-8", errors="replace")
                ep_inc = re.findall(r"epoch is incremented\.[\s\S]{0,120}?\bepoch:\s*(\d+)", pre_txt)
                if ep_inc:
                    prefix_lines.append(f"epoch {ep_inc[-1]}/{tot_ep}" if tot_ep else f"epoch {ep_inc[-1]}")
                else:
                    eps = [s.strip() for s in re.split(r"[\r\n]+", pre_txt) if re.match(r"^\s*epoch \d+/\d+\b", s)]
                    if eps:
                        prefix_lines.append(eps[-1])
    if prefix_lines:
        chunk = "\n".join(prefix_lines[:2]) + "\n" + chunk
pid, running, exit_code = None, False, None
kid = kernel_p.read_text(encoding="utf-8", errors="replace").strip() if kernel_p.is_file() else ""
if exit_p.is_file():
    try:
        exit_code = int(exit_p.read_text().strip())
    except Exception:
        exit_code = 1
elif pid_p.is_file():
    try:
        pid = int(pid_p.read_text().strip())
        running = pathlib.Path(f"/proc/{pid}").exists()
    except Exception:
        pass
out = {"running": running, "pid": pid, "exitCode": exit_code, "nextOffset": next_off, "chunk": chunk, "kernelId": kid}
print("LORA_POLL_BEGIN")
print(json.dumps(out))
print("LORA_POLL_END")
"""


def build_probe_script(*, work_dir: str, proj_dir: str, drive_root: str, base_model: str) -> str:
    """Build remote readiness and live training progress probe script."""
    return (
        _PROBE_TEMPLATE.replace("__WORK_DIR__", repr(work_dir))
        .replace("__PROJ_DIR__", repr(proj_dir))
        .replace("__DRIVE_ROOT__", repr(drive_root))
        .replace("__BASE_MODEL__", repr(base_model))
    )


def build_poll_script(*, work_dir: str, byte_offset: int, tail_bytes: int) -> str:
    """Build remote incremental log polling script with resume-context preservation."""
    return (
        _POLL_TEMPLATE.replace("__WORK_DIR__", repr(work_dir))
        .replace("__BYTE_OFFSET__", str(int(byte_offset)))
        .replace("__TAIL_BYTES__", str(int(tail_bytes)))
    )


def build_kernel_runner_code(*, work_dir: str, argv: list[str] | None = None, watch_pid: int | None = None) -> str:
    """Build remote script executed synchronously inside an active Jupyter kernel."""
    prelude = f"""import pathlib, re, subprocess, time
w = pathlib.Path({work_dir!r})
w.mkdir(parents=True, exist_ok=True)
kid = ""
try:
    from ipykernel.connect import get_connection_file
    m = re.search(r"kernel-([0-9a-f-]+)\\.json$", pathlib.Path(get_connection_file()).name)
    if m:
        kid = m.group(1)
except Exception:
    pass
(w / "train.kernel").write_text(kid, encoding="utf-8")
"""
    if argv is not None:
        body = f"""for stale in ("train.exit", "train.exit.tmp", "train.pid"):
    (w / stale).unlink(missing_ok=True)
log_f = (w / "train.log").open("wb")
proc = subprocess.Popen(
    {argv!r}, stdout=log_f, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True
)
(w / "train.pid").write_text(str(proc.pid), encoding="utf-8")
print(f"LORA_DETACHED_PID {{proc.pid}} kernel={{kid}}", flush=True)
started = time.monotonic()
last_hb = started
rc = 1
try:
    while proc.poll() is None:
        time.sleep(1.0)
        now = time.monotonic()
        if now - last_hb >= 30.0:
            print(f"[train-kernel] pid={{proc.pid}} alive={{int(now - started)}}s", flush=True)
            last_hb = now
    rc = proc.wait()
finally:
    log_f.close()
tmp_exit = w / "train.exit.tmp"
tmp_exit.write_text(str(rc), encoding="utf-8")
tmp_exit.replace(w / "train.exit")
print(f"[train-kernel] exited rc={{rc}}", flush=True)
"""
        return prelude + body
    target_pid = int(watch_pid or 0)
    body = f"""print(f"LORA_WATCHDOG_READY {target_pid} kernel={{kid}}", flush=True)
started = time.monotonic()
last_hb = started
while not (w / "train.exit").is_file() and pathlib.Path(f"/proc/{target_pid}").exists():
    time.sleep(1.0)
    now = time.monotonic()
    if now - last_hb >= 30.0:
        print(f"[train-watchdog] pid={target_pid} alive={{int(now - started)}}s", flush=True)
        last_hb = now
print(f"[train-watchdog] pid={target_pid} finished", flush=True)
"""
    return prelude + body
