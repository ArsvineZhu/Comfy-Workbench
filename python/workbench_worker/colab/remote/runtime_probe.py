from __future__ import annotations

import contextlib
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
    resolved = tuning_path or pathlib.Path(os.environ.get("WORKBENCH_TUNING_PATH", str(DEFAULT_TUNING_PATH)))
    if not resolved.is_file():
        return {}
    if not isinstance(raw := json.loads(resolved.read_text(encoding="utf-8")), dict):
        raise ValueError(f"Expected JSON object in {resolved}")
    return {str(k): v for k, v in cast("dict[object, object]", raw).items()}


def resolve_tuning_int(tuning: dict[str, object], *keys: str, explicit: int | None = None) -> int:
    if explicit is not None:
        if explicit <= 0:
            raise ValueError(f"Expected positive integer for {keys[0] if keys else 'tuning parameter'}")
        return explicit
    for key in keys:
        if isinstance(val := tuning.get(key), int) and not isinstance(val, bool) and val > 0:
            return val
    raise ValueError(f"Missing required positive integer tuning parameter ({'/'.join(keys)}) in workbench_tuning.json")


def vram_tier(gpu_vram_mib: int | None, *, high_vram_mib: int, ultra_vram_mib: int) -> str:
    if gpu_vram_mib is None or gpu_vram_mib < high_vram_mib:
        return "standard"
    return "high-vram" if gpu_vram_mib < ultra_vram_mib else "ultra-vram"


def query_free_vram_mib() -> int:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"], text=True
        )
        return max((int(ln.strip()) for ln in out.splitlines() if ln.strip()), default=0)
    except (OSError, ValueError, subprocess.SubprocessError):
        return 0


def query_gpu_info() -> tuple[str, int]:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], text=True
        )
    except (OSError, ValueError, subprocess.SubprocessError):
        return "unknown", 0
    best_name = "unknown"
    best_mib = 0
    for raw_line in out.splitlines():
        if "," in (line := raw_line.strip()):
            name_p, mib_p = line.rsplit(",", 1)
            with contextlib.suppress(ValueError):
                if (mib := int(mib_p.strip())) > best_mib:
                    best_name = name_p.strip() or "unknown"
                    best_mib = mib
    return best_name, best_mib


def _find_comfy_process() -> tuple[int, list[str], str] | None:
    if not (proc_root := pathlib.Path("/proc")).is_dir():
        return None
    for entry in proc_root.iterdir():
        if entry.name.isdigit():
            with contextlib.suppress(OSError):
                args = [
                    p.decode("utf-8", errors="replace") for p in (entry / "cmdline").read_bytes().split(b"\x00") if p
                ]
                if any("ComfyUI/main.py" in a or (a.endswith("/main.py") and "ComfyUI" in "".join(args)) for a in args):
                    return int(entry.name), args, os.readlink(entry / "cwd")
    return None


def ensure_vram_handoff(*, min_free_vram_mib: int, comfy_port: int = 8188) -> tuple[list[str], str] | None:
    if min_free_vram_mib <= 0:
        raise ValueError("min_free_vram_mib must be positive.")
    if query_free_vram_mib() >= min_free_vram_mib:
        return None
    base_url = f"http://127.0.0.1:{comfy_port}"
    q_req = urllib.request.Request(f"{base_url}/queue", headers={"User-Agent": _GOOGLE_AGENT_UA})
    with contextlib.suppress(urllib.error.URLError), urllib.request.urlopen(q_req, timeout=2.0) as resp:
        if json.loads(resp.read()).get("queue_running", []):
            raise RuntimeError("ComfyUI is currently executing generation jobs; wait for completion before training.")
    body = json.dumps({"unload_models": True, "free_memory": True}).encode("utf-8")
    f_req = urllib.request.Request(
        f"{base_url}/free",
        data=body,
        headers={"Content-Type": "application/json", "User-Agent": _GOOGLE_AGENT_UA},
        method="POST",
    )
    with contextlib.suppress(OSError, urllib.error.URLError):
        with urllib.request.urlopen(f_req, timeout=5.0):
            pass
        time.sleep(2.0)
    if query_free_vram_mib() >= min_free_vram_mib or (comfy_proc := _find_comfy_process()) is None:
        return None
    pid, saved_args, saved_cwd = comfy_proc
    print(f"[run_train] Freeing GPU VRAM from ComfyUI (pid={pid}, free={query_free_vram_mib()} MiB)...", flush=True)
    os.kill(pid, signal.SIGTERM)
    deadline = time.monotonic() + 8.0
    while time.monotonic() < deadline and pathlib.Path(f"/proc/{pid}").exists():
        time.sleep(0.3)
    if pathlib.Path(f"/proc/{pid}").exists():
        os.kill(pid, getattr(signal, "SIGKILL", signal.SIGTERM))
        time.sleep(1.0)
    for _ in range(15):
        if query_free_vram_mib() >= min_free_vram_mib:
            break
        time.sleep(1.0)
    print(f"[run_train] VRAM ready: {query_free_vram_mib()} MiB free", flush=True)
    return saved_args, saved_cwd


def restore_comfy(saved: tuple[list[str], str] | None) -> None:
    if saved is not None and _find_comfy_process() is None:
        print("[run_train] Restoring ComfyUI process...", flush=True)
        with pathlib.Path("/content/comfyui.log").open("ab") as fh:
            subprocess.Popen(
                saved[0],
                cwd=saved[1],
                stdin=subprocess.DEVNULL,
                stdout=fh,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )


def probe_venv_torch(venv_python: pathlib.Path) -> str:
    if not venv_python.is_file():
        return "venv=missing"
    snip = (
        "import json, torch; print(json.dumps({'torch': torch.__version__, 'cuda': torch.version.cuda, "
        "'flash_sdp': bool(torch.backends.cuda.flash_sdp_enabled()), "
        "'tf32': bool(torch.backends.cuda.matmul.allow_tf32)}))"
    )
    try:
        proc = subprocess.run([str(venv_python), "-c", snip], capture_output=True, text=True, timeout=15.0, check=False)
        if proc.returncode != 0 or not proc.stdout.strip():
            return "torch=probe-failed"
        if not isinstance(raw := json.loads(proc.stdout.strip().splitlines()[-1]), dict):
            return "torch=probe-invalid"
        i = cast("dict[str, object]", raw)
        return f"torch={i.get('torch')} cuda={i.get('cuda')} flash_sdp={i.get('flash_sdp')} tf32={i.get('tf32')}"
    except (OSError, ValueError, subprocess.SubprocessError):
        return "torch=probe-error"
