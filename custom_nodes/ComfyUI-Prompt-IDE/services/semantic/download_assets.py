from __future__ import annotations

import argparse
import json
import shutil
import threading
from collections.abc import Callable, Mapping, Sequence
from datetime import datetime
from pathlib import Path

from assets import (
    MANIFEST,
    AssetError,
    data_hashes,
    emit_event,
    model_file_matches,
    sha256,
    validate_dataset,
    validate_model,
)
from huggingface_hub import BucketFile, download_bucket_files, list_bucket_tree, snapshot_download


def byte_progress(
    folder: Path,
    entries: Sequence[Mapping[str, object]],
    phase: str,
    action: Callable[[], object],
) -> None:
    total = sum(int(entry["size"]) for entry in entries if isinstance(entry.get("size"), int))
    stopped = threading.Event()

    def report() -> None:
        complete = sum(
            int(entry["size"])
            for entry in entries
            if isinstance(entry.get("path"), str)
            and isinstance(entry.get("size"), int)
            and model_file_matches(folder / entry["path"], entry, verify_hash=False)
        )
        emit_event(phase=phase, completedBytes=complete, totalBytes=total)

    def monitor() -> None:
        while not stopped.wait(1):
            report()

    report()
    thread = threading.Thread(target=monitor, daemon=True)
    thread.start()
    try:
        action()
        report()
    finally:
        stopped.set()
        thread.join()


def download_dataset(root: Path) -> None:
    manifest = MANIFEST["bucket"]
    target = root / "data"
    try:
        validate_dataset(target)
        emit_event(phase="data", completedBytes=manifest["bytes"], totalBytes=manifest["bytes"])
        return
    except AssetError:
        pass
    remote_files = {
        file.path: file
        for file in list_bucket_tree(manifest["id"], recursive=True, token=False)
        if isinstance(file, BucketFile)
    }
    try:
        previous_hashes = json.loads((target / ".prompt-ide-data.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        previous_hashes = {}
    if not isinstance(previous_hashes, dict):
        previous_hashes = {}
    staging = root / "data-staging"
    staging.mkdir(exist_ok=True)
    downloads: list[tuple[BucketFile, Path]] = []
    for entry in manifest["files"]:
        path = entry["path"]
        remote = remote_files.get(path)
        if remote is None:
            raise AssetError("DATASET_INCOMPLETE", f"上游词库缺少锁定文件：{path}")
        uploaded_at = datetime.fromisoformat(entry["uploadedAt"])
        if remote.size != entry["size"] or remote.xet_hash != entry["xetHash"] or remote.uploaded_at != uploaded_at:
            raise AssetError("DATASET_MISMATCH", f"上游词库与锁定快照不符：{path}")
        destination = staging / path
        destination.parent.mkdir(parents=True, exist_ok=True)
        previous = target / path
        known_hash = previous_hashes.get(path)
        if (
            isinstance(known_hash, str)
            and previous.is_file()
            and previous.stat().st_size == entry["size"]
            and sha256(previous) == known_hash
        ):
            shutil.copyfile(previous, destination)
            continue
        downloads.append((remote, destination))
    byte_progress(
        staging,
        manifest["files"],
        "data",
        lambda: download_bucket_files(manifest["id"], downloads, raise_on_missing_files=True, token=False),
    )
    validate_dataset(staging, verify_hashes=False)
    _ = (staging / ".prompt-ide-data.json").write_text(json.dumps(data_hashes(staging)), encoding="utf-8")
    if target.exists():
        shutil.rmtree(target)
    _ = staging.replace(target)


def download_model(root: Path) -> None:
    manifest = MANIFEST["model"]
    model = root / "models" / "bge-m3"
    model.mkdir(parents=True, exist_ok=True)
    for entry in manifest["files"]:
        path = model / entry["path"]
        if path.exists() and not model_file_matches(path, entry):
            path.unlink()
    byte_progress(
        model,
        manifest["files"],
        "model",
        lambda: snapshot_download(
            repo_id=manifest["id"],
            revision=manifest["revision"],
            local_dir=model,
            allow_patterns=[entry["path"] for entry in manifest["files"]],
            token=False,
        ),
    )
    validate_model(model, verify_hashes=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Download the locked semantic assets.")
    _ = parser.add_argument("--root", required=True, type=Path)
    root = Path(str(parser.parse_args().root)).resolve()
    try:
        download_dataset(root)
        download_model(root)
    except AssetError as error:
        emit_event(error=str(error), code=error.code)
        raise SystemExit(1) from error


if __name__ == "__main__":
    main()
