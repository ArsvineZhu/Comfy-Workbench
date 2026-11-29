"""Sync slim ComfyUI-Prompt-IDE, FineKnobs, and workflows from repo to Drive staging or live Colab VM."""

from __future__ import annotations

import base64
import io
import pathlib
import shutil
import tarfile

from comfy_kit.cloud.colab_runner import ColabCliError, exec_script, ssh_run
from comfy_kit.cloud.ssh_tunnel import ensure_ssh_key
from comfy_kit.manifest import build_remote_payload, render_remote_script
from comfy_kit.types import KitConfig, LiveSyncResult, StagingSyncResult

FORBIDDEN_PARTS = frozenset(
    {
        "__pycache__",
        "node_modules",
        "frontend",
        "fixtures",
        "tests",
        "dist",
        "python_embeded",
        "venv",
        "bge-m3",
        "user",
        ".cache",
    }
)


def collect_prompt_ide_files(base_root: pathlib.Path, cfg: KitConfig) -> list[tuple[pathlib.Path, str]]:
    """Collect runtime files for ComfyUI-Prompt-IDE, excluding node_modules/frontend/cache."""
    pide_root = base_root / "custom_nodes/ComfyUI-Prompt-IDE"
    if not pide_root.is_dir():
        pide_root = base_root / "ComfyUI-Prompt-IDE"
    if not pide_root.is_dir():
        raise FileNotFoundError(f"ComfyUI-Prompt-IDE not found under {base_root}")

    collected: list[tuple[pathlib.Path, str]] = []
    for fname in cfg.sync.prompt_ide_files:
        fp = pide_root / fname
        if fp.is_file():
            collected.append((fp, fname))

    for dname in cfg.sync.prompt_ide_dirs:
        dpath = pide_root / dname
        if not dpath.is_dir():
            continue
        for fp in sorted(dpath.rglob("*")):
            if not fp.is_file():
                continue
            rel = fp.relative_to(pide_root)
            if set(rel.parts) & FORBIDDEN_PARTS:
                continue
            if fp.suffix.lower() in {".pyc", ".pyo"}:
                continue
            collected.append((fp, rel.as_posix()))
    return collected


def collect_workflow_files(cfg: KitConfig) -> list[tuple[pathlib.Path, str]]:
    """Collect workflow JSON paths from repo `workflows/` (fallback to local ComfyUI if absent in repo)."""
    items: list[tuple[pathlib.Path, str]] = []
    repo_wf_dir = cfg.repo_root / "workflows"
    local_wf_dir = cfg.local.comfy_root / "user/default/workflows"
    for name in cfg.sync.workflows:
        repo_fp = repo_wf_dir / name
        if repo_fp.is_file():
            items.append((repo_fp, name))
            continue
        local_fp = local_wf_dir / name
        if local_fp.is_file():
            items.append((local_fp, name))
    return items


def sync_to_staging(cfg: KitConfig, *, workflows_only: bool = False) -> StagingSyncResult:
    staging = cfg.colab.staging_root
    wf_dst = staging / "workflows"
    wf_dst.mkdir(parents=True, exist_ok=True)

    wf_files = collect_workflow_files(cfg)
    for src, name in wf_files:
        shutil.copy2(src, wf_dst / name)

    pide_count = 0
    pide_bytes = 0
    fineknobs_copied = False

    if not workflows_only:
        fk_src = cfg.repo_root / "custom_nodes/FineKnobs/__init__.py"
        if fk_src.is_file():
            fk_dst = staging / "local_custom_nodes/FineKnobs"
            fk_dst.mkdir(parents=True, exist_ok=True)
            shutil.copy2(fk_src, fk_dst / "__init__.py")
            fineknobs_copied = True

        pide_files = collect_prompt_ide_files(cfg.repo_root, cfg)
        pide_dst = staging / "local_custom_nodes/ComfyUI-Prompt-IDE"
        if pide_dst.exists():
            shutil.rmtree(pide_dst)
        pide_dst.mkdir(parents=True, exist_ok=True)
        for src, rel_posix in pide_files:
            dst = pide_dst / rel_posix
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
            pide_count += 1
            pide_bytes += src.stat().st_size

    return {
        "staging_root": str(staging),
        "workflows": [name for _, name in wf_files],
        "prompt_ide_files": pide_count,
        "prompt_ide_mb": round(pide_bytes / (1024 * 1024), 2),
        "fineknobs": fineknobs_copied,
    }


def build_sync_tar_gz(cfg: KitConfig, *, workflows_only: bool = False) -> tuple[bytes, LiveSyncResult]:
    buf = io.BytesIO()
    wf_files = collect_workflow_files(cfg)
    pide_count = 0
    fineknobs_included = False

    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for src, name in wf_files:
            tf.add(src, arcname=f"workflows/{name}")

        if not workflows_only:
            fk_src = cfg.repo_root / "custom_nodes/FineKnobs/__init__.py"
            if fk_src.is_file():
                tf.add(fk_src, arcname="local_custom_nodes/FineKnobs/__init__.py")
                fineknobs_included = True

            for src, rel_posix in collect_prompt_ide_files(cfg.repo_root, cfg):
                tf.add(src, arcname=f"local_custom_nodes/ComfyUI-Prompt-IDE/{rel_posix}")
                pide_count += 1

    raw = buf.getvalue()
    stats: LiveSyncResult = {
        "archive_mb": round(len(raw) / (1024 * 1024), 2),
        "workflows": [name for _, name in wf_files],
        "prompt_ide_files": pide_count,
        "fineknobs": fineknobs_included,
        "transport": "",
        "restarted": False,
    }
    return raw, stats


