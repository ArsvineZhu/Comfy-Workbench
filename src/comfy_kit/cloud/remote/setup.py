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

if sys.platform != "win32":
    import fcntl as _fcntl
else:
    _fcntl = None

_CFG_B64 = ""
# __INJECT_CFG__


def _load_cfg() -> dict[str, object]:
    if not _CFG_B64:
        raise RuntimeError("Missing injected _CFG_B64")
    decoded: object = json.loads(base64.b64decode(_CFG_B64).decode("utf-8"))
    if not isinstance(decoded, dict):
        raise TypeError("Expected mapping payload")
    raw = cast(dict[object, object], decoded)
    return {str(k): v for k, v in raw.items()}


def _as_str(val: object, ctx: str = "value") -> str:
    if not isinstance(val, str):
        raise TypeError(f"Expected string for {ctx}")
    return val


def _as_str_list(val: object) -> list[str]:
    if not isinstance(val, list):
        return []
    return [str(x) for x in cast(list[object], val)]


def _as_node_list(val: object) -> list[dict[str, object]]:
    if not isinstance(val, list):
        return []
    out: list[dict[str, object]] = []
    for item in cast(list[object], val):
        if isinstance(item, dict):
            raw = cast(dict[object, object], item)
            out.append({str(k): v for k, v in raw.items()})
    return out


def sync_local_node(src_dir: pathlib.Path, dst_dir: pathlib.Path) -> None:
    if dst_dir.exists():
        shutil.rmtree(dst_dir)
    shutil.copytree(
        src_dir,
        dst_dir,
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo"),
    )


def _stage_local_plugins_first(
    drive_root: pathlib.Path,
    stage_dir: pathlib.Path,
    bundled_nodes: list[str],
) -> dict[str, bool]:
    if stage_dir.exists():
        shutil.rmtree(stage_dir)
    stage_dir.mkdir(parents=True, exist_ok=True)

    staged: dict[str, bool] = {}
    for name in bundled_nodes:
        drive_node = drive_root / "local_custom_nodes" / name
        stage_node = stage_dir / name
        if (drive_node / "__init__.py").exists():
            sync_local_node(drive_node, stage_node)
            staged[name] = True
        else:
            staged[name] = False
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


def _launch_background_stager(cfg: dict[str, object], drive_root: pathlib.Path, nvme_models_dir: pathlib.Path) -> None:
    stager_script = str(cfg.get("stager_script", ""))
    if not stager_script:
        return
    work_dir = nvme_models_dir.parent
    work_dir.mkdir(parents=True, exist_ok=True)
    if _is_stager_active(work_dir / ".nvme_stager.lock"):
        print("[stager] Background NVMe promotion already active.", flush=True)
        return
    stager_py = work_dir / "_nvme_stager.py"
    cfg_json = work_dir / "_nvme_stager_cfg.json"
    stager_py.write_text(stager_script, encoding="utf-8")
    stager_payload: dict[str, object] = {
        "drive_models": str(drive_root / "models"),
        "nvme_models": str(nvme_models_dir),
        "stage_profile": str(cfg.get("stage_profile", "none")),
        "stage_source": str(cfg.get("stage_source", "auto")),
        "stage_models": cfg.get("stage_models", []),
    }
    cfg_json.write_text(json.dumps(stager_payload, ensure_ascii=False), encoding="utf-8")

    subprocess.run([sys.executable, str(stager_py), "--skeleton-only", str(cfg_json)], check=True)
    if stager_payload["stage_profile"] != "none" and stager_payload["stage_models"]:
        log_path = work_dir / "nvme_stager.log"
        with open(log_path, "a", encoding="utf-8") as log_fh:
            subprocess.Popen(
                [sys.executable, str(stager_py), str(cfg_json)],
                stdin=subprocess.DEVNULL,
                stdout=log_fh,
                stderr=subprocess.STDOUT,
                start_new_session=True,
                env=os.environ.copy(),
            )
        print(
            f"[stager] Background NVMe promotion started for profile '{stager_payload['stage_profile']}'.",
            flush=True,
        )


def _sync_git_repo(
    repo_dir: pathlib.Path,
    url: str,
    commit: str,
    *,
    pin_commits: bool,
    recursive: bool,
) -> str:
    if not (repo_dir / ".git").exists():
        if repo_dir.is_symlink():
            repo_dir.unlink()
        elif repo_dir.exists():
            shutil.rmtree(repo_dir)
        cmd = ["git", "clone", "-q", "--filter=blob:none"]
        if recursive:
            cmd.append("--recursive")
        cmd.extend([url, str(repo_dir)])
        subprocess.run(cmd, check=True)
    elif pin_commits:
        subprocess.run(["git", "-C", str(repo_dir), "fetch", "-q", "--tags"], check=True)
    if pin_commits:
        subprocess.run(["git", "-C", str(repo_dir), "checkout", "-q", commit], check=True)
    if recursive:
        subprocess.run(["git", "-C", str(repo_dir), "submodule", "update", "--init", "--recursive", "-q"], check=True)
    return subprocess.check_output(["git", "-C", str(repo_dir), "rev-parse", "--short", "HEAD"], text=True).strip()


