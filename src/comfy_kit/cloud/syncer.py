"""Sync slim ComfyUI-Prompt-IDE, FineKnobs, and workflows from repo to Drive staging or live Colab VM."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import pathlib
import shutil
import tarfile
import tempfile
from typing import TypedDict

from comfy_kit.bundled_nodes import PROMPT_IDE, bundled_node_files, install_bundled_nodes
from comfy_kit.cloud.colab_runner import ColabCliError, exec_script, ssh_run, upload_file
from comfy_kit.cloud.remote_scripts import build_link_start_payload, render_remote_script
from comfy_kit.cloud.ssh_tunnel import ensure_ssh_key
from comfy_kit.types import KitConfig, as_table
from comfy_kit.workflow_sanitizer import sanitize_workflow_data, sanitize_workflow_file


class StagingSyncResult(TypedDict):
    staging_root: str
    workflows: list[str]
    prompt_ide_files: int
    prompt_ide_mb: float
    fineknobs: bool


class LiveSyncResult(TypedDict):
    archive_mb: float
    workflows: list[str]
    prompt_ide_files: int
    fineknobs: bool
    transport: str
    restarted: bool


_UPLOAD_PART_BYTES = 4 * 1024 * 1024
_REMOTE_TMP_TAR = "/tmp/_comfy_sync.tar.gz"  # noqa: S108 — remote Linux Colab path, never evaluated on host


def _collect_workflow_sources(cfg: KitConfig) -> list[tuple[pathlib.Path, str, bool]]:
    """Collect workflow JSON paths from repo `workflows/` or sanitize-on-read local ComfyUI fallbacks."""
    items: list[tuple[pathlib.Path, str, bool]] = []
    repo_wf_dir = cfg.repo_root / "workflows"
    local_wf_dir = cfg.local.comfy_root / "user/default/workflows"
    for name in cfg.sync.workflows:
        repo_fp = repo_wf_dir / name
        if repo_fp.is_file():
            items.append((repo_fp, name, False))
            continue
        local_fp = local_wf_dir / name
        if local_fp.is_file():
            items.append((local_fp, name, True))
    return items


def collect_workflow_files(cfg: KitConfig) -> list[tuple[pathlib.Path, str]]:
    """Collect workflow JSON paths from repo `workflows/` (fallback to local ComfyUI if absent in repo)."""
    return [(source, name) for source, name, _ in _collect_workflow_sources(cfg)]


def sync_to_staging(cfg: KitConfig, *, workflows_only: bool = False, plugins_only: bool = False) -> StagingSyncResult:
    staging = cfg.colab.staging_root
    nodes = {} if workflows_only else install_bundled_nodes(cfg, staging / "local_custom_nodes")
    wf_files = [] if plugins_only else _collect_workflow_sources(cfg)
    if wf_files:
        wf_dst = staging / "workflows"
        wf_dst.mkdir(parents=True, exist_ok=True)
        for source, name, needs_sanitize in wf_files:
            dst = wf_dst / name
            if needs_sanitize:
                sanitize_workflow_file(source, dst, scrub_private_images=True)
            else:
                shutil.copy2(source, dst)

    prompt_ide = nodes.get(PROMPT_IDE, [])
    return {
        "staging_root": str(staging),
        "workflows": [name for _, name, _ in wf_files],
        "prompt_ide_files": len(prompt_ide),
        "prompt_ide_mb": round(sum(file.stat().st_size for file, _ in prompt_ide) / (1024 * 1024), 2),
        "fineknobs": "FineKnobs" in nodes,
    }


def build_sync_tar_gz(
    cfg: KitConfig, *, workflows_only: bool = False, plugins_only: bool = False
) -> tuple[bytes, LiveSyncResult]:
    buf = io.BytesIO()
    wf_files = [] if plugins_only else _collect_workflow_sources(cfg)
    nodes = {} if workflows_only else bundled_node_files(cfg)

    with tarfile.open(fileobj=buf, mode="w:gz") as archive:
        for source, name, needs_sanitize in wf_files:
            arcname = f"workflows/{name}"
            if needs_sanitize:
                raw_obj: object = json.loads(source.read_text(encoding="utf-8-sig"))
                workflow = as_table(raw_obj, str(source))
                cleaned = sanitize_workflow_data(workflow, scrub_private_images=True)
                data = (json.dumps(cleaned, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
                info = tarfile.TarInfo(name=arcname)
                info.size = len(data)
                info.mode = 0o644
                info.mtime = int(source.stat().st_mtime)
                archive.addfile(info, io.BytesIO(data))
            else:
                archive.add(source, arcname=arcname)
        for name, files in nodes.items():
            for source, relative in files:
                archive.add(source, arcname=f"local_custom_nodes/{name}/{relative}")

    raw = buf.getvalue()
    return raw, {
        "archive_mb": round(len(raw) / (1024 * 1024), 2),
        "workflows": [name for _, name, _ in wf_files],
        "prompt_ide_files": len(nodes.get(PROMPT_IDE, [])),
        "fineknobs": "FineKnobs" in nodes,
        "transport": "",
        "restarted": False,
    }


def _remote_extract_script(
    drive_root: str,
    comfy_root: str,
    workflows_only: bool,
    *,
    tar_path: str = _REMOTE_TMP_TAR,
    expected_sha256: str = "",
    cleanup_paths: list[str] | None = None,
) -> str:
    extra_cleanups = cleanup_paths or []
    return f"""import hashlib, pathlib, shutil, tarfile, tempfile
