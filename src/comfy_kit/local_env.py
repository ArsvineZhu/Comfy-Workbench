"""Local ComfyUI environment management (RTX 50-series/cu130 & existing portable installs)."""

from __future__ import annotations

import pathlib
import shutil
import subprocess
import sys
import threading
import time
import webbrowser

from comfy_kit.bundled_nodes import install_bundled_nodes
from comfy_kit.gpu import check_gpu_and_driver
from comfy_kit.types import KitConfig, SetupResult
from comfy_kit.verifier import format_verify_summary, probe_endpoint, verify_endpoint


class LocalEnvError(RuntimeError):
    """Raised when local toolchain, driver, or environment setup fails."""


def _run_checked(cmd: list[str], *, cwd: pathlib.Path | None = None, step_desc: str = "") -> None:
    res = subprocess.run(cmd, cwd=str(cwd) if cwd else None, check=False)
    if res.returncode != 0:
        label = step_desc or " ".join(cmd)
        raise LocalEnvError(f"Command failed (exit {res.returncode}): {label}")


def sync_to_local(cfg: KitConfig) -> list[str]:
    if not (cfg.local.comfy_root / "main.py").is_file():
        raise LocalEnvError(f"ComfyUI not found at {cfg.local.comfy_root}")
    return list(install_bundled_nodes(cfg, cfg.local.comfy_root / "custom_nodes"))


def _copy_workflows(cfg: KitConfig, *, force: bool = False) -> tuple[list[str], list[str]]:
    wf_src_dir = cfg.repo_root / "workflows"
    wf_dst_dir = cfg.local.comfy_root / "user/default/workflows"
    wf_dst_dir.mkdir(parents=True, exist_ok=True)
    copied: list[str] = []
    kept: list[str] = []
    for name in cfg.sync.workflows:
        src = wf_src_dir / name
        if not src.is_file():
            continue
        dst = wf_dst_dir / name
        if dst.exists() and not force:
            kept.append(name)
            continue
        shutil.copy2(src, dst)
        copied.append(name)
    return copied, kept


def setup_local(
    cfg: KitConfig,
    *,
    cuda: str | None = None,
    skip_deps: bool = False,
    force_workflows: bool = False,
    apply_existing: bool = False,
) -> SetupResult:
    """Install/update local ComfyUI environment according to `manifest.toml` and `local.toml`."""
    target_cuda = (cuda or cfg.local.cuda or cfg.runtime.cuda_default).lower()
    gpu, warnings, errors = check_gpu_and_driver(cfg, target_cuda)
    for w in warnings:
        print(f"[comfy-kit] WARN: {w}", file=sys.stderr, flush=True)
    if errors:
        raise LocalEnvError("\n".join(errors))

    if gpu:
        print(
            f"[comfy-kit] GPU: {gpu.name} ({gpu.vram_mib / 1024:.2f} GiB VRAM, driver {gpu.driver_version}) "
            f"| CUDA backend: {target_cuda}",
            flush=True,
        )

    if cfg.local.mode == "existing":
        if not (cfg.local.comfy_root / "main.py").is_file():
            raise LocalEnvError(f"Existing ComfyUI not found at {cfg.local.comfy_root}")
        if not cfg.local.python_exe.is_file():
            raise LocalEnvError(f"Existing python executable not found at {cfg.local.python_exe}")
        print(f"[comfy-kit] local.toml uses mode='existing' ({cfg.local.comfy_root}); skipping venv/torch rebuild.")
        installed: list[str] = []
        copied_wf: list[str] = []
        kept_wf: list[str] = []
        if apply_existing:
            installed = sync_to_local(cfg)
            copied_wf, kept_wf = _copy_workflows(cfg, force=force_workflows)
        return {
            "mode": "existing",
            "comfy_root": str(cfg.local.comfy_root),
            "installed_nodes": installed,
            "copied_workflows": copied_wf,
            "kept_workflows": kept_wf,
        }

    git_exe = shutil.which("git")
    uv_exe = shutil.which("uv")
    if not git_exe:
        raise LocalEnvError("`git` not found in PATH. Install Git for Windows first.")
    if not uv_exe:
        raise LocalEnvError("`uv` not found in PATH. Run `bootstrap.ps1` or install uv first.")

    cfg.local.runtime_dir.mkdir(parents=True, exist_ok=True)
    venv_dir = cfg.local.venv_dir
    py_exe = cfg.local.python_exe
    if not py_exe.exists():
        print(f"[comfy-kit] [1/5] Creating Python {cfg.runtime.python_version} venv via uv...", flush=True)
        _run_checked([uv_exe, "venv", str(venv_dir), "--python", cfg.runtime.python_version])
    else:
        print(f"[comfy-kit] [1/5] Reusing venv at {venv_dir}", flush=True)

    if not skip_deps:
        print(f"[comfy-kit] [2/5] Ensuring PyTorch ({target_cuda})...", flush=True)
        _run_checked(
            [
                uv_exe,
                "pip",
                "install",
                "--python",
                str(py_exe),
                "--torch-backend",
                target_cuda,
                *cfg.runtime.torch_packages,
            ]
        )

    comfy_root = cfg.local.comfy_root
    if not (comfy_root / ".git").exists():
        print(f"[comfy-kit] [3/5] Cloning ComfyUI into {comfy_root}...", flush=True)
        _run_checked([git_exe, "clone", cfg.comfyui_repo, str(comfy_root)])
    else:
        print(f"[comfy-kit] [3/5] Syncing ComfyUI @ {cfg.comfyui_commit[:8]}...", flush=True)
        _run_checked([git_exe, "-C", str(comfy_root), "fetch", "--tags", "-q"])
    _run_checked([git_exe, "-C", str(comfy_root), "checkout", "-q", cfg.comfyui_commit])

    if not skip_deps:
        req_cmd = [uv_exe, "pip", "install", "--python", str(py_exe), "--torch-backend", target_cuda]
        for req_name in ("requirements.txt", "manager_requirements.txt"):
            req_file = comfy_root / req_name
            if req_file.is_file():
                req_cmd.extend(["-r", str(req_file)])
        _run_checked(req_cmd, cwd=comfy_root)

    print("[comfy-kit] [4/5] Syncing custom nodes...", flush=True)
    nodes_dir = comfy_root / "custom_nodes"
    nodes_dir.mkdir(parents=True, exist_ok=True)
    for spec in cfg.custom_nodes:
        dst = nodes_dir / spec.name
        if not (dst / ".git").exists():
            cmd = [git_exe, "clone"]
            if spec.recursive:
                cmd.append("--recursive")
            cmd.extend([spec.repo, str(dst)])
            _run_checked(cmd)
        else:
            _run_checked([git_exe, "-C", str(dst), "fetch", "-q"])
        _run_checked([git_exe, "-C", str(dst), "checkout", "-q", spec.commit])
        if spec.recursive:
            _run_checked([git_exe, "-C", str(dst), "submodule", "update", "--init", "--recursive", "-q"])
        print(f"  [OK] {spec.name} @ {spec.commit}", flush=True)

    installed = sync_to_local(cfg)
    for item in installed:
        print(f"  [OK] bundled: {item}", flush=True)

    if not skip_deps and cfg.node_pip_deps:
        print("[comfy-kit] Installing custom node Python dependencies...", flush=True)
        _run_checked(
            [uv_exe, "pip", "install", "--python", str(py_exe), "--torch-backend", target_cuda, *cfg.node_pip_deps]
        )

    print("[comfy-kit] [5/5] Copying workflows...", flush=True)
    copied_wf, kept_wf = _copy_workflows(cfg, force=force_workflows)
    return {
        "mode": "managed",
        "cuda": target_cuda,
        "comfy_root": str(comfy_root),
        "installed_nodes": installed,
        "copied_workflows": copied_wf,
        "kept_workflows": kept_wf,
    }


