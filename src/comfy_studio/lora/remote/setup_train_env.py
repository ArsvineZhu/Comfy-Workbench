"""Install isolated kohya-ss/sd-scripts + lycoris-lora environment on a Colab VM."""

from __future__ import annotations

import pathlib
import shutil
import subprocess
import sys

VENV_DIR = pathlib.Path("/content/lora_train_venv")
SD_SCRIPTS_DIR = pathlib.Path("/content/sd-scripts")
SD_SCRIPTS_REPO = "https://github.com/kohya-ss/sd-scripts.git"


def _run(cmd: list[str], *, cwd: pathlib.Path | None = None) -> None:
    print("+", " ".join(cmd), flush=True)
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if proc.stdout is None:
        raise RuntimeError("Missing subprocess stdout pipe.")
    for line in proc.stdout:
        sys.stdout.write(line)
        sys.stdout.flush()
    rc = proc.wait()
    if rc != 0:
        raise subprocess.CalledProcessError(rc, cmd)


def main() -> None:
    if not (SD_SCRIPTS_DIR / ".git").is_dir():
        if SD_SCRIPTS_DIR.exists():
            shutil.rmtree(SD_SCRIPTS_DIR)
        _run(["git", "clone", "--depth", "1", SD_SCRIPTS_REPO, str(SD_SCRIPTS_DIR)])

    uv = shutil.which("uv")
    venv_py = VENV_DIR / "bin" / "python"
    if not venv_py.exists():
        if uv:
            _run([uv, "venv", "--system-site-packages", str(VENV_DIR)])
        else:
            _run([sys.executable, "-m", "venv", "--system-site-packages", str(VENV_DIR)])

    packages = [
        "accelerate>=1.0",
        "transformers>=4.46",
        "diffusers>=0.32",
        "ftfy>=6.2",
        "opencv-python-headless",
        "einops",
        "bitsandbytes>=0.43",
        "lion-pytorch",
        "schedulefree",
        "pytorch-optimizer",
        "prodigy-plus-schedule-free",
        "prodigyopt",
        "tensorboard",
        "safetensors>=0.4.5",
        "toml",
        "voluptuous",
        "huggingface-hub>=0.25",
        "imagesize",
        "pillow",
        "rich",
        "sentencepiece",
        "lycoris-lora>=2.3",
    ]
    if uv:
        _run([uv, "pip", "install", "--python", str(venv_py), *packages])
        _run([uv, "pip", "install", "--python", str(venv_py), "--no-deps", "-e", str(SD_SCRIPTS_DIR)])
    else:
        _run([str(venv_py), "-m", "pip", "install", "-U", *packages])
        _run([str(venv_py), "-m", "pip", "install", "--no-deps", "-e", str(SD_SCRIPTS_DIR)])

    _run(
        [
            str(venv_py),
            "-c",
            "import torch, numpy, accelerate, transformers, diffusers, ftfy, safetensors, bitsandbytes, lycoris.kohya; "
            "print('OK torch=', torch.__version__, 'numpy=', numpy.__version__, 'cuda=', torch.cuda.is_available())",
        ]
    )
    _run([str(venv_py), str(SD_SCRIPTS_DIR / "sdxl_train_network.py"), "--help"])
    print("LORA_SETUP_OK", flush=True)


if __name__ == "__main__":
    main()
