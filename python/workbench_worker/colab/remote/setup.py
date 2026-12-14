"""Remote script: rebuild ComfyUI and custom nodes while overlapping model NVMe staging."""

from __future__ import annotations

import base64
import json
import os
import pathlib
import shutil
import subprocess
import sys
from concurrent.futures import Future, ThreadPoolExecutor, as_completed
from typing import cast

_fcntl = None if sys.platform == "win32" else __import__("fcntl")

_CFG_B64 = ""
# __INJECT_CFG__

_GOOGLE_AGENT_UA = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"


def _load_cfg() -> dict[str, object]:
    if not _CFG_B64:
        raise RuntimeError("Missing injected _CFG_B64")
    if not isinstance(decoded := json.loads(base64.b64decode(_CFG_B64).decode("utf-8")), dict):
        raise TypeError("Expected mapping payload")
    return {str(k): v for k, v in cast("dict[object, object]", decoded).items()}


def _as_str(val: object, ctx: str = "value") -> str:
    if not isinstance(val, str):
        raise TypeError(f"Expected string for {ctx}")
    return val


def _safe_node_name(raw: str, ctx: str = "node_name") -> str:
    clean = raw.strip()
    if not clean or "/" in clean or "\\" in clean or clean in {".", ".."} or ".." in clean:
        raise ValueError(f"Invalid {ctx}: '{raw}'")
    return clean


def _as_str_list(val: object) -> list[str]:
    return [str(x) for x in cast("list[object]", val)] if isinstance(val, list) else []


def _as_node_list(val: object) -> list[dict[str, object]]:
    return (
        [
            {str(k): v for k, v in cast("dict[object, object]", item).items()}
            for item in cast("list[object]", val)
            if isinstance(item, dict)
        ]
        if isinstance(val, list)
        else []
    )


def _write_workbench_tuning(cfg: dict[str, object], work_dir: pathlib.Path) -> pathlib.Path | None:
    if not isinstance(tuning_raw := cfg.get("tuning"), dict):
        return None
    work_dir.mkdir(parents=True, exist_ok=True)
    tuning_path, tmp_path = work_dir / "workbench_tuning.json", work_dir / f".workbench_tuning.json.tmp.{os.getpid()}"
    payload = {str(k): v for k, v in cast("dict[object, object]", tuning_raw).items()}
    tmp_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp_path, tuning_path)
    return tuning_path