drive_root = pathlib.Path({drive_root!r})
comfy_root = pathlib.Path({comfy_root!r})
workflows_only = {workflows_only!r}
tar_path = pathlib.Path({tar_path!r})
expected_sha256 = {expected_sha256!r}
if not drive_root.exists():
    raise RuntimeError(f"Google Drive not mounted at {{drive_root}}")
if expected_sha256:
    actual_sha256 = hashlib.sha256(tar_path.read_bytes()).hexdigest()
    if actual_sha256 != expected_sha256:
        raise RuntimeError(f"Sync archive SHA256 mismatch: expected {{expected_sha256}}, got {{actual_sha256}}")
tmp_dir = pathlib.Path("/tmp/_comfy_sync_stage")
if tmp_dir.exists():
    shutil.rmtree(tmp_dir)
tmp_dir.mkdir(parents=True, exist_ok=True)
with tarfile.open(tar_path, "r:gz") as tf:
    tf.extractall(tmp_dir, filter="data")

wf_src = tmp_dir / "workflows"
if wf_src.is_dir():
    wf_dst = drive_root / "workflows"
    wf_dst.mkdir(parents=True, exist_ok=True)
    for item in wf_src.iterdir():
        if item.is_file():
            shutil.copy2(item, wf_dst / item.name)

if not workflows_only:
    dst_parents = [drive_root / "local_custom_nodes"]
    if (comfy_root / ".git").exists() or (comfy_root / "main.py").is_file():
        dst_parents.append(comfy_root / "custom_nodes")
    for node_name in ("FineKnobs", "ComfyUI-Prompt-IDE"):
        src_node = tmp_dir / "local_custom_nodes" / node_name
        if not src_node.is_dir():
            continue
        for dst_parent in dst_parents:
            dst_node = dst_parent / node_name
            dst_parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix=".comfy-node-", dir=dst_parent.parent) as staging:
                incoming = pathlib.Path(staging) / "incoming"
                previous = pathlib.Path(staging) / "previous"
                shutil.copytree(src_node, incoming)
                had_target = dst_node.exists() or dst_node.is_symlink()
                if had_target:
                    dst_node.rename(previous)
                try:
                    incoming.rename(dst_node)
                except OSError:
                    if had_target:
                        previous.rename(dst_node)
                    raise

shutil.rmtree(tmp_dir, ignore_errors=True)
tar_path.unlink(missing_ok=True)
for extra_path in {extra_cleanups!r}:
    pathlib.Path(extra_path).unlink(missing_ok=True)
print("LIVE_SYNC_APPLIED")
"""


def _build_multipart_extract_script(
    part_fs_paths: list[str],
    tar_target: str,
    extract_py: str,
    expected_sha256: str,
) -> str:
    assemble = f"""import hashlib, pathlib
part_paths = [pathlib.Path(p) for p in {part_fs_paths!r}]
target = pathlib.Path({tar_target!r})
expected = {expected_sha256!r}
needs_assemble = True
if target.is_file() and expected:
    if hashlib.sha256(target.read_bytes()).hexdigest() == expected:
        needs_assemble = False
if needs_assemble:
    with open(target, "wb") as out_fh:
        for p in part_paths:
            out_fh.write(p.read_bytes())
