"""Set up, start, and sync local ComfyUI installations."""

from __future__ import annotations

import pathlib
import shutil
import subprocess
import sys
import threading
import time
import webbrowser

from comfy_kit.bundled_nodes import install_bundled_nodes
from comfy_kit.gpu import installed_torch_backend, select_backend
from comfy_kit.host_tools import find_tool, is_port_open, stop_child
from comfy_kit.types import KitConfig, SetupResult, as_port
from comfy_kit.verifier import endpoint_url, format_verify_summary, probe_endpoint, probe_host, verify_endpoint
from comfy_kit.workflow_sanitizer import sanitize_workflow_file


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
    backend: str | None = None,
    skip_deps: bool = False,
    force_workflows: bool = False,
    apply_existing: bool = False,
) -> SetupResult:
    """Install/update local ComfyUI environment according to `manifest.toml` and `local.toml`."""
    if cfg.local.mode == "existing":
        if not (cfg.local.comfy_root / "main.py").is_file():
            raise LocalEnvError(f"Existing ComfyUI not found at {cfg.local.comfy_root}")
        if not cfg.local.python_exe.is_file():
            raise LocalEnvError(f"Existing python executable not found at {cfg.local.python_exe}")
        print(f"[comfy-kit] Using existing ComfyUI at {cfg.local.comfy_root}", flush=True)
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

    git_exe = find_tool("git")
    uv_exe = find_tool("uv") if not skip_deps else None
    if not git_exe:
        raise LocalEnvError("Git is required for managed setup. Install it and retry.")
    if not skip_deps and not uv_exe:
        raise LocalEnvError("uv is required for managed setup. Install it and retry.")

    selection = select_backend(cfg, backend) if not skip_deps else None
    if selection and selection.error:
        raise LocalEnvError(selection.error)
    if selection and selection.gpu:
        gpu = selection.gpu
        print(
            f"[comfy-kit] GPU: {gpu.name} ({gpu.vram_mib / 1024:.2f} GiB VRAM, driver {gpu.driver_version})",
            flush=True,
        )

    cfg.local.runtime_dir.mkdir(parents=True, exist_ok=True)
    comfy_root = cfg.local.comfy_root
    if not (comfy_root / ".git").exists():
        print(f"[comfy-kit] Cloning ComfyUI into {comfy_root}...", flush=True)
        _run_checked([git_exe, "clone", cfg.comfyui_repo, str(comfy_root)])
    else:
        print(f"[comfy-kit] Syncing ComfyUI @ {cfg.comfyui_commit[:8]}...", flush=True)
        _run_checked([git_exe, "-C", str(comfy_root), "fetch", "--tags", "-q"])
    _run_checked([git_exe, "-C", str(comfy_root), "checkout", "-q", cfg.comfyui_commit])

    print("[comfy-kit] Syncing custom nodes...", flush=True)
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

    if uv_exe and selection:
        _install_dependencies(cfg, uv_exe, selection.name)

    installed = sync_to_local(cfg)
    copied_wf, kept_wf = _copy_workflows(cfg, force=force_workflows)
    result: SetupResult = {
        "mode": "managed",
        "comfy_root": str(comfy_root),
        "installed_nodes": installed,
        "copied_workflows": copied_wf,
        "kept_workflows": kept_wf,
    }
    if selection:
        result["backend"] = selection.name
    return result


def _install_dependencies(cfg: KitConfig, uv_exe: str, backend: str) -> None:
    py_exe = cfg.local.python_exe
    if not py_exe.is_file():
        print(
            f"[comfy-kit] Creating Python {cfg.runtime.python_version} environment at {cfg.local.venv_dir}...",
            flush=True,
        )
        _run_checked([uv_exe, "venv", "--python", cfg.runtime.python_version, str(cfg.local.venv_dir)])
        if not py_exe.is_file():
            raise LocalEnvError(f"No Python executable at {py_exe}. Check local.python_exe and local.venv_dir.")

    print(f"[comfy-kit] Installing Python dependencies for {backend}...", flush=True)
    cmd = [uv_exe, "pip", "install", "--python", str(py_exe)]
    # The native macOS wheel exposes MPS and works for CPU mode too.
    cmd.extend(["--torch-backend", "cpu" if sys.platform == "darwin" else backend])
    if sys.platform != "darwin":
        current = installed_torch_backend(py_exe)
        if current and current != backend:
            for package in cfg.runtime.torch_packages:
                cmd.extend(["--reinstall-package", package])
    comfy_root = cfg.local.comfy_root
    for name in ("requirements.txt", "manager_requirements.txt"):
        req = comfy_root / name
        if req.is_file():
            cmd.extend(["-r", str(req)])
    cmd.extend([*cfg.runtime.torch_packages, *cfg.node_pip_deps])
    _run_checked(cmd, cwd=comfy_root)


