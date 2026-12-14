"""Verify a staged Windows portable directory or ZIP archive against BUILD_MANIFEST.json."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import tempfile
from pathlib import Path
from typing import cast
from zipfile import ZipFile

REQUIRED_BINARIES = ("workbench.exe", "comfy-workbench.exe")
REQUIRED_RESOURCE_PATHS = ("config/registry.toml", "manifest.toml", "local.toml.example")
FORBIDDEN_MANIFEST_KEYS = frozenset({"version", "schemaVersion", "schema_version", "apiVersion", "api_version"})
FORBIDDEN_SUFFIXES = (".rs", ".wbdict.zst", ".sqlite3", ".sqlite3-wal", ".sqlite3-shm")
FORBIDDEN_FILENAMES = frozenset(
    {"Cargo.toml", "Cargo.lock", "tauri.conf.json", "comfy-workbench-server.exe", "settings.json", "local.toml", ".env"}
)
FORBIDDEN_PATH_TOKENS = ("src-tauri", "cargo", "tauri")
SECRET_CONTENT_RE = re.compile(
    r"\b(?:cw_ag_[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,})\b"
)


def _sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _find_forbidden_keys(obj: object, prefix: str = "") -> list[str]:
    found: list[str] = []
    if isinstance(obj, dict):
        for k, v in cast("dict[object, object]", obj).items():
            dotted = f"{prefix}.{k}" if prefix else str(k)
            if str(k) in FORBIDDEN_MANIFEST_KEYS:
                found.append(dotted)
            found.extend(_find_forbidden_keys(v, dotted))
    elif isinstance(obj, list):
        for idx, item in enumerate(cast("list[object]", obj)):
            found.extend(_find_forbidden_keys(item, f"{prefix}[{idx}]"))
    return found


def verify_portable_dir(stage_dir: Path) -> list[str]:
    """Return a list of integrity, hygiene, or manifest violations (empty list means valid)."""
    if not stage_dir.is_dir():
        return [f"Portable stage directory does not exist: {stage_dir}"]
    manifest_path = stage_dir / "BUILD_MANIFEST.json"
    if not manifest_path.is_file():
        return [f"Missing BUILD_MANIFEST.json in {stage_dir}"]
    try:
        raw_doc = cast("object", json.loads(manifest_path.read_text(encoding="utf-8")))
    except (OSError, ValueError) as exc:
        return [f"Invalid BUILD_MANIFEST.json: {exc}"]
    if not isinstance(raw_doc, dict):
        return ["BUILD_MANIFEST.json root must be a JSON object"]
    doc = cast("dict[str, object]", raw_doc)

    violations = [f"Forbidden version field in BUILD_MANIFEST.json: {k}" for k in _find_forbidden_keys(doc)]
    if not isinstance(doc.get("build"), str) or not str(doc.get("build")).strip():
        violations.append("BUILD_MANIFEST.json must define a non-empty string 'build' field")
    violations.extend(
        f"Required executable missing or empty: {b}"
        for b in REQUIRED_BINARIES
        if not (stage_dir / b).is_file() or (stage_dir / b).stat().st_size == 0
    )
    violations.extend(
        f"Required staged resource missing: {r}" for r in REQUIRED_RESOURCE_PATHS if not (stage_dir / r).is_file()
    )

    if not isinstance(raw_files := doc.get("files"), list):
        return [*violations, "BUILD_MANIFEST.json 'files' must be a list"]

    expected: dict[str, tuple[int, str]] = {}
    for entry_obj in cast("list[object]", raw_files):
        entry = cast("dict[str, object]", entry_obj) if isinstance(entry_obj, dict) else {}
        rel, size, digest = entry.get("path"), entry.get("bytes"), entry.get("sha256")
        if (
            not isinstance(rel, str)
            or not isinstance(size, int)
            or isinstance(size, bool)
            or not isinstance(digest, str)
        ):
            violations.append(f"Malformed file record in BUILD_MANIFEST.json: {entry_obj}")
        else:
            expected[rel] = (size, digest)

    actual_files: set[str] = set()
    for path in sorted(stage_dir.rglob("*")):
        if not path.is_file() or path == manifest_path:
            continue
        rel = path.relative_to(stage_dir).as_posix()
        actual_files.add(rel)
        if path.name in FORBIDDEN_FILENAMES or path.name.endswith(FORBIDDEN_SUFFIXES):
            violations.append(f"Forbidden legacy or private file staged: {rel}")
        if any(tok in rel.lower().split("/") for tok in FORBIDDEN_PATH_TOKENS):
            violations.append(f"Forbidden legacy path segment in staged artifact: {rel}")
        if path.suffix.lower() in {".toml", ".json", ".py", ".cmd", ".sh", ".txt"} and SECRET_CONTENT_RE.search(
            path.read_bytes()[:65536].decode("utf-8", errors="ignore")
        ):
            violations.append(f"Potential secret token leaked in staged file: {rel}")

    violations.extend(f"Manifest file missing from disk: {m}" for m in sorted(expected.keys() - actual_files))
    violations.extend(f"Unlisted extra file present on disk: {u}" for u in sorted(actual_files - expected.keys()))
    for rel in sorted(expected.keys() & actual_files):
        exp_bytes, exp_sha = expected[rel]
        disk_path = stage_dir / rel
        if (actual_bytes := disk_path.stat().st_size) != exp_bytes:
            violations.append(f"Size mismatch for {rel}: expected {exp_bytes}, got {actual_bytes}")
        if (actual_sha := _sha256(disk_path)) != exp_sha:
            violations.append(f"SHA-256 mismatch for {rel}: expected {exp_sha}, got {actual_sha}")
    return violations


def verify_artifact_target(target: Path) -> list[str]:
    if target.is_file() and target.suffix.lower() == ".zip":
        with tempfile.TemporaryDirectory(prefix="cw-verify-artifact-") as tmp:
            tmp_path = Path(tmp)
            with ZipFile(target) as zf:
                zf.extractall(tmp_path)
            subdirs = [p for p in tmp_path.iterdir() if p.is_dir()]
            single_root = len(subdirs) == 1 and (subdirs[0] / "BUILD_MANIFEST.json").is_file()
            return verify_portable_dir(subdirs[0] if single_root else tmp_path)
    return verify_portable_dir(target)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    violations = verify_artifact_target(args.target.resolve())
    if args.json:
        print(json.dumps({"ok": not violations, "target": str(args.target), "violations": violations}, indent=2))
    else:
        print(
            f"Artifact verified cleanly: {args.target}"
            if not violations
            else "\n".join(f"FAIL: {v}" for v in violations)
        )
    return 0 if not violations else 1


if __name__ == "__main__":
    raise SystemExit(main())
