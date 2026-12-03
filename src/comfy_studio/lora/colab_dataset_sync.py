"""Incremental, chunked, resumable dataset sync from local LoRA project to Google Colab."""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import re
import subprocess
import tarfile
import tempfile
import threading
from pathlib import Path
from typing import Protocol, cast

from comfy_kit.cloud.colab_runner import ColabCliError
from comfy_kit.cloud.ssh_tunnel import ensure_ssh_key
from comfy_kit.manifest import load_kit_config

from .project import IMAGE_SUFFIXES, ProjectPaths, sha256_file

DATASET_UPLOAD_PART_BYTES = 4 * 1024 * 1024
_REMOTE_TMP_TAR = "/content/_lora_dataset.tar.gz"
PROBE_BEGIN = "LORA_DS_PROBE_BEGIN"
PROBE_END = "LORA_DS_PROBE_END"
_ANSI_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")
_IPYTHON_TB_RE = re.compile(r"Traceback\s*\(most recent call\s+last\)")


def _check_exec_result(session: str, rc: int, output: str) -> str:
    if rc != 0 or _IPYTHON_TB_RE.search(_ANSI_RE.sub("", output)):
        raise ColabCliError(f"`colab exec -s {session}` failed (exit {rc}):\n{output}")
    return output


def _validated_subset_files(local_project_dir: Path) -> tuple[ProjectPaths, list[Path]]:
    paths = ProjectPaths(local_project_dir.resolve())
    if not paths.config_file.is_file():
        raise FileNotFoundError(f"Missing project.toml in {paths.root}")
    if not paths.dataset_subset_dir.is_dir():
        raise FileNotFoundError(f"Prepared dataset directory not found: {paths.dataset_subset_dir}")
    files = [p for p in sorted(paths.dataset_subset_dir.iterdir()) if p.is_file() and not p.name.startswith(".")]
    if not files:
        raise ValueError(f"No prepared dataset files found in {paths.dataset_subset_dir}. Run `prepare` first.")
    return paths, files


class CheckDriveFn(Protocol):
    def __call__(self, name: str, drive_root: str, /) -> bool: ...


class UploadFn(Protocol):
    def __call__(self, name: str, local_path: Path, remote_path: str, /) -> None: ...


class ExecFn(Protocol):
    def __call__(
        self, name: str, script_text: str, /, *, timeout: float = 0, stream: bool = True
    ) -> tuple[int, str]: ...


class SshRunFn(Protocol):
    def __call__(
        self, name: str, identity: Path, remote_cmd: str, /, *, stdin_bytes: bytes | None = None
    ) -> subprocess.CompletedProcess[bytes]: ...


def build_dataset_bundle_tar_gz(
    local_project_dir: Path,
    *,
    include_subset_names: set[str] | None = None,
) -> tuple[bytes, int]:
    """Pack project.toml, reports, and selected 02_dataset/1_style files into a deterministic .tar.gz."""
    paths, subset_files = _validated_subset_files(local_project_dir)

    buffer = io.BytesIO()
    count = 0
    with (
        gzip.GzipFile(fileobj=buffer, mode="wb", compresslevel=1, mtime=0) as gz,
        tarfile.open(fileobj=gz, mode="w") as archive,
    ):
        archive.add(paths.config_file, arcname="project.toml", recursive=False)
        for item in subset_files:
            if include_subset_names is None or item.name in include_subset_names:
                archive.add(item, arcname=f"02_dataset/1_style/{item.name}", recursive=False)
                count += 1
        for report_file in (
            paths.dataset_manifest_file,
            paths.exclude_file,
            paths.audit_report_file,
            paths.watermark_masks_file,
        ):
            if report_file.is_file():
                archive.add(report_file, arcname=f"03_reports/{report_file.name}", recursive=False)
    return buffer.getvalue(), count


