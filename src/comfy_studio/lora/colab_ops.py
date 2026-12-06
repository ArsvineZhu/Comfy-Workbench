"""Run LoRA project operations on a Colab session and its mounted Drive."""

from __future__ import annotations

import base64
import gzip
import hashlib
import io
import tarfile
import tempfile
import threading
from pathlib import Path

from comfy_kit.cloud.colab_runner import check_drive_mounted, exec_script, ssh_run, upload_file
from comfy_kit.cloud.colab_sdk_adapter import ColabCliError
from comfy_kit.cloud.remote_io import exec_checked, parse_marker_json, require_drive_mounted

from .colab_dataset_sync import build_dataset_bundle_tar_gz, push_dataset_to_colab
from .colab_train_ops import (
    poll_detached_colab_train,
    probe_colab_training_readiness,
    resolve_base_model_download,
    start_detached_colab_train,
    stream_existing_colab_train,
)
from .project import DEFAULT_DRIVE_ROOT, DEFAULT_LORA_CLOUD_ROOT, atomic_write_text, default_project_toml


def _exec_checked(session: str, script: str, *, timeout: float = 120.0, stream: bool = True) -> str:
    return exec_checked(session, script, timeout=timeout, stream=stream, exec_fn=exec_script)


def build_lora_toolchain_tar_gz() -> bytes:
    lora_dir = Path(__file__).resolve().parent
    studio_pkg_dir = lora_dir.parent
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        marker = tarfile.TarInfo("src/comfy_studio/__init__.py")
        marker.size = 0
        archive.addfile(marker, io.BytesIO())
        for shared_name in ("image_regions.py", "paths.py", "tags.py"):
            archive.add(studio_pkg_dir / shared_name, arcname=f"src/comfy_studio/{shared_name}", recursive=False)
        for path in sorted(lora_dir.rglob("*")):
            if path.is_file() and "__pycache__" not in path.parts and path.suffix not in {".pyc", ".pyo"}:
                archive.add(
                    path, arcname=f"src/comfy_studio/lora/{path.relative_to(lora_dir).as_posix()}", recursive=False
                )
    return buffer.getvalue()


def colab_init(
    *,
    session: str,
    project: str,
    preset: str = "locon",
    drive_root: str = DEFAULT_DRIVE_ROOT,
    lora_root: str = DEFAULT_LORA_CLOUD_ROOT,
) -> str:
    require_drive_mounted(session, drive_root)
    project_toml = default_project_toml(project, preset=preset)
    exclude_header = "# Put relative paths under 01_raw/ to exclude.\n"
    script = f"""import pathlib
root = pathlib.Path({lora_root!r})
toolchain = root / "toolchain"
proj = root / "projects" / {project!r}
for rel in ("01_raw", "02_dataset/1_style", "03_reports", "04_output/checkpoints", "04_output/logs", "04_output/state"):
    (proj / rel).mkdir(parents=True, exist_ok=True)
toolchain.mkdir(parents=True, exist_ok=True)
cfg = proj / "project.toml"
if not cfg.exists():
    cfg.write_text({project_toml!r}, encoding="utf-8")
excl = proj / "03_reports" / "exclude.txt"
if not excl.exists():
    excl.write_text({exclude_header!r}, encoding="utf-8")
(pathlib.Path({drive_root!r}) / "models" / "loras").mkdir(parents=True, exist_ok=True)
print("LORA_INIT_OK", proj)
"""
    return _exec_checked(session, script, timeout=60.0)


def colab_sync(*, session: str, lora_root: str = DEFAULT_LORA_CLOUD_ROOT, drive_root: str = DEFAULT_DRIVE_ROOT) -> str:
    require_drive_mounted(session, drive_root)
    archive = build_lora_toolchain_tar_gz()
    archive_sha = hashlib.sha256(archive).hexdigest()
    script = f"""import pathlib, shutil, tarfile, tempfile
root = pathlib.Path({lora_root!r})
dst = root / "toolchain"
stamp = dst / ".toolchain.sha256"
tar_path = pathlib.Path("/content/_lora_toolchain.tar.gz")
expected_sha = {archive_sha!r}
root.mkdir(parents=True, exist_ok=True)
if not tar_path.is_file() and stamp.is_file() and stamp.read_text(encoding="utf-8").strip() == expected_sha:
    print("LORA_TOOLCHAIN_SYNCED", dst, "bytes=", {len(archive)}, "(already applied)")
else:
    with tempfile.TemporaryDirectory(prefix=".tc_stage_", dir="/content") as tmp:
        stage = pathlib.Path(tmp) / "incoming"
        stage.mkdir()
        with tarfile.open(tar_path, "r:gz") as tf:
            tf.extractall(stage, filter="data")
        if dst.exists():
            shutil.rmtree(dst)
        shutil.copytree(stage, dst)
    stamp.write_text(expected_sha, encoding="utf-8")
    tar_path.unlink(missing_ok=True)
    print("LORA_TOOLCHAIN_SYNCED", dst, "bytes=", {len(archive)})
"""
    for attempt in range(2):
        with tempfile.NamedTemporaryFile(suffix=".tar.gz", prefix="lora_tc_", delete=False) as temporary:
            temporary.write(archive)
            tar_file = Path(temporary.name)
        try:
            upload_file(session, tar_file, "content/_lora_toolchain.tar.gz")
        finally:
            tar_file.unlink(missing_ok=True)
        try:
            return _exec_checked(session, script, timeout=120.0)
        except ColabCliError as exc:
            if attempt == 0 and "FileNotFoundError" in str(exc):
                continue
            raise
    raise ColabCliError(f"Toolchain sync failed on session '{session}'.")