def sync_local_node(src_dir: pathlib.Path, dst_dir: pathlib.Path) -> None:
    if dst_dir.exists():
        shutil.rmtree(dst_dir)
    shutil.copytree(src_dir, dst_dir, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo"))


def _stage_local_plugins_first(
    drive_root: pathlib.Path, stage_dir: pathlib.Path, bundled_nodes: list[str]
) -> dict[str, bool]:
    if stage_dir.exists():
        shutil.rmtree(stage_dir)
    stage_dir.mkdir(parents=True, exist_ok=True)
    staged: dict[str, bool] = {}
    for raw_name in bundled_nodes:
        name = _safe_node_name(raw_name, "bundled_node")
        drive_node = drive_root / "local_custom_nodes" / name
        if has_node := (drive_node / "__init__.py").exists():
            sync_local_node(drive_node, stage_dir / name)
        staged[name] = has_node
    return staged


def _is_stager_active(lock_path: pathlib.Path) -> bool:
    if _fcntl is None or not lock_path.exists():
        return False
    fd = os.open(lock_path, os.O_RDONLY)
    try:
        _fcntl.flock(fd, _fcntl.LOCK_EX | _fcntl.LOCK_NB)
        _fcntl.flock(fd, _fcntl.LOCK_UN)
        return False
    except BlockingIOError:
        return True
    except OSError:
        return False
    finally:
        os.close(fd)


def _launch_background_stager(
    cfg: dict[str, object], drive_root: pathlib.Path, nvme_models_dir: pathlib.Path, tuning_path: pathlib.Path | None
) -> None:
    if not (stager_script := str(cfg.get("stager_script", ""))):
        return
    work_dir = nvme_models_dir.parent
    work_dir.mkdir(parents=True, exist_ok=True)
    if _is_stager_active(work_dir / ".nvme_stager.lock"):
        print("[stager] Background NVMe promotion already active.", flush=True)
        return
    stager_py, cfg_json = work_dir / "_nvme_stager.py", work_dir / "_nvme_stager_cfg.json"
    stager_py.write_text(stager_script, encoding="utf-8")
    payload: dict[str, object] = {
        "drive_models": str(drive_root / "models"),
        "nvme_models": str(nvme_models_dir),
        "stage_profile": str(cfg.get("stage_profile", "none")),
        "stage_drive_loras": bool(cfg.get("stage_drive_loras", False)),
        "stage_source": str(cfg.get("stage_source", "auto")),
        "stage_models": cfg.get("stage_models", []),
        **({"tuning": cfg["tuning"]} if isinstance(cfg.get("tuning"), dict) else {}),
        **({"tuning_path": str(tuning_path)} if tuning_path is not None else {}),
    }
    cfg_json.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    subprocess.run([sys.executable, str(stager_py), "--skeleton-only", str(cfg_json)], check=True)
    if (
        bool(payload.get("stage_models"))
        or bool(payload.get("stage_drive_loras"))
        or payload.get("stage_profile") == "all"
    ):
        with open(work_dir / "nvme_stager.log", "a", encoding="utf-8") as log_fh:
            subprocess.Popen(
                [sys.executable, str(stager_py), str(cfg_json)],
                stdin=subprocess.DEVNULL,
                stdout=log_fh,
                stderr=subprocess.STDOUT,
                start_new_session=True,
                env=os.environ.copy(),
            )


def _sync_git_repo(repo_dir: pathlib.Path, url: str, commit: str, *, pin_commits: bool, recursive: bool) -> str:
    git_ua = ["-c", f"http.userAgent={_GOOGLE_AGENT_UA}"]
    if not (repo_dir / ".git").exists():
        if repo_dir.is_symlink():
            repo_dir.unlink()
        elif repo_dir.exists():
            shutil.rmtree(repo_dir)
        rec = ["--recursive"] if recursive else []
        subprocess.run(["git", *git_ua, "clone", "-q", "--filter=blob:none", *rec, url, str(repo_dir)], check=True)
    elif pin_commits:
        subprocess.run(["git", *git_ua, "-C", str(repo_dir), "fetch", "-q", "--tags"], check=True)
    if pin_commits:
        subprocess.run(["git", "-C", str(repo_dir), "checkout", "-q", commit], check=True)
    if recursive:
        subprocess.run(
            ["git", *git_ua, "-C", str(repo_dir), "submodule", "update", "--init", "--recursive", "-q"], check=True
        )
    return subprocess.check_output(["git", "-C", str(repo_dir), "rev-parse", "--short", "HEAD"], text=True).strip()


def _install_dependencies(comfy_root: pathlib.Path, node_pip_deps: list[str]) -> None:
    req_args = [
        arg
        for name in ("requirements.txt", "manager_requirements.txt")
        if (comfy_root / name).is_file()
        for arg in ("-r", str(comfy_root / name))
    ] + node_pip_deps
    if not req_args:
        return
    env = {**os.environ, "PIP_USER_AGENT": _GOOGLE_AGENT_UA}
    if (uv_exe := shutil.which("uv")) and subprocess.run(
        [uv_exe, "pip", "install", "--python", sys.executable, "--quiet", *req_args], env=env, check=False
    ).returncode == 0:
        return
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", *req_args], env=env, check=True)


def main() -> int:
    cfg = _load_cfg()
    drive_root = pathlib.Path(_as_str(cfg["drive_root"], "drive_root"))
    comfy_root = pathlib.Path(_as_str(cfg["remote_comfy_root"], "remote_comfy_root"))
    nvme_models_dir = pathlib.Path(_as_str(cfg.get("remote_nvme_models", "/content/models_nvme"), "remote_nvme_models"))
    pin_commits = bool(cfg.get("pin_commits", True))
    comfy_repo, comfy_commit = (
        _as_str(cfg["comfyui_repo"], "comfyui_repo"),
        _as_str(cfg["comfyui_commit"], "comfyui_commit"),
    )
    custom_nodes = _as_node_list(cfg.get("custom_nodes"))
    for spec in custom_nodes:
        spec["name"] = _safe_node_name(_as_str(spec["name"], "name"), "custom_node")
    bundled_nodes = [
        _safe_node_name(n, "bundled_node")
        for n in (_as_str_list(cfg.get("bundled_nodes")) or ["ComfyUI-Prompt-IDE"])
    ]
    if not drive_root.exists():
        print(f"Google Drive not mounted at {drive_root} — run colab drivemount first", file=sys.stderr)
        return 1

    tuning_path = _write_workbench_tuning(cfg, comfy_root.parent)
    plugins_stage = comfy_root.parent / "_local_custom_nodes_stage"
    staged_plugins = _stage_local_plugins_first(drive_root, plugins_stage, bundled_nodes)
    _launch_background_stager(cfg, drive_root, nvme_models_dir, tuning_path)

    fresh_comfy = not (comfy_root / ".git").exists()
    temp_nodes_stage = comfy_root.parent / "_custom_nodes_stage"
    if fresh_comfy and temp_nodes_stage.exists():
        shutil.rmtree(temp_nodes_stage)
    nodes_target_dir = temp_nodes_stage if fresh_comfy else (comfy_root / "custom_nodes")
    nodes_target_dir.mkdir(parents=True, exist_ok=True)

    node_shas: dict[str, str] = {}
    with ThreadPoolExecutor(max_workers=6) as pool:
        comfy_fut = pool.submit(
            _sync_git_repo, comfy_root, comfy_repo, comfy_commit, pin_commits=pin_commits, recursive=False
        )
        node_futs: dict[Future[str], str] = {
            pool.submit(
                _sync_git_repo,
                nodes_target_dir / _as_str(spec["name"], "name"),
                _as_str(spec["repo"], "repo"),
                _as_str(spec["commit"], "commit"),
                pin_commits=pin_commits,
                recursive=bool(spec.get("recursive", False)),
            ): _as_str(spec["name"], "name")
            for spec in custom_nodes
        }
        comfy_sha = comfy_fut.result()
        for fut in as_completed(node_futs):
            node_shas[node_futs[fut]] = fut.result()

    print(f"[OK] ComfyUI @ {comfy_sha}", flush=True)
    custom_nodes_dir = comfy_root / "custom_nodes"
    custom_nodes_dir.mkdir(parents=True, exist_ok=True)
    if fresh_comfy:
        for spec in custom_nodes:
            name = _as_str(spec["name"], "name")
            if (dst := custom_nodes_dir / name).exists():
                shutil.rmtree(dst)
            shutil.move(str(temp_nodes_stage / name), str(dst))
        shutil.rmtree(temp_nodes_stage, ignore_errors=True)
    for spec in custom_nodes:
        name = _as_str(spec["name"], "name")
        print(f"  [OK] {name} @ {node_shas[name]}", flush=True)

    for plugin_name in bundled_nodes:
        src_plugin, dst_plugin = plugins_stage / plugin_name, custom_nodes_dir / plugin_name
        if staged_plugins.get(plugin_name) and src_plugin.is_dir():
            if dst_plugin.exists():
                shutil.rmtree(dst_plugin)
            shutil.move(str(src_plugin), str(dst_plugin))
    shutil.rmtree(plugins_stage, ignore_errors=True)
    _install_dependencies(comfy_root, _as_str_list(cfg.get("node_pip_deps")))
    print("SETUP_COMPLETE", flush=True)
    return 0


if __name__ == "__main__":
    if (rc := main()) != 0:
        sys.exit(rc)