def _probe_remote_state(
    session: str,
    proj_dir: str,
    exec_fn: ExecFn,
) -> tuple[dict[str, list[object]], dict[str, int]]:
    script = f"""import json, pathlib
proj = pathlib.Path({proj_dir!r})
manifest_p = proj / "03_reports" / ".synced_files.json"
subset_dir = proj / "02_dataset" / "1_style"
synced = {{}}
if manifest_p.is_file() and subset_dir.is_dir():
    try:
        raw = json.loads(manifest_p.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            for name, meta in raw.items():
                fp = subset_dir / str(name)
                if isinstance(meta, list) and len(meta) == 2 and fp.is_file() and fp.stat().st_size == meta[0]:
                    synced[str(name)] = meta
    except (OSError, ValueError):
        pass
parts = {{
    p.name: int(p.stat().st_size)
    for p in pathlib.Path("/content").glob("_lora_ds_*.part*")
    if p.is_file()
}}
print({PROBE_BEGIN!r})
print(json.dumps({{"synced": synced, "parts": parts}}))
print({PROBE_END!r})
"""
    try:
        rc, out = exec_fn(session, script, timeout=60.0, stream=False)
        start, end = out.find(PROBE_BEGIN), out.find(PROBE_END)
        if rc != 0 or start < 0 or end <= start:
            return {}, {}
        parsed: object = json.loads(out[start + len(PROBE_BEGIN) : end].strip())
    except (ColabCliError, OSError, ValueError):
        return {}, {}
    if not isinstance(parsed, dict):
        return {}, {}
    payload = cast(dict[str, object], parsed)
    raw_synced = payload.get("synced")
    raw_parts = payload.get("parts")
    synced: dict[str, list[object]] = (
        {str(k): v for k, v in cast(dict[str, object], raw_synced).items() if isinstance(v, list)}
        if isinstance(raw_synced, dict)
        else {}
    )
    parts: dict[str, int] = (
        {str(k): int(v) for k, v in cast(dict[str, object], raw_parts).items() if isinstance(v, int)}
        if isinstance(raw_parts, dict)
        else {}
    )
    return synced, parts


def _build_apply_script(
    *,
    proj_dir: str,
    tar_path: str,
    expected_sha256: str,
    expected_names: list[str],
    synced_manifest: dict[str, list[object]],
    images_changed: bool,
    full_replace: bool,
    file_count: int,
    archive_bytes: int,
    part_paths: list[str] | None = None,
) -> str:
    return f"""import hashlib, json, pathlib, shutil, tarfile, tempfile
proj = pathlib.Path({proj_dir!r})
tar_path = pathlib.Path({tar_path!r})
part_paths = [pathlib.Path(p) for p in {(part_paths or [])!r}]
expected_sha = {expected_sha256!r}
expected_names = set({expected_names!r})
synced_manifest = {synced_manifest!r}
images_changed = {images_changed!r}
full_replace = {full_replace!r}

def file_sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        while chunk := fh.read(1048576):
            digest.update(chunk)
    return digest.hexdigest()

apply_stamp = proj / "03_reports" / ".dataset_apply.sha256"
if (
    not tar_path.is_file()
    and not any(p.is_file() for p in part_paths)
    and expected_sha
    and apply_stamp.is_file()
    and apply_stamp.read_text(encoding="utf-8").strip() == expected_sha
):
    print("LORA_DATASET_PUSHED", proj, "files=", {file_count}, "bytes=", {archive_bytes}, "(already applied)")
else:
    if part_paths:
        needs_assemble = not (tar_path.is_file() and expected_sha and file_sha256(tar_path) == expected_sha)
        if needs_assemble:
            with open(tar_path, "wb") as out_fh:
                for part_p in part_paths:
                    out_fh.write(part_p.read_bytes())

    if expected_sha:
        actual = file_sha256(tar_path)
        if actual != expected_sha:
            raise RuntimeError(f"Dataset archive SHA256 mismatch: expected {{expected_sha}}, got {{actual}}")

    for rel in (
        "01_raw", "02_dataset/1_style", "03_reports",
        "04_output/checkpoints", "04_output/logs", "04_output/state",
    ):
        (proj / rel).mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".ds_stage_", dir="/content") as tmp:
        stage = pathlib.Path(tmp) / "incoming"
        stage.mkdir()
        with tarfile.open(tar_path, "r:gz") as tf:
            tf.extractall(stage, filter="data")
        shutil.copy2(stage / "project.toml", proj / "project.toml")
        dst_subset = proj / "02_dataset" / "1_style"
        src_subset = stage / "02_dataset" / "1_style"
        if full_replace:
            if dst_subset.exists():
                shutil.rmtree(dst_subset)
            shutil.copytree(src_subset, dst_subset)
        else:
            dst_subset.mkdir(parents=True, exist_ok=True)
            for existing in list(dst_subset.iterdir()):
                if not existing.is_file():
                    continue
                if existing.suffix.lower() == ".npz":
                    if images_changed:
                        existing.unlink()
                elif existing.name not in expected_names:
                    existing.unlink()
            if src_subset.is_dir():
                for item in src_subset.iterdir():
                    if item.is_file():
                        shutil.copy2(item, dst_subset / item.name)
        rep_src = stage / "03_reports"
        if rep_src.is_dir():
            for f in rep_src.iterdir():
                if f.is_file():
                    shutil.copy2(f, proj / "03_reports" / f.name)

    (proj / "03_reports" / ".synced_files.json").write_text(json.dumps(synced_manifest), encoding="utf-8")
    if expected_sha:
        apply_stamp.write_text(expected_sha, encoding="utf-8")
    tar_path.unlink(missing_ok=True)
    for part_p in part_paths:
        part_p.unlink(missing_ok=True)
    for stale in pathlib.Path("/content").glob("_lora_ds_*.part*"):
        stale.unlink(missing_ok=True)
    print("LORA_DATASET_PUSHED", proj, "files=", {file_count}, "bytes=", {archive_bytes})
"""


