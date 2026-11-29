"""NVIDIA GPU and driver detection helpers."""

from __future__ import annotations

import re
import shutil
import subprocess
from dataclasses import dataclass

from comfy_kit.types import KitConfig


@dataclass(frozen=True)
class GpuInfo:
    name: str
    vram_mib: int
    driver_version: str


_BLACKWELL_RE = re.compile(r"\bRTX\s*50\d{2}\b|\bBlackwell\b", re.IGNORECASE)


def parse_driver_tuple(version: str) -> tuple[int, ...]:
    nums = [int(part) for part in re.findall(r"\d+", version)]
    return tuple(nums) if nums else (0,)


def is_blackwell_50_series(gpu_name: str) -> bool:
    return bool(_BLACKWELL_RE.search(gpu_name or ""))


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
    smi = shutil.which("nvidia-smi")
    if not smi:
        return None
    res = subprocess.run(
        [smi, "--query-gpu=name,memory.total,driver_version", "--format=csv,noheader,nounits"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if res.returncode != 0:
        return None
    return parse_nvidia_smi_output(res.stdout)


def check_gpu_and_driver(cfg: KitConfig, cuda: str) -> tuple[GpuInfo | None, list[str], list[str]]:
    """Return (gpu_info, warnings, errors) for target CUDA runtime."""
    gpu = detect_nvidia_gpu()
    warnings: list[str] = []
    errors: list[str] = []

    if gpu is None:
        warnings.append("nvidia-smi not detected or no NVIDIA GPU visible.")
        return None, warnings, errors

    actual_drv = parse_driver_tuple(gpu.driver_version)
    min_drv = parse_driver_tuple(cfg.runtime.min_nvidia_driver_cu130)
    if is_blackwell_50_series(gpu.name) and actual_drv < min_drv:
        errors.append(
            f"GPU '{gpu.name}' uses Blackwell (sm_120) and requires NVIDIA driver >= "
            f"{cfg.runtime.min_nvidia_driver_cu130}, but found {gpu.driver_version}. Please update the driver first."
        )
    elif cuda.lower() == "cu130" and actual_drv < min_drv:
        warnings.append(
            f"Driver {gpu.driver_version} is below recommended {cfg.runtime.min_nvidia_driver_cu130} for {cuda}; "
            f"consider `--cuda {cfg.runtime.cuda_fallback}` or upgrading driver."
        )
    return gpu, warnings, errors
