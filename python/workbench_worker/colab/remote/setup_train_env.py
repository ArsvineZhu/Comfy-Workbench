"""Install isolated kohya-ss/sd-scripts + lycoris-lora environment on a Colab VM."""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import shutil
import subprocess
import sys
from dataclasses import dataclass
from typing import cast

DEFAULT_TUNING_PATH = pathlib.Path("/content/workbench_tuning.json")
_GOOGLE_AGENT_UA = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"
_BASE_TRAIN_PACKAGES: tuple[str, ...] = (
    "accelerate",
    "transformers",
    "diffusers",
    "ftfy",
    "opencv-python-headless",
    "einops",
    "bitsandbytes",
    "lion-pytorch",
    "schedulefree",
    "pytorch-optimizer",
    "prodigy-plus-schedule-free",
    "prodigyopt",
    "tensorboard",
    "safetensors",
    "toml",
    "voluptuous",
    "huggingface-hub",
    "imagesize",
    "pillow",
    "rich",
    "sentencepiece",
    "lycoris-lora",
)


@dataclass(frozen=True, slots=True)
class TrainEnvConfig:
    venv_dir: pathlib.Path
    sd_scripts_dir: pathlib.Path
    sd_scripts_repo: str
    sd_scripts_commit: str | None
    packages: tuple[str, ...]


def resolve_train_env_config(argv: list[str] | None = None) -> TrainEnvConfig:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--tuning-config", type=pathlib.Path, default=None)
    p.add_argument("--venv-dir", type=pathlib.Path, default=None)
    p.add_argument("--sd-scripts-dir", type=pathlib.Path, default=None)
    p.add_argument("--sd-scripts-repo", default=None)
    p.add_argument("--sd-scripts-commit", default=None)
    args = p.parse_args(argv)

    t_path = args.tuning_config or pathlib.Path(os.environ.get("WORKBENCH_TUNING_PATH", str(DEFAULT_TUNING_PATH)))
    tuning: dict[str, object] = {}
    if t_path.is_file():
        loaded: object = json.loads(t_path.read_text(encoding="utf-8"))
        if not isinstance(loaded, dict):
            raise ValueError(f"Expected JSON object in {t_path}")
        tuning = {str(k): v for k, v in cast("dict[object, object]", loaded).items()}

    venv_raw = args.venv_dir or tuning.get("train_venv_dir") or tuning.get("trainVenvDir") or "/content/lora_train_venv"
    scripts_raw = (
        args.sd_scripts_dir or tuning.get("sd_scripts_dir") or tuning.get("sdScriptsDir") or "/content/sd-scripts"
    )
    repo_raw = (
        args.sd_scripts_repo
        or tuning.get("sd_scripts_repo")
        or tuning.get("sdScriptsRepo")
        or "https://github.com/kohya-ss/sd-scripts.git"
    )
    commit_raw = args.sd_scripts_commit or tuning.get("sd_scripts_commit") or tuning.get("sdScriptsCommit")
    pkgs_raw = tuning.get("train_pip_packages") or tuning.get("trainPipPackages")
    packages = (
        tuple(str(x) for x in cast("list[object]", pkgs_raw))
        if isinstance(pkgs_raw, list) and pkgs_raw
        else _BASE_TRAIN_PACKAGES
    )
    return TrainEnvConfig(
        venv_dir=pathlib.Path(str(venv_raw)),
        sd_scripts_dir=pathlib.Path(str(scripts_raw)),
        sd_scripts_repo=str(repo_raw),
        sd_scripts_commit=str(commit_raw).strip() if isinstance(commit_raw, str) and commit_raw.strip() else None,
        packages=packages,
    )


def _run(cmd: list[str], *, cwd: pathlib.Path | None = None) -> None:
    print("+", " ".join(cmd), flush=True)
    env = {"GIT_HTTP_USER_AGENT": _GOOGLE_AGENT_UA, "PIP_USER_AGENT": _GOOGLE_AGENT_UA, **os.environ}
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        env=env,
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
    if (rc := proc.wait()) != 0:
        raise subprocess.CalledProcessError(rc, cmd)


def main(argv: list[str] | None = None) -> None:
    cfg = resolve_train_env_config(argv)
    if not (cfg.sd_scripts_dir / ".git").is_dir():
        if cfg.sd_scripts_dir.exists():
            shutil.rmtree(cfg.sd_scripts_dir)
        _run(
            [
                "git",
                "-c",
                f"http.userAgent={_GOOGLE_AGENT_UA}",
                "clone",
                "--depth",
                "1",
                cfg.sd_scripts_repo,
                str(cfg.sd_scripts_dir),
            ]
        )
    if cfg.sd_scripts_commit:
        _run(
            [
                "git",
                "-C",
                str(cfg.sd_scripts_dir),
                "-c",
                f"http.userAgent={_GOOGLE_AGENT_UA}",
                "fetch",
                "--depth",
                "1",
                "origin",
                cfg.sd_scripts_commit,
            ]
        )
        _run(["git", "-C", str(cfg.sd_scripts_dir), "checkout", "-q", cfg.sd_scripts_commit])

    uv, venv_py = shutil.which("uv"), cfg.venv_dir / "bin" / "python"
    if not venv_py.exists():
        _run(
            [uv, "venv", "--system-site-packages", str(cfg.venv_dir)]
            if uv
            else [sys.executable, "-m", "venv", "--system-site-packages", str(cfg.venv_dir)]
        )
    if uv:
        _run([uv, "pip", "install", "--python", str(venv_py), *cfg.packages])
        _run([uv, "pip", "install", "--python", str(venv_py), "--no-deps", "-e", str(cfg.sd_scripts_dir)])
    else:
        _run([str(venv_py), "-m", "pip", "install", "-U", *cfg.packages])
        _run([str(venv_py), "-m", "pip", "install", "--no-deps", "-e", str(cfg.sd_scripts_dir)])
    _run(
        [
            str(venv_py),
            "-c",
            "import torch, numpy, accelerate, transformers, diffusers, ftfy, safetensors, bitsandbytes, lycoris.kohya; "
            "print('OK torch=', torch.__version__, 'numpy=', numpy.__version__, 'cuda=', torch.cuda.is_available())",
        ]
    )
    _run([str(venv_py), str(cfg.sd_scripts_dir / "sdxl_train_network.py"), "--help"])
    print("LORA_SETUP_OK", flush=True)


if __name__ == "__main__":
    main()