def colab_setup(*, session: str, lora_root: str = DEFAULT_LORA_CLOUD_ROOT, drive_root: str = DEFAULT_DRIVE_ROOT) -> str:
    require_drive_mounted(session, drive_root)
    setup_py = f"{lora_root}/toolchain/src/comfy_studio/lora/remote/setup_train_env.py"
    script = f"""import runpy, sys
sys.argv = [{setup_py!r}]
_ = runpy.run_path({setup_py!r}, run_name="__main__")
"""
    output = _exec_checked(session, script, timeout=0.0, stream=True)
    if "LORA_SETUP_OK" not in output:
        raise ColabCliError(f"Remote setup did not complete cleanly on '{session}':\n{output}")
    return output


__all__ = [
    "build_dataset_bundle_tar_gz",
    "build_lora_toolchain_tar_gz",
    "colab_deploy_lora",
    "colab_init",
    "colab_pull_reports",
    "colab_push_dataset",
    "colab_setup",
    "colab_sync",
    "poll_detached_colab_train",
    "probe_colab_training_readiness",
    "resolve_base_model_download",
    "start_detached_colab_train",
    "stream_existing_colab_train",
]


def colab_pull_reports(
    *,
    session: str,
    project: str,
    local_project_dir: Path,
    lora_root: str = DEFAULT_LORA_CLOUD_ROOT,
    drive_root: str = DEFAULT_DRIVE_ROOT,
) -> list[Path]:
    require_drive_mounted(session, drive_root)
    reports_dir = f"{lora_root}/projects/{project}/03_reports"
    script = f"""import base64, gzip, json, pathlib
rdir = pathlib.Path({reports_dir!r})
files = {{}}
for name in ("audit_report.md", "exclude.txt", "dataset_manifest.json"):
    p = rdir / name
    if p.is_file():
        files[name] = base64.b64encode(gzip.compress(p.read_bytes())).decode("ascii")
raw_p = rdir / "raw_tags.json"
if raw_p.is_file() and raw_p.stat().st_size <= 5_000_000:
    files["raw_tags.json"] = base64.b64encode(gzip.compress(raw_p.read_bytes())).decode("ascii")
print("LORA_REPORTS_BEGIN")
print(json.dumps(files))
print("LORA_REPORTS_END")
"""
    output = _exec_checked(session, script, timeout=60.0, stream=False)
    decoded = parse_marker_json(output, "LORA_REPORTS_BEGIN", "LORA_REPORTS_END", label="report")
    written: list[Path] = []
    dest_dir = local_project_dir.resolve() / "03_reports"
    dest_dir.mkdir(parents=True, exist_ok=True)
    for name, encoded in decoded.items():
        if name not in {"audit_report.md", "exclude.txt", "dataset_manifest.json", "raw_tags.json"} or not isinstance(
            encoded, str
        ):
            raise ColabCliError("Unexpected report entry from Colab.")
        raw_bytes = gzip.decompress(base64.b64decode(encoded))
        out_path = dest_dir / name
        atomic_write_text(out_path, raw_bytes.decode("utf-8"))
        written.append(out_path)
    return written


def colab_deploy_lora(
    *,
    session: str,
    project: str,
    checkpoint_name: str | None = None,
    drive_root: str = DEFAULT_DRIVE_ROOT,
    lora_root: str = DEFAULT_LORA_CLOUD_ROOT,
) -> str:
    require_drive_mounted(session, drive_root)
    ckpt_dir = f"{lora_root}/projects/{project}/04_output/checkpoints"
    script = f"""import pathlib, shutil, sys
ckpt_dir = pathlib.Path({ckpt_dir!r})
name = {checkpoint_name!r}
candidates = sorted(ckpt_dir.glob("*.safetensors"), key=lambda p: p.stat().st_mtime)
if not candidates:
    print(f"ERROR: No .safetensors in {{ckpt_dir}}", file=sys.stderr)
    sys.exit(2)
src = (ckpt_dir / name) if name else candidates[-1]
if not src.is_file():
    print(f"ERROR: Missing {{src}}", file=sys.stderr)
    sys.exit(2)
for dst_dir in (pathlib.Path({drive_root!r}) / "models" / "loras", pathlib.Path("/content/models_nvme/loras")):
    if dst_dir.parent.exists():
        dst_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst_dir / src.name)
        print("DEPLOYED", dst_dir / src.name)
"""
    return _exec_checked(session, script, timeout=60.0)


def colab_push_dataset(
    *,
    session: str,
    project: str,
    local_project_dir: Path,
    lora_root: str = DEFAULT_LORA_CLOUD_ROOT,
    drive_root: str = DEFAULT_DRIVE_ROOT,
    cancel_event: threading.Event | None = None,
) -> str:
    return push_dataset_to_colab(
        session=session,
        project=project,
        local_project_dir=local_project_dir,
        lora_root=lora_root,
        drive_root=drive_root,
        cancel_event=cancel_event,
        check_drive_fn=check_drive_mounted,
        upload_fn=upload_file,
        exec_fn=exec_script,
        ssh_run_fn=ssh_run,
    )
