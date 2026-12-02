"""Run LoRA project operations on a Colab session and its mounted Drive."""

from __future__ import annotations

import base64
import gzip
import io
import json
import tarfile
import tempfile
import threading
from collections.abc import Callable
from pathlib import Path
from typing import cast

from comfy_kit.cloud.colab_runner import ColabCliError, check_drive_mounted, exec_script, upload_file

from .colab_train_ops import (
    poll_detached_colab_train,
    probe_colab_training_readiness,
    resolve_base_model_download,
    start_detached_colab_train,
    stream_existing_colab_train,
)
from .project import (
    DEFAULT_DRIVE_ROOT,
    DEFAULT_LORA_CLOUD_ROOT,
    ProjectPaths,
    atomic_write_text,
    default_project_toml,
)


def _require_drive(session: str, drive_root: str) -> None:
    if not check_drive_mounted(session, drive_root):
        raise ColabCliError(f"Google Drive is not mounted at {drive_root} on session '{session}'.")


def _exec_checked(session: str, script: str, *, timeout: float = 120.0, stream: bool = True) -> str:
    rc, output = exec_script(session, script, timeout=timeout, stream=stream)
    if rc != 0:
        raise ColabCliError(f"`colab exec -s {session}` failed (exit {rc}):\n{output}")
    return output


def build_lora_toolchain_tar_gz() -> bytes:
    lora_dir = Path(__file__).resolve().parent
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        marker = tarfile.TarInfo("src/comfy_studio/__init__.py")
        marker.size = 0
        archive.addfile(marker, io.BytesIO())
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
    _require_drive(session, drive_root)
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
    _require_drive(session, drive_root)
    archive = build_lora_toolchain_tar_gz()
    with tempfile.NamedTemporaryFile(suffix=".tar.gz", prefix="lora_tc_", delete=False) as temporary:
        temporary.write(archive)
        tar_file = Path(temporary.name)
    try:
        upload_file(session, tar_file, "content/_lora_toolchain.tar.gz")
    finally:
        tar_file.unlink(missing_ok=True)

    script = f"""import pathlib, shutil, tarfile, tempfile
root = pathlib.Path({lora_root!r})
dst = root / "toolchain"
tar_path = pathlib.Path("/content/_lora_toolchain.tar.gz")
root.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(prefix=".tc_stage_", dir="/content") as tmp:
    stage = pathlib.Path(tmp) / "incoming"
    stage.mkdir()
    with tarfile.open(tar_path, "r:gz") as tf:
        tf.extractall(stage, filter="data")
    if dst.exists():
        shutil.rmtree(dst)
    shutil.copytree(stage, dst)
tar_path.unlink(missing_ok=True)
print("LORA_TOOLCHAIN_SYNCED", dst, "bytes=", {len(archive)})
"""
    return _exec_checked(session, script, timeout=120.0)


def colab_run_module(
    *,
    session: str,
    project: str,
    subcommand: str,
    extra_args: list[str] | None = None,
    lora_root: str = DEFAULT_LORA_CLOUD_ROOT,
    drive_root: str = DEFAULT_DRIVE_ROOT,
    timeout: float = 0.0,
) -> str:
    if subcommand not in {"audit", "prepare", "plan-train"}:
        raise ValueError(f"Unsupported LoRA project operation: {subcommand}")
    _require_drive(session, drive_root)
    project_dir = f"{lora_root}/projects/{project}"
    toolchain_src = f"{lora_root}/toolchain/src"
    script = f"""import argparse, pathlib, sys
sys.path.insert(0, {toolchain_src!r})
from comfy_studio.lora.audit import run_audit
from comfy_studio.lora.prepare import run_prepare
from comfy_studio.lora.train_builder import build_train_plan
parser = argparse.ArgumentParser()
parser.add_argument("--allow-untagged", action="store_true")
parser.add_argument("--preset", choices=("locon", "lora"))
parser.add_argument("--target-steps", type=int)
parser.add_argument("--model-path")
args = parser.parse_args({(extra_args or [])!r})
project = pathlib.Path({project_dir!r})
command = {subcommand!r}
if command == "audit":
    print(run_audit(project)[1])
elif command == "prepare":
    print(run_prepare(project, allow_untagged=args.allow_untagged))
else:
    print(build_train_plan(project, preset=args.preset, target_steps=args.target_steps,
                           base_model_path=args.model_path))
"""
    return _exec_checked(session, script, timeout=timeout, stream=True)


def colab_setup(*, session: str, lora_root: str = DEFAULT_LORA_CLOUD_ROOT, drive_root: str = DEFAULT_DRIVE_ROOT) -> str:
    _require_drive(session, drive_root)
    setup_py = f"{lora_root}/toolchain/src/comfy_studio/lora/remote/setup_train_env.py"
    script = f"""import runpy, sys
sys.argv = [{setup_py!r}]
_ = runpy.run_path({setup_py!r}, run_name="__main__")
"""
    output = _exec_checked(session, script, timeout=0.0, stream=True)
    if "LORA_SETUP_OK" not in output:
        raise ColabCliError(f"Remote setup did not complete cleanly on '{session}':\n{output}")
    return output