"""
    return assemble + extract_py


def _upload_via_colab_upload(
    session: str,
    tar_bytes: bytes,
    drive_root: str,
    comfy_root: str,
    workflows_only: bool,
    expected_sha256: str,
) -> None:
    with tempfile.TemporaryDirectory(prefix="comfy_sync_") as tmp:
        tmp_dir = pathlib.Path(tmp)
        if len(tar_bytes) <= _UPLOAD_PART_BYTES:
            local_tar = tmp_dir / "_comfy_sync.tar.gz"
            local_tar.write_bytes(tar_bytes)
            print(
                f"[comfy-cloud] Uploading sync archive ({len(tar_bytes) / (1024 * 1024):.2f} MB) via colab upload...",
                flush=True,
            )
            upload_file(session, local_tar, "content/_comfy_sync.tar.gz", max_retries=2)
            script = _remote_extract_script(
                drive_root,
                comfy_root,
                workflows_only,
                tar_path="/content/_comfy_sync.tar.gz",
                expected_sha256=expected_sha256,
            )
        else:
            slices = [tar_bytes[i : i + _UPLOAD_PART_BYTES] for i in range(0, len(tar_bytes), _UPLOAD_PART_BYTES)]
            total_parts = len(slices)
            part_fs_paths: list[str] = []
            for idx, chunk in enumerate(slices):
                part_name = f"_comfy_sync.part{idx:03d}"
                local_part = tmp_dir / part_name
                local_part.write_bytes(chunk)
                print(
                    f"[comfy-cloud] Uploading sync archive part {idx + 1}/{total_parts} "
                    f"({len(chunk) / (1024 * 1024):.2f} MB)...",
                    flush=True,
                )
                upload_file(session, local_part, f"content/{part_name}", max_retries=2)
                part_fs_paths.append(f"/content/{part_name}")

            tar_target = _REMOTE_TMP_TAR
            extract_py = _remote_extract_script(
                drive_root,
                comfy_root,
                workflows_only,
                tar_path=tar_target,
                expected_sha256=expected_sha256,
                cleanup_paths=part_fs_paths,
            )
            script = _build_multipart_extract_script(part_fs_paths, tar_target, extract_py, expected_sha256)

    rc, out = exec_script(session, script, timeout=180, max_retries=2, stream=True)
    if rc != 0 or "LIVE_SYNC_APPLIED" not in out:
        raise ColabCliError(f"Remote extraction after colab upload failed: {out}")


def _upload_via_exec_chunks(session: str, tar_bytes: bytes, extract_py: str) -> None:
    b64 = base64.b64encode(tar_bytes).decode("ascii")
    chunk_size = 1_000_000
    init_code = "import pathlib\np = pathlib.Path('/tmp/_comfy_sync.tar.gz.b64')\np.write_text('', encoding='ascii')\n"
    rc, out = exec_script(session, init_code, timeout=60, max_retries=2, stream=False)
    if rc != 0:
        raise ColabCliError(f"Failed to initialize live sync buffer: {out}")

    for idx in range(0, len(b64), chunk_size):
        chunk = b64[idx : idx + chunk_size]
        append_code = (
            "import pathlib\n"
            f"with open('/tmp/_comfy_sync.tar.gz.b64', 'a', encoding='ascii') as f:\n"
            f"    f.write({chunk!r})\n"
        )
        rc, out = exec_script(session, append_code, timeout=60, max_retries=2, stream=False)
        if rc != 0:
            raise ColabCliError(f"Failed uploading chunk {idx // chunk_size}: {out}")

    finish_code = (
        "import base64, pathlib\n"
        "b64_p = pathlib.Path('/tmp/_comfy_sync.tar.gz.b64')\n"
        "pathlib.Path('/tmp/_comfy_sync.tar.gz').write_bytes(base64.b64decode(b64_p.read_text(encoding='ascii')))\n"
        "b64_p.unlink(missing_ok=True)\n" + extract_py
    )
    rc, out = exec_script(session, finish_code, timeout=180, max_retries=2, stream=True)
    if rc != 0 or "LIVE_SYNC_APPLIED" not in out:
        raise ColabCliError(f"Remote extraction failed: {out}")


def sync_live(
    cfg: KitConfig,
    session: str,
    *,
    workflows_only: bool = False,
    plugins_only: bool = False,
    restart: bool = False,
    port: int | None = None,
) -> LiveSyncResult:
    tar_bytes, stats = build_sync_tar_gz(cfg, workflows_only=workflows_only, plugins_only=plugins_only)
    digest = hashlib.sha256(tar_bytes).hexdigest()

    try:
        _upload_via_colab_upload(
            session,
            tar_bytes,
            cfg.colab.drive_root,
            cfg.colab.remote_comfy_root,
            workflows_only,
            digest,
        )
        stats["transport"] = "upload"
    except ColabCliError as upload_exc:
        print(f"[comfy-cloud] colab upload failed ({upload_exc}); trying SSH...", flush=True)
        extract_py = _remote_extract_script(
            cfg.colab.drive_root,
            cfg.colab.remote_comfy_root,
            workflows_only,
            tar_path=_REMOTE_TMP_TAR,
            expected_sha256=digest,
        )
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
        payload = build_link_start_payload(
            cfg,
            include_stager=True,
            remote_port=port or cfg.colab.remote_port,
            restart_comfyui=True,
        )
        script = render_remote_script("link_and_start.py", payload)
        rc, _ = exec_script(session, script, timeout=0, max_retries=2, stream=True)
        if rc != 0:
            raise ColabCliError(f"Failed restarting ComfyUI after sync (exit {rc})")
        stats["restarted"] = True
    else:
        stats["restarted"] = False

    return stats