def build_launch_command(
    cfg: KitConfig,
    *,
    port: int | None = None,
    listen: str | None = None,
    backend: str | None = None,
    extra_args: list[str] | None = None,
) -> tuple[list[str], int, str]:
    """Validate local ComfyUI files and construct `(argv, port, probe_host)` for launch."""
    comfy_root = cfg.local.comfy_root
    py_exe = cfg.local.python_exe
    main_py = comfy_root / "main.py"
    if not main_py.is_file():
        raise LocalEnvError(f"ComfyUI main.py not found at {main_py}. Run `comfy-kit setup` first.")
    if not py_exe.is_file():
        raise LocalEnvError(f"Python executable not found at {py_exe}. Run `comfy-kit setup` first.")

    actual_port = cfg.local.port if port is None else as_port(port, "--port")
    actual_listen = ",".join(address.strip() for address in (cfg.local.listen if listen is None else listen).split(","))
    host = probe_host(actual_listen)
    extra = list(extra_args or [])
    if any(option.partition("=")[0] in {"--listen", "--port", "--models-directory"} for option in extra):
        raise LocalEnvError("Set --listen and --port on comfy-kit start and set models_root in local.toml.")
    selected = backend or cfg.local.backend
    if "--cpu" not in extra and (
        selected == "cpu" or (selected == "auto" and installed_torch_backend(py_exe) == "cpu")
    ):
        extra.append("--cpu")

    cmd = [str(py_exe), str(main_py), "--listen", actual_listen, "--port", str(actual_port)]
    if (comfy_root / "manager_requirements.txt").is_file():
        cmd.append("--enable-manager")
    if cfg.local.models_root != (comfy_root / "models").resolve():
        cfg.local.models_root.mkdir(parents=True, exist_ok=True)
        cmd.extend(["--models-directory", str(cfg.local.models_root)])
    return [*cmd, *extra], actual_port, host


def start_local(
    cfg: KitConfig,
    *,
    port: int | None = None,
    listen: str | None = None,
    backend: str | None = None,
    open_browser: bool = False,
    verify: bool = True,
    extra_args: list[str] | None = None,
) -> int:
    cmd, actual_port, host = build_launch_command(cfg, port=port, listen=listen, backend=backend, extra_args=extra_args)
    url = endpoint_url(actual_port, host=host)
    if is_port_open(actual_port, host=host):
        raise LocalEnvError(f"The port at {url} is in use. Choose another --port.")
    print(f"[comfy-kit] Starting ComfyUI at {url} ...", flush=True)
    return _run_comfyui(cfg, cmd, actual_port, host, open_browser=open_browser, verify=verify)


def _run_comfyui(cfg: KitConfig, cmd: list[str], port: int, host: str, *, open_browser: bool, verify: bool) -> int:
    url = endpoint_url(port, host=host)
    proc = subprocess.Popen(cmd, cwd=str(cfg.local.comfy_root))

    def _watch_ready() -> None:
        deadline = time.monotonic() + 180.0
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                return
            alive, _ = probe_endpoint(port, timeout=1.5, host=host)
            if alive:
                if verify:
                    res = verify_endpoint(cfg, port=port, retries=3, delay=1.0, host=host)
                    print("\n" + format_verify_summary(res, port, host=host), flush=True)
                else:
                    print(f"\n[comfy-kit] ComfyUI listening on {url}", flush=True)
                if open_browser:
                    webbrowser.open(url)
                return
            time.sleep(1.5)

    watcher = threading.Thread(target=_watch_ready, daemon=True)
    watcher.start()

    try:
        return proc.wait()
    except KeyboardInterrupt:
        print("\n[comfy-kit] Stopping ComfyUI...", flush=True)
        stop_child(proc)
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
            sanitize_workflow_file(source, dst_wf_dir / name, scrub_private_images=True)
            synced.append(name)
    return synced