def start_local(
    cfg: KitConfig,
    *,
    port: int = 8188,
    listen: str = "127.0.0.1",
    open_browser: bool = False,
    verify: bool = True,
    extra_args: list[str] | None = None,
) -> int:
    comfy_root = cfg.local.comfy_root
    py_exe = cfg.local.python_exe
    main_py = comfy_root / "main.py"
    if not main_py.is_file():
        raise LocalEnvError(f"ComfyUI main.py not found at {main_py}. Run `comfy-kit setup` first.")
    if not py_exe.is_file():
        raise LocalEnvError(f"Python executable not found at {py_exe}. Run `comfy-kit setup` first.")

    cmd = [
        str(py_exe),
        str(main_py),
        "--listen",
        listen,
        "--port",
        str(port),
        "--enable-manager",
        *(extra_args or []),
    ]
    print(f"[comfy-kit] Starting ComfyUI at http://127.0.0.1:{port} ...", flush=True)

    proc = subprocess.Popen(cmd, cwd=str(comfy_root))

    def _watch_ready() -> None:
        deadline = time.time() + 180.0
        while time.time() < deadline:
            if proc.poll() is not None:
                return
            alive, _ = probe_endpoint(port, timeout=1.5)
            if alive:
                if verify:
                    res = verify_endpoint(cfg, port=port, retries=3, delay=1.0)
                    print("\n" + format_verify_summary(res, port), flush=True)
                else:
                    print(f"\n[comfy-kit] ComfyUI listening on http://127.0.0.1:{port}", flush=True)
                if open_browser:
                    webbrowser.open(f"http://127.0.0.1:{port}")
                return
            time.sleep(1.5)

    watcher = threading.Thread(target=_watch_ready, daemon=True)
    watcher.start()

    try:
        return proc.wait()
    except KeyboardInterrupt:
        print("\n[comfy-kit] Stopping ComfyUI...", flush=True)
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        return 0


def sync_from_local(cfg: KitConfig) -> list[str]:
    """Import selected workflow files from the existing ComfyUI installation."""
    src_wf_dir = cfg.local.comfy_root / "user/default/workflows"
    dst_wf_dir = cfg.repo_root / "workflows"
    dst_wf_dir.mkdir(parents=True, exist_ok=True)

    synced: list[str] = []
    for name in cfg.sync.workflows:
        source = src_wf_dir / name
        if source.is_file():
            shutil.copy2(source, dst_wf_dir / name)
            synced.append(name)
    return synced