def colab_train(
    *,
    session: str,
    project: str,
    preset: str | None = None,
    resume: bool = False,
    target_steps: int | None = None,
    max_train_steps: int | None = None,
    base_model: str | None = None,
    lora_root: str = DEFAULT_LORA_CLOUD_ROOT,
    drive_root: str = DEFAULT_DRIVE_ROOT,
    cancel_event: threading.Event | None = None,
    log_fn: Callable[[str], None] | None = None,
) -> str:
    return start_detached_colab_train(
        session=session,
        project=project,
        preset=preset,
        resume=resume,
        target_steps=target_steps,
        max_train_steps=max_train_steps,
        base_model=base_model,
        lora_root=lora_root,
        drive_root=drive_root,
        cancel_event=cancel_event,
        log_fn=log_fn,
    )


__all__ = [
    "build_dataset_bundle_tar_gz",
    "build_lora_toolchain_tar_gz",
    "colab_deploy_lora",
    "colab_init",
    "colab_pull_reports",
    "colab_push_dataset",
    "colab_run_module",
    "colab_setup",
    "colab_sync",
    "colab_train",
    "poll_detached_colab_train",
    "probe_colab_training_readiness",
    "resolve_base_model_download",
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
    _require_drive(session, drive_root)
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
    start = output.find("LORA_REPORTS_BEGIN")
    end = output.find("LORA_REPORTS_END")
    if start < 0 or end <= start:
        raise ColabCliError(f"Unexpected report payload from Colab:\n{output}")
    decoded: object = json.loads(output[start + len("LORA_REPORTS_BEGIN") : end].strip())
    if not isinstance(decoded, dict):
        raise ColabCliError("Unexpected report payload from Colab: expected an object.")
    written: list[Path] = []
    dest_dir = local_project_dir.resolve() / "03_reports"
    dest_dir.mkdir(parents=True, exist_ok=True)
    for name, encoded in cast(dict[str, object], decoded).items():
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
    _require_drive(session, drive_root)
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


def build_dataset_bundle_tar_gz(local_project_dir: Path) -> tuple[bytes, int]:
    paths = ProjectPaths(local_project_dir.resolve())
    if not paths.config_file.is_file():
        raise FileNotFoundError(f"Missing project.toml in {paths.root}")
    if not paths.dataset_subset_dir.is_dir():
        raise FileNotFoundError(f"Prepared dataset directory not found: {paths.dataset_subset_dir}")
    subset_files = [p for p in sorted(paths.dataset_subset_dir.iterdir()) if p.is_file() and not p.name.startswith(".")]
    if not subset_files:
        raise ValueError(f"No prepared dataset files found in {paths.dataset_subset_dir}. Run `prepare` first.")

    buffer = io.BytesIO()
    count = 0
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        archive.add(paths.config_file, arcname="project.toml", recursive=False)
        for item in subset_files:
            archive.add(item, arcname=f"02_dataset/1_style/{item.name}", recursive=False)
            count += 1
        for report_file in (paths.dataset_manifest_file, paths.exclude_file, paths.audit_report_file):
            if report_file.is_file():
                archive.add(report_file, arcname=f"03_reports/{report_file.name}", recursive=False)
    return buffer.getvalue(), count


def colab_push_dataset(
    *,
    session: str,
    project: str,
    local_project_dir: Path,
    lora_root: str = DEFAULT_LORA_CLOUD_ROOT,
    drive_root: str = DEFAULT_DRIVE_ROOT,
) -> str:
    _require_drive(session, drive_root)
    archive, file_count = build_dataset_bundle_tar_gz(local_project_dir)
    with tempfile.NamedTemporaryFile(suffix=".tar.gz", prefix="lora_ds_", delete=False) as temporary:
        temporary.write(archive)
        tar_file = Path(temporary.name)
    try:
        upload_file(session, tar_file, "content/_lora_dataset.tar.gz")
    finally:
        tar_file.unlink(missing_ok=True)

    proj_dir = f"{lora_root}/projects/{project}"
    script = f"""import pathlib, shutil, tarfile, tempfile
proj = pathlib.Path({proj_dir!r})
tar_path = pathlib.Path("/content/_lora_dataset.tar.gz")
for rel in ("01_raw", "02_dataset/1_style", "03_reports", "04_output/checkpoints", "04_output/logs", "04_output/state"):
    (proj / rel).mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(prefix=".ds_stage_", dir="/content") as tmp:
    stage = pathlib.Path(tmp) / "incoming"
    stage.mkdir()
    with tarfile.open(tar_path, "r:gz") as tf:
        tf.extractall(stage, filter="data")
    shutil.copy2(stage / "project.toml", proj / "project.toml")
    dst_subset = proj / "02_dataset" / "1_style"
    if dst_subset.exists():
        shutil.rmtree(dst_subset)
    shutil.copytree(stage / "02_dataset" / "1_style", dst_subset)
    rep_src = stage / "03_reports"
    if rep_src.is_dir():
        for f in rep_src.iterdir():
            if f.is_file():
                shutil.copy2(f, proj / "03_reports" / f.name)
tar_path.unlink(missing_ok=True)
print("LORA_DATASET_PUSHED", proj, "files=", {file_count}, "bytes=", {len(archive)})
"""
    return _exec_checked(session, script, timeout=180.0)