def _upload_single_and_apply(
    session: str,
    archive: bytes,
    apply_script: str,
    upload_fn: UploadFn,
    exec_fn: ExecFn,
    *,
    timeout: float,
) -> str:
    with tempfile.NamedTemporaryFile(suffix=".tar.gz", prefix="lora_ds_", delete=False) as temporary:
        temporary.write(archive)
        tar_file = Path(temporary.name)
    try:
        upload_fn(session, tar_file, "content/_lora_dataset.tar.gz")
    finally:
        tar_file.unlink(missing_ok=True)
    rc, output = exec_fn(session, apply_script, timeout=timeout, stream=True)
    return _check_exec_result(session, rc, output)


def _upload_chunked_or_ssh(
    session: str,
    archive: bytes,
    digest: str,
    part_bytes: int,
    existing_parts: dict[str, int],
    cancel_event: threading.Event | None,
    upload_fn: UploadFn,
    ssh_run_fn: SshRunFn,
) -> list[str] | None:
    slices = [archive[i : i + part_bytes] for i in range(0, len(archive), part_bytes)]
    total_parts = len(slices)
    part_fs_paths: list[str] = []
    try:
        with tempfile.TemporaryDirectory(prefix="lora_ds_parts_") as tmp_dir:
            tmp_root = Path(tmp_dir)
            for idx, chunk in enumerate(slices):
                if cancel_event is not None and cancel_event.is_set():
                    raise ColabCliError("Dataset upload cancelled.")
                part_name = f"_lora_ds_{digest[:12]}.part{idx:04d}"
                part_fs_paths.append(f"/content/{part_name}")
                if existing_parts.get(part_name) == len(chunk):
                    print(f"[lora-push] Part {idx + 1}/{total_parts} already on Colab, skipping...", flush=True)
                    continue
                local_part = tmp_root / part_name
                local_part.write_bytes(chunk)
                size_mb = len(chunk) / (1024 * 1024)
                print(
                    f"[lora-push] Uploading dataset part {idx + 1}/{total_parts} ({size_mb:.2f} MB)...",
                    flush=True,
                )
                upload_fn(session, local_part, f"content/{part_name}")
        return part_fs_paths
    except ColabCliError as upload_exc:
        if cancel_event is not None and cancel_event.is_set():
            raise
        print(f"[lora-push] Chunked colab upload failed ({upload_exc}); trying SSH stream fallback...", flush=True)
        try:
            key_path = ensure_ssh_key(load_kit_config().colab.ssh_key_path)
            ssh_res = ssh_run_fn(session, key_path, f"cat > {_REMOTE_TMP_TAR}", stdin_bytes=archive)
        except (OSError, subprocess.SubprocessError) as ssh_exc:
            raise ColabCliError(
                f"Dataset upload failed via colab upload ({upload_exc}) and SSH fallback ({ssh_exc})."
            ) from upload_exc
        if ssh_res.returncode != 0:
            ssh_err = (ssh_res.stderr or b"").decode("utf-8", errors="replace").strip()
            raise ColabCliError(
                f"Dataset upload failed via colab upload ({upload_exc}) and "
                f"SSH fallback (exit {ssh_res.returncode}: {ssh_err})."
            ) from upload_exc
        return None


