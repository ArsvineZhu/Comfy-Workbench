from __future__ import annotations

import base64
import io
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tarfile
from concurrent.futures import Future, ThreadPoolExecutor, as_completed
from typing import cast

_fcntl = None if sys.platform == "win32" else __import__("fcntl")
_CFG_B64 = ""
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


def _extract_bundled_tar_b64(tar_b64: str, dest_dir: pathlib.Path) -> None:
    raw = base64.b64decode(tar_b64)
    tmp_dir = dest_dir.parent / f".{dest_dir.name}.stage.{os.getpid()}"
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir)
    tmp_resolved = tmp_dir.resolve()
    tmp_resolved.mkdir(parents=True, exist_ok=True)
    try:
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as tf:
            for member in tf.getmembers():
                if member.issym() or member.islnk():
                    continue
                target = (tmp_resolved / member.name).resolve()
                if target != tmp_resolved and tmp_resolved not in target.parents:
                    raise ValueError(f"Unsafe tar member path: {member.name}")
                if member.isdir():
                    target.mkdir(parents=True, exist_ok=True)
                elif member.isfile():
                    target.parent.mkdir(parents=True, exist_ok=True)
                    extracted = tf.extractfile(member)
                    if extracted is not None:
                        with extracted, open(target, "wb") as out_fh:
                            shutil.copyfileobj(extracted, out_fh)
        if dest_dir.exists():
            shutil.rmtree(dest_dir)
        dest_dir.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(tmp_resolved), str(dest_dir))
    finally:
        if tmp_resolved.exists():
            shutil.rmtree(tmp_resolved, ignore_errors=True)


def sync_local_node(src_dir: pathlib.Path, dst_dir: pathlib.Path) -> None:
    if dst_dir.exists():
        shutil.rmtree(dst_dir)
    shutil.copytree(src_dir, dst_dir, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo"))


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
    stager_py = work_dir / "_nvme_stager.py"
    cfg_json = work_dir / "_nvme_stager_cfg.json"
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
        a
        for n in ("requirements.txt", "manager_requirements.txt")
        if (comfy_root / n).is_file()
        for a in ("-r", str(comfy_root / n))
    ] + node_pip_deps
    if req_args:
        env = {**os.environ, "PIP_USER_AGENT": _GOOGLE_AGENT_UA}
        if (uv := shutil.which("uv")) and subprocess.run(
            [uv, "pip", "install", "--python", sys.executable, "--quiet", *req_args], env=env, check=False
        ).returncode == 0:
            return
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", *req_args], env=env, check=True)


def main() -> int:
    cfg = _load_cfg()
    drive_root = pathlib.Path(_as_str(cfg["drive_root"], "drive_root"))
    comfy_root = pathlib.Path(_as_str(cfg["remote_comfy_root"], "remote_comfy_root"))
    nvme_dir = pathlib.Path(_as_str(cfg.get("remote_nvme_models", "/content/models_nvme"), "remote_nvme_models"))
    pin = bool(cfg.get("pin_commits", True))
    c_repo = _as_str(cfg["comfyui_repo"], "comfyui_repo")
    c_sha = _as_str(cfg["comfyui_commit"], "comfyui_commit")
    raw_cn = cfg.get("custom_nodes")
    custom_nodes = (
        [
            {str(k): v for k, v in cast("dict[object, object]", it).items()}
            for it in cast("list[object]", raw_cn)
            if isinstance(it, dict)
        ]
        if isinstance(raw_cn, list)
        else []
    )
    for spec in custom_nodes:
        spec["name"] = _safe_node_name(_as_str(spec["name"], "name"), "custom_node")
    bundled = [
        _safe_node_name(n, "bundled_node") for n in (_as_str_list(cfg.get("bundled_nodes")) or ["ComfyUI-Prompt-IDE"])
    ]
    if not drive_root.exists():
        print(f"Google Drive not mounted at {drive_root} — run colab drivemount first", file=sys.stderr)
        return 1
    if isinstance(pi_b64 := cfg.get("prompt_ide_tar_b64"), str) and pi_b64:
        pi_dest = drive_root / "local_custom_nodes" / "ComfyUI-Prompt-IDE"
        if not (pi_dest / "__init__.py").is_file():
            _extract_bundled_tar_b64(pi_b64, pi_dest)
    tuning_path: pathlib.Path | None = None
    if isinstance(tr := cfg.get("tuning"), dict):
        comfy_root.parent.mkdir(parents=True, exist_ok=True)
        tuning_path = comfy_root.parent / "workbench_tuning.json"
        tmp_tp = comfy_root.parent / f".workbench_tuning.json.tmp.{os.getpid()}"
        tmp_tp.write_text(
            json.dumps({str(k): v for k, v in cast("dict[object, object]", tr).items()}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        os.replace(tmp_tp, tuning_path)
    plugins_stage = comfy_root.parent / "_local_custom_nodes_stage"
    if plugins_stage.exists():
        shutil.rmtree(plugins_stage)
    plugins_stage.mkdir(parents=True, exist_ok=True)
    staged_plugins: dict[str, bool] = {}
    for name in bundled:
        if has_node := ((dn := drive_root / "local_custom_nodes" / name) / "__init__.py").exists():
            sync_local_node(dn, plugins_stage / name)
        staged_plugins[name] = has_node
    _launch_background_stager(cfg, drive_root, nvme_dir, tuning_path)
    fresh = not (comfy_root / ".git").exists()
    temp_stage = comfy_root.parent / "_custom_nodes_stage"
    if fresh and temp_stage.exists():
        shutil.rmtree(temp_stage)
    nodes_target = temp_stage if fresh else (comfy_root / "custom_nodes")
    nodes_target.mkdir(parents=True, exist_ok=True)
    node_shas: dict[str, str] = {}
    with ThreadPoolExecutor(max_workers=6) as pool:
        cf = pool.submit(_sync_git_repo, comfy_root, c_repo, c_sha, pin_commits=pin, recursive=False)
        nf: dict[Future[str], str] = {
            pool.submit(
                _sync_git_repo,
                nodes_target / _as_str(s["name"]),
                _as_str(s["repo"]),
                _as_str(s["commit"]),
                pin_commits=pin,
                recursive=bool(s.get("recursive", False)),
            ): _as_str(s["name"])
            for s in custom_nodes
        }
        comfy_head = cf.result()
        for fut in as_completed(nf):
            node_shas[nf[fut]] = fut.result()
    print(f"[OK] ComfyUI @ {comfy_head}", flush=True)
    cn_dir = comfy_root / "custom_nodes"
    cn_dir.mkdir(parents=True, exist_ok=True)
    if fresh:
        for s in custom_nodes:
            if (dst := cn_dir / (nm := _as_str(s["name"]))).exists():
                shutil.rmtree(dst)
            shutil.move(str(temp_stage / nm), str(dst))
        shutil.rmtree(temp_stage, ignore_errors=True)
    for s in custom_nodes:
        print(f"  [OK] {(nm := _as_str(s['name']))} @ {node_shas[nm]}", flush=True)
    for nm in bundled:
        if staged_plugins.get(nm) and (sp := plugins_stage / nm).is_dir():
            if (dp := cn_dir / nm).exists():
                shutil.rmtree(dp)
            shutil.move(str(sp), str(dp))
    shutil.rmtree(plugins_stage, ignore_errors=True)
    _install_dependencies(comfy_root, _as_str_list(cfg.get("node_pip_deps")))
    print("SETUP_COMPLETE", flush=True)
    return 0


if __name__ == "__main__":
    if (rc := main()) != 0:
        sys.exit(rc)