def _remote_extract_script(drive_root: str, comfy_root: str, workflows_only: bool) -> str:
    return f"""import pathlib, shutil, tarfile
drive_root = pathlib.Path({drive_root!r})
comfy_root = pathlib.Path({comfy_root!r})
workflows_only = {workflows_only!r}
tar_path = pathlib.Path("/tmp/_comfy_sync.tar.gz")
tmp_dir = pathlib.Path("/tmp/_comfy_sync_stage")
if tmp_dir.exists():
    shutil.rmtree(tmp_dir)
tmp_dir.mkdir(parents=True, exist_ok=True)
with tarfile.open(tar_path, "r:gz") as tf:
    tf.extractall(tmp_dir)

wf_src = tmp_dir / "workflows"
if wf_src.is_dir():
    wf_dst = drive_root / "workflows"
    wf_dst.mkdir(parents=True, exist_ok=True)
    for item in wf_src.iterdir():
        if item.is_file():
            shutil.copy2(item, wf_dst / item.name)

if not workflows_only:
    for node_name in ("FineKnobs", "ComfyUI-Prompt-IDE"):
        src_node = tmp_dir / "local_custom_nodes" / node_name
        if not src_node.is_dir():
            continue
        for dst_parent in (drive_root / "local_custom_nodes", comfy_root / "custom_nodes"):
            dst_node = dst_parent / node_name
            if dst_node.exists():
                shutil.rmtree(dst_node)
            shutil.copytree(src_node, dst_node)

shutil.rmtree(tmp_dir, ignore_errors=True)
tar_path.unlink(missing_ok=True)
print("LIVE_SYNC_APPLIED")
"""


def _upload_via_exec_chunks(session: str, tar_bytes: bytes, extract_py: str) -> None:
    b64 = base64.b64encode(tar_bytes).decode("ascii")
    chunk_size = 1_000_000
    init_code = "import pathlib\np = pathlib.Path('/tmp/_comfy_sync.tar.gz.b64')\np.write_text('', encoding='ascii')\n"
    rc, out = exec_script(session, init_code, timeout=60, stream=False)
    if rc != 0:
        raise ColabCliError(f"Failed to initialize live sync buffer: {out}")

    for idx in range(0, len(b64), chunk_size):
        chunk = b64[idx : idx + chunk_size]
        append_code = (
            "import pathlib\n"
            f"with open('/tmp/_comfy_sync.tar.gz.b64', 'a', encoding='ascii') as f:\n"
            f"    f.write({chunk!r})\n"
        )
        rc, out = exec_script(session, append_code, timeout=60, stream=False)
        if rc != 0:
            raise ColabCliError(f"Failed uploading chunk {idx // chunk_size}: {out}")

    finish_code = (
        "import base64, pathlib\n"
        "b64_p = pathlib.Path('/tmp/_comfy_sync.tar.gz.b64')\n"
        "pathlib.Path('/tmp/_comfy_sync.tar.gz').write_bytes(base64.b64decode(b64_p.read_text(encoding='ascii')))\n"
        "b64_p.unlink(missing_ok=True)\n" + extract_py
    )
    rc, out = exec_script(session, finish_code, timeout=120, stream=True)
    if rc != 0 or "LIVE_SYNC_APPLIED" not in out:
        raise ColabCliError(f"Remote extraction failed: {out}")


def sync_live(
    cfg: KitConfig,
    session: str,
    *,
    workflows_only: bool = False,
    restart: bool = False,
    port: int | None = None,
) -> LiveSyncResult:
    tar_bytes, stats = build_sync_tar_gz(cfg, workflows_only=workflows_only)
    extract_py = _remote_extract_script(cfg.colab.drive_root, cfg.colab.remote_comfy_root, workflows_only)

    key_path = ensure_ssh_key(cfg.colab.ssh_key_path)
    cmd = "cat > /tmp/_comfy_sync.tar.gz && python3 - <<'PY'\n" + extract_py + "\nPY"
    ssh_res = ssh_run(session, key_path, cmd, stdin_bytes=tar_bytes)
    ssh_out = (ssh_res.stdout or b"").decode("utf-8", errors="replace") + (ssh_res.stderr or b"").decode(
        "utf-8", errors="replace"
    )
    if ssh_res.returncode == 0 and "LIVE_SYNC_APPLIED" in ssh_out:
        stats["transport"] = "ssh"
    else:
        print("[comfy-cloud] SSH busy or unavailable; streaming update over colab exec...", flush=True)
        _upload_via_exec_chunks(session, tar_bytes, extract_py)
        stats["transport"] = "exec"

    if restart:
        payload = build_remote_payload(
            cfg,
            include_fineknobs=True,
            remote_port=port or cfg.colab.remote_port,
            restart_comfyui=True,
        )
        script = render_remote_script("link_and_start.py", payload)
        rc, _ = exec_script(session, script, timeout=0, stream=True)
        if rc != 0:
            raise ColabCliError(f"Failed restarting ComfyUI after sync (exit {rc})")
        stats["restarted"] = True
    else:
        stats["restarted"] = False

    return stats