def push_dataset_to_colab(
    *,
    session: str,
    project: str,
    local_project_dir: Path,
    lora_root: str,
    drive_root: str,
    cancel_event: threading.Event | None = None,
    part_bytes: int = DATASET_UPLOAD_PART_BYTES,
    check_drive_fn: CheckDriveFn,
    upload_fn: UploadFn,
    exec_fn: ExecFn,
    ssh_run_fn: SshRunFn,
) -> str:
    """Push a prepared LoRA dataset to Colab using fast, incremental, chunked, and SSH-resilient upload."""
    if not check_drive_fn(session, drive_root):
        raise ColabCliError(f"Google Drive is not mounted at {drive_root} on session '{session}'.")
    if cancel_event is not None and cancel_event.is_set():
        raise ColabCliError("Dataset upload cancelled.")

    _, subset_files = _validated_subset_files(local_project_dir)

    local_manifest: dict[str, list[object]] = {p.name: [int(p.stat().st_size), sha256_file(p)] for p in subset_files}
    expected_names = list(local_manifest)
    total_local_bytes = sum(int(cast(int, meta[0])) for meta in local_manifest.values())
    proj_dir = f"{lora_root}/projects/{project}"

    def make_script(
        digest: str, count: int, size: int, *, img_chg: bool, full: bool, parts: list[str] | None = None
    ) -> str:
        return _build_apply_script(
            proj_dir=proj_dir,
            tar_path=_REMOTE_TMP_TAR,
            expected_sha256=digest,
            expected_names=expected_names,
            synced_manifest=local_manifest,
            images_changed=img_chg,
            full_replace=full,
            file_count=count,
            archive_bytes=size,
            part_paths=parts,
        )

    if total_local_bytes <= part_bytes:
        archive, file_count = build_dataset_bundle_tar_gz(local_project_dir)
        if len(archive) <= part_bytes:
            digest = hashlib.sha256(archive).hexdigest()
            script = make_script(digest, file_count, len(archive), img_chg=True, full=True)
            return _upload_single_and_apply(session, archive, script, upload_fn, exec_fn, timeout=180.0)

    remote_synced, existing_parts = _probe_remote_state(session, proj_dir, exec_fn)
    changed_names = {n for n, m in local_manifest.items() if remote_synced.get(n) != m}
    removed_names = set(remote_synced) - set(local_manifest)
    images_changed = any(Path(n).suffix.lower() in IMAGE_SUFFIXES for n in (changed_names | removed_names))

    archive, file_count = build_dataset_bundle_tar_gz(local_project_dir, include_subset_names=changed_names)
    digest = hashlib.sha256(archive).hexdigest()
    print(
        f"[lora-push] Dataset sync: {len(changed_names)}/{len(local_manifest)} changed files "
        f"({len(archive) / (1024 * 1024):.2f} MB), {len(local_manifest) - len(changed_names)} unchanged on Drive.",
        flush=True,
    )

    if len(archive) <= part_bytes:
        script = make_script(digest, file_count, len(archive), img_chg=images_changed, full=False)
        return _upload_single_and_apply(session, archive, script, upload_fn, exec_fn, timeout=240.0)

    part_fs_paths = _upload_chunked_or_ssh(
        session, archive, digest, part_bytes, existing_parts, cancel_event, upload_fn, ssh_run_fn
    )
    script = make_script(digest, file_count, len(archive), img_chg=images_changed, full=False, parts=part_fs_paths)
    rc, output = exec_fn(session, script, timeout=300.0, stream=True)
    return _check_exec_result(session, rc, output)
