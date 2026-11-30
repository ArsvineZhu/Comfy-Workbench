"""Local PyTorch backend selection and NVIDIA driver detection."""

from __future__ import annotations

import pathlib
import platform
import subprocess
import sys
from dataclasses import dataclass

from comfy_kit.host_tools import find_tool
from comfy_kit.types import KitConfig, RuntimeConfig


@dataclass(frozen=True)
class GpuInfo:
    name: str
    vram_mib: int
    driver_version: str


@dataclass(frozen=True)
class BackendSelection:
    name: str
    gpu: GpuInfo | None = None
    note: str = ""
    error: str = ""


def parse_nvidia_smi_output(raw: str) -> GpuInfo | None:
    for line in raw.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        parts = [p.strip() for p in stripped.split(",")]
        if len(parts) < 3:
            continue
        name = parts[0]
        try:
            vram = int(float(parts[1]))
        except ValueError:
            vram = 0
        driver = parts[2]
        return GpuInfo(name=name, vram_mib=vram, driver_version=driver)
    return None


def detect_nvidia_gpu() -> GpuInfo | None:
    smi = find_tool("nvidia-smi")
    if not smi:
        return None
    try:
        res = subprocess.run(
            [smi, "--query-gpu=name,memory.total,driver_version", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
            timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if res.returncode != 0:
        return None
    return parse_nvidia_smi_output(res.stdout)


def _driver_version(version: str) -> tuple[int, ...]:
    parts = tuple(int(value) for value in version.split("."))
    return (*parts, *(0 for _ in range(3 - len(parts))))


def _cuda_backends(runtime: RuntimeConfig) -> dict[str, str]:
    return {
        backend: drivers[sys.platform]
        for backend, drivers in runtime.cuda_minimum_drivers.items()
        if sys.platform in drivers
    }


def select_backend(cfg: KitConfig, requested: str | None = None) -> BackendSelection:
    backend = requested or cfg.local.backend
    if cfg.local.mode == "existing":
        return BackendSelection(backend, note="Using the existing PyTorch installation.")
    if sys.platform == "darwin" and platform.machine() != "arm64":
        return BackendSelection(backend, error="Managed macOS setup requires an Apple Silicon Python environment.")
    if backend == "cpu":
        return BackendSelection(backend)
    if sys.platform == "darwin" and backend in {"auto", "mps"}:
        return BackendSelection("mps")
    if backend == "mps":
        return BackendSelection(backend, error="The MPS backend requires macOS.")

    cuda_backends = _cuda_backends(cfg.runtime)
    if backend != "auto" and backend not in cuda_backends:
        return BackendSelection(backend, error=f"The {backend} backend is unavailable on {sys.platform}.")

    gpu = detect_nvidia_gpu() if cuda_backends else None
    if gpu is None:
        if backend == "auto":
            return BackendSelection("cpu")
        return BackendSelection(backend, error=f"{backend} requires an NVIDIA GPU and a working nvidia-smi.")

    try:
        driver = _driver_version(gpu.driver_version)
    except ValueError:
        return BackendSelection(backend, gpu, error=f"Unrecognized NVIDIA driver version {gpu.driver_version!r}.")

    compatible = [name for name, minimum in cuda_backends.items() if driver >= _driver_version(minimum)]
    if backend == "auto":
        if compatible:
            return BackendSelection(compatible[0], gpu)
        return BackendSelection(
            backend, gpu, error=f"NVIDIA driver {gpu.driver_version} is too old. Update it or choose --backend cpu."
        )
    if backend not in compatible:
        return BackendSelection(
            backend,
            gpu,
            error=f"{backend} requires NVIDIA driver {cuda_backends[backend]} or newer (found {gpu.driver_version}). "
            "Update the driver or choose another backend.",
        )
    return BackendSelection(backend, gpu)


def installed_torch_backend(python: pathlib.Path) -> str | None:
    """Identify the installed wheel variant or active non-CUDA accelerator."""
    code = """
import torch
if torch.version.hip:
    print('rocm')
elif torch.version.cuda:
    print('cu' + torch.version.cuda.replace('.', ''))
elif torch.backends.mps.is_available():
    print('mps')
elif hasattr(torch, 'xpu') and torch.xpu.is_available():
    print('xpu')
else:
    print('cpu')
"""
    try:
        result = subprocess.run([str(python), "-c", code], capture_output=True, text=True, check=False, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return result.stdout.strip() if result.returncode == 0 else None
