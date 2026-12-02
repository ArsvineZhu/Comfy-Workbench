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
    subprocess.run(cmd, cwd=cwd, check=True)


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
        "numpy<2",
        "accelerate>=0.34",
        "transformers>=4.46,<5",
        "diffusers>=0.30",
        "safetensors>=0.4.5",
        "bitsandbytes>=0.43",
        "lycoris-lora>=2.3",
        "einops",
        "voluptuous",
        "imagesize",
        "toml",
        "pillow",
        "huggingface-hub>=0.25",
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
            "import torch, lycoris.kohya, bitsandbytes; "
            "print('OK torch=', torch.__version__, 'cuda=', torch.cuda.is_available())",
        ]
    )
    _run([str(venv_py), str(SD_SCRIPTS_DIR / "sdxl_train_network.py"), "--help"])
    print("LORA_SETUP_OK", flush=True)


if __name__ == "__main__":
    main()