def _install_dependencies(comfy_root: pathlib.Path, node_pip_deps: list[str]) -> None:
    req_args: list[str] = []
    for req_name in ("requirements.txt", "manager_requirements.txt"):
        req_file = comfy_root / req_name
        if req_file.is_file():
            req_args.extend(["-r", str(req_file)])
    req_args.extend(node_pip_deps)
    if not req_args:
        return

    uv_exe = shutil.which("uv")
    if uv_exe:
        uv_res = subprocess.run(
            [uv_exe, "pip", "install", "--python", sys.executable, "--quiet", *req_args],
            check=False,
        )
        if uv_res.returncode == 0:
            return
        print("[WARN] uv pip install failed; falling back to pip...", flush=True)
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", *req_args], check=True)


def main() -> int:
    cfg = _load_cfg()
    drive_root = pathlib.Path(_as_str(cfg["drive_root"], "drive_root"))
    comfy_root = pathlib.Path(_as_str(cfg["remote_comfy_root"], "remote_comfy_root"))
    nvme_models_dir = pathlib.Path(_as_str(cfg.get("remote_nvme_models", "/content/models_nvme"), "remote_nvme_models"))
    pin_commits = bool(cfg.get("pin_commits", True))
    comfy_repo = _as_str(cfg["comfyui_repo"], "comfyui_repo")
    comfy_commit = _as_str(cfg["comfyui_commit"], "comfyui_commit")
    custom_nodes = _as_node_list(cfg.get("custom_nodes"))
    bundled_nodes = _as_str_list(cfg.get("bundled_nodes")) or ["ComfyUI-Prompt-IDE"]
    node_pip_deps = _as_str_list(cfg.get("node_pip_deps"))

    if not drive_root.exists():
        print(
            f"Google Drive not mounted at {drive_root} — run colab drivemount first",
            file=sys.stderr,
        )
        return 1

    print("[1/4] Staging bundled plugins from Drive before model I/O...", flush=True)
    plugins_stage = comfy_root.parent / "_local_custom_nodes_stage"
    staged_plugins = _stage_local_plugins_first(drive_root, plugins_stage, bundled_nodes)
    _launch_background_stager(cfg, drive_root, nvme_models_dir)

    print("[2/4] Cloning ComfyUI and custom nodes in parallel...", flush=True)
    fresh_comfy = not (comfy_root / ".git").exists()
    temp_nodes_stage = comfy_root.parent / "_custom_nodes_stage"
    if fresh_comfy:
        if temp_nodes_stage.exists():
            shutil.rmtree(temp_nodes_stage)
        temp_nodes_stage.mkdir(parents=True, exist_ok=True)
        nodes_target_dir = temp_nodes_stage
    else:
        nodes_target_dir = comfy_root / "custom_nodes"
        nodes_target_dir.mkdir(parents=True, exist_ok=True)

    node_shas: dict[str, str] = {}
    with ThreadPoolExecutor(max_workers=6) as pool:
        comfy_fut = pool.submit(
            _sync_git_repo,
            comfy_root,
            comfy_repo,
            comfy_commit,
            pin_commits=pin_commits,
            recursive=False,
        )
        node_futs: dict[Future[str], str] = {}
        for spec in custom_nodes:
            name = _as_str(spec["name"], "name")
            fut = pool.submit(
                _sync_git_repo,
                nodes_target_dir / name,
                _as_str(spec["repo"], "repo"),
                _as_str(spec["commit"], "commit"),
                pin_commits=pin_commits,
                recursive=bool(spec.get("recursive", False)),
            )
            node_futs[fut] = name

        comfy_sha = comfy_fut.result()
        for fut in as_completed(node_futs):
            node_name = node_futs[fut]
            node_shas[node_name] = fut.result()

    print(f"[OK] ComfyUI @ {comfy_sha}", flush=True)
    custom_nodes_dir = comfy_root / "custom_nodes"
    custom_nodes_dir.mkdir(parents=True, exist_ok=True)
    if fresh_comfy:
        for spec in custom_nodes:
            name = _as_str(spec["name"], "name")
            dst = custom_nodes_dir / name
            if dst.exists():
                shutil.rmtree(dst)
            shutil.move(str(temp_nodes_stage / name), str(dst))
        shutil.rmtree(temp_nodes_stage, ignore_errors=True)

    for spec in custom_nodes:
        name = _as_str(spec["name"], "name")
        print(f"  [OK] {name} @ {node_shas[name]}", flush=True)

    print("[3/4] Installing bundled plugins...", flush=True)
    for plugin_name in bundled_nodes:
        src_plugin = plugins_stage / plugin_name
        dst_plugin = custom_nodes_dir / plugin_name
        if staged_plugins.get(plugin_name) and src_plugin.is_dir():
            if dst_plugin.exists():
                shutil.rmtree(dst_plugin)
            shutil.move(str(src_plugin), str(dst_plugin))
            print(f"  [OK] {plugin_name} (staged -> NVMe)", flush=True)
        else:
            print(f"  [WARN] {plugin_name} missing on Drive.", flush=True)
    shutil.rmtree(plugins_stage, ignore_errors=True)

    print("[4/4] Installing core and custom-node dependencies...", flush=True)
    _install_dependencies(comfy_root, node_pip_deps)
    print("SETUP_COMPLETE", flush=True)
    return 0


if __name__ == "__main__":
    rc = main()
    if rc != 0:
        sys.exit(rc)
