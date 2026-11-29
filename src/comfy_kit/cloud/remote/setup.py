"""Remote script: rebuild ComfyUI and custom nodes onto fast local NVMe."""

import base64
import json
import pathlib
import shutil
import subprocess
import sys
from typing import cast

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
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo", "node_modules"),
    )


def main() -> int:
    cfg = _load_cfg()
    drive_root = pathlib.Path(_as_str(cfg["drive_root"], "drive_root"))
    comfy_root = pathlib.Path(_as_str(cfg["remote_comfy_root"], "remote_comfy_root"))
    pin_commits = bool(cfg.get("pin_commits", True))
    comfy_repo = _as_str(cfg["comfyui_repo"], "comfyui_repo")
    comfy_commit = _as_str(cfg["comfyui_commit"], "comfyui_commit")
    custom_nodes = _as_node_list(cfg.get("custom_nodes"))
    fineknobs_fallback = _as_str(cfg.get("fineknobs_fallback", ""), "fineknobs_fallback")
    node_pip_deps = _as_str_list(cfg.get("node_pip_deps"))

    if not drive_root.exists():
        print(
            f"Google Drive not mounted at {drive_root} — run colab drivemount first",
            file=sys.stderr,
        )
        return 1

    if not (comfy_root / ".git").exists():
        print(f"[1/4] Cloning ComfyUI into {comfy_root}...", flush=True)
        subprocess.run(["git", "clone", "-q", comfy_repo, str(comfy_root)], check=True)
    if pin_commits:
        subprocess.run(["git", "-C", str(comfy_root), "checkout", "-q", comfy_commit], check=True)
    comfy_sha = subprocess.check_output(
        ["git", "-C", str(comfy_root), "rev-parse", "--short", "HEAD"], text=True
    ).strip()
    print(f"[OK] ComfyUI @ {comfy_sha}", flush=True)

    print("[2/4] Installing ComfyUI core requirements...", flush=True)
    subprocess.run(
        [sys.executable, "-m", "pip", "install", "-q", "-r", "requirements.txt", "-r", "manager_requirements.txt"],
        cwd=str(comfy_root),
        check=True,
    )

    print("[3/4] Installing custom nodes...", flush=True)
    custom_nodes_dir = comfy_root / "custom_nodes"
    custom_nodes_dir.mkdir(parents=True, exist_ok=True)
    for spec in custom_nodes:
        name = _as_str(spec["name"], "name")
        url = _as_str(spec["repo"], "repo")
        commit = _as_str(spec["commit"], "commit")
        recursive = bool(spec.get("recursive", False))
        dst = custom_nodes_dir / name
        if not (dst / ".git").exists():
            cmd = ["git", "clone", "-q"]
            if recursive:
                cmd.append("--recursive")
            cmd.extend([url, str(dst)])
            subprocess.run(cmd, check=True)
        if pin_commits:
            subprocess.run(["git", "-C", str(dst), "checkout", "-q", commit], check=True)
        if recursive:
            subprocess.run(["git", "-C", str(dst), "submodule", "update", "--init", "--recursive", "-q"], check=True)
        sha = subprocess.check_output(["git", "-C", str(dst), "rev-parse", "--short", "HEAD"], text=True).strip()
        print(f"  [OK] {name} @ {sha}", flush=True)

    fk_drive = drive_root / "local_custom_nodes/FineKnobs"
    fk_local = custom_nodes_dir / "FineKnobs"
    if (fk_drive / "__init__.py").exists():
        sync_local_node(fk_drive, fk_local)
        print("  [OK] FineKnobs (from Drive -> NVMe)", flush=True)
    elif fineknobs_fallback:
        fk_local.mkdir(parents=True, exist_ok=True)
        (fk_local / "__init__.py").write_text(fineknobs_fallback, encoding="utf-8")
        print("  [OK] FineKnobs (embedded fallback -> NVMe)", flush=True)
    else:
        print("  [WARN] FineKnobs not found on Drive and no fallback provided.", flush=True)

    pide_drive = drive_root / "local_custom_nodes/ComfyUI-Prompt-IDE"
    pide_local = custom_nodes_dir / "ComfyUI-Prompt-IDE"
    if (pide_drive / "__init__.py").exists():
        sync_local_node(pide_drive, pide_local)
        print("  [OK] ComfyUI-Prompt-IDE (from Drive -> NVMe)", flush=True)
    else:
        print("  [WARN] ComfyUI-Prompt-IDE missing on Drive.", flush=True)

    if node_pip_deps:
        print("[4/4] Installing custom node pip dependencies...", flush=True)
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", *node_pip_deps], check=True)
    print("SETUP_COMPLETE", flush=True)
    return 0


if __name__ == "__main__":
    rc = main()
    if rc != 0:
        sys.exit(rc)
