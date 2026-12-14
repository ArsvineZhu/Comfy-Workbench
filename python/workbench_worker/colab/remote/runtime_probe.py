"""Remote GPU VRAM detection, ComfyUI VRAM handoff/restore, and PyTorch diagnostics."""

from __future__ import annotations

import json
import os
import pathlib
import signal
import subprocess
import time
import urllib.error
import urllib.request
from typing import cast

DEFAULT_TUNING_PATH = pathlib.Path("/content/workbench_tuning.json")
_GOOGLE_AGENT_UA = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"


def load_remote_tuning(tuning_path: pathlib.Path | None = None) -> dict[str, object]:
    """Load remote `workbench_tuning.json` written by Go host setup when available."""
    resolved = (
        tuning_path
        if tuning_path is not None
        else pathlib.Path(os.environ.get("WORKBENCH_TUNING_PATH", str(DEFAULT_TUNING_PATH)))
    )
    if not resolved.is_file():
        return {}
    raw: object = json.loads(resolved.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"Expected JSON object in {resolved}")
    return {str(k): v for k, v in cast("dict[object, object]", raw).items()}


def resolve_tuning_int(
    tuning: dict[str, object],
    *keys: str,
    explicit: int | None = None,
) -> int:
    if explicit is not None:
        if explicit <= 0:
            raise ValueError(f"Expected positive integer for {keys[0] if keys else 'tuning parameter'}")
        return explicit
    for key in keys:
        val = tuning.get(key)
        if isinstance(val, int) and not isinstance(val, bool) and val > 0:
            return val
    joined = "/".join(keys)
    raise ValueError(f"Missing required positive integer tuning parameter ({joined}) in workbench_tuning.json")


def vram_tier(
    gpu_vram_mib: int | None,
    *,
    high_vram_mib: int,
    ultra_vram_mib: int,
) -> str:
    """Classify GPU VRAM into standard, high-vram, or ultra-vram using configured MiB cutoffs."""
    if gpu_vram_mib is None or gpu_vram_mib < high_vram_mib:
        return "standard"
    if gpu_vram_mib < ultra_vram_mib:
        return "high-vram"
    return "ultra-vram"


def query_free_vram_mib() -> int:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"], text=True
        ).strip()
        return max((int(line.strip()) for line in out.splitlines() if line.strip()), default=0)
    except (OSError, ValueError, subprocess.SubprocessError):
        return 0


def query_gpu_info() -> tuple[str, int]:
    """Return `(gpu_name, total_vram_mib)` for the largest detected GPU, or `('unknown', 0)`."""
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], text=True
        ).strip()
    except (OSError, ValueError, subprocess.SubprocessError):
        return "unknown", 0
    best_name, best_mib = "unknown", 0
    for raw_line in out.splitlines():
        line = raw_line.strip()
        if not line or "," not in line:
            continue
        name_part, mib_part = line.rsplit(",", 1)
        try:
            mib = int(mib_part.strip())
        except ValueError:
            continue
        if mib > best_mib:
            best_mib = mib
            best_name = name_part.strip() or "unknown"
    return best_name, best_mib


def _find_comfy_process() -> tuple[int, list[str], str] | None:
    proc_root = pathlib.Path("/proc")
    if not proc_root.is_dir():
        return None
    for entry in proc_root.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            raw_cmd = (entry / "cmdline").read_bytes()
            if not raw_cmd:
                continue
            args = [part.decode("utf-8", errors="replace") for part in raw_cmd.split(b"\x00") if part]
            if any("ComfyUI/main.py" in a or (a.endswith("/main.py") and "ComfyUI" in "".join(args)) for a in args):
                cwd = os.readlink(entry / "cwd")
                return int(entry.name), args, cwd
        except OSError:
            continue
    return None


def ensure_vram_handoff(*, min_free_vram_mib: int, comfy_port: int = 8188) -> tuple[list[str], str] | None:
    if min_free_vram_mib <= 0:
        raise ValueError("min_free_vram_mib must be positive.")
    if query_free_vram_mib() >= min_free_vram_mib:
        return None
    base_url = f"http://127.0.0.1:{comfy_port}"
    try:
        q_req = urllib.request.Request(f"{base_url}/queue", headers={"User-Agent": _GOOGLE_AGENT_UA})
        with urllib.request.urlopen(q_req, timeout=2.0) as resp:
            queue_data = json.loads(resp.read())
        if queue_data.get("queue_running", []):
            raise RuntimeError("ComfyUI is currently executing generation jobs; wait for completion before training.")
    except urllib.error.URLError:
        pass
    try:
        req = urllib.request.Request(
            f"{base_url}/free",
            data=json.dumps({"unload_models": True, "free_memory": True}).encode("utf-8"),
            headers={"Content-Type": "application/json", "User-Agent": _GOOGLE_AGENT_UA},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5.0):
            pass
        time.sleep(2.0)
    except (OSError, urllib.error.URLError):
        pass
    if query_free_vram_mib() >= min_free_vram_mib:
        return None
    comfy_proc = _find_comfy_process()
    if comfy_proc is None:
        return None
    pid, saved_args, saved_cwd = comfy_proc
    print(f"[run_train] Freeing GPU VRAM from ComfyUI (pid={pid}, free={query_free_vram_mib()} MiB)...", flush=True)
    os.kill(pid, signal.SIGTERM)
    deadline = time.monotonic() + 8.0
    while time.monotonic() < deadline and pathlib.Path(f"/proc/{pid}").exists():
        time.sleep(0.3)
    if pathlib.Path(f"/proc/{pid}").exists():
        sigkill = getattr(signal, "SIGKILL", signal.SIGTERM)
        os.kill(pid, sigkill)
        time.sleep(1.0)
    for _ in range(15):
        if query_free_vram_mib() >= min_free_vram_mib:
            break
        time.sleep(1.0)
    print(f"[run_train] VRAM ready: {query_free_vram_mib()} MiB free", flush=True)
    return saved_args, saved_cwd


def restore_comfy(saved: tuple[list[str], str] | None) -> None:
    if saved is None or _find_comfy_process() is not None:
        return
    args, cwd = saved
    log_path = pathlib.Path("/content/comfyui.log")
    print("[run_train] Restoring ComfyUI process...", flush=True)
    with log_path.open("ab") as fh:
        subprocess.Popen(
            args,
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            stdout=fh,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )


def probe_venv_torch(venv_python: pathlib.Path) -> str:
    if not venv_python.is_file():
        return "venv=missing"
    snippet = (
        "import json, torch; print(json.dumps({"
        "'torch': torch.__version__, 'cuda': torch.version.cuda, "
        "'flash_sdp': bool(torch.backends.cuda.flash_sdp_enabled()), "
        "'tf32': bool(torch.backends.cuda.matmul.allow_tf32)}))"
    )
    try:
        proc = subprocess.run(
            [str(venv_python), "-c", snippet], capture_output=True, text=True, timeout=15.0, check=False
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return "torch=probe-failed"
        raw: object = json.loads(proc.stdout.strip().splitlines()[-1])
        if not isinstance(raw, dict):
            return "torch=probe-invalid"
        info = cast("dict[str, object]", raw)
        return (
            f"torch={info.get('torch')} cuda={info.get('cuda')} "
            f"flash_sdp={info.get('flash_sdp')} tf32={info.get('tf32')}"
        )
    except (OSError, ValueError, subprocess.SubprocessError):
        return "torch=probe-error"
