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
MAX_INITIAL_ENTRY_JS_BYTES = 650 * 1024
_SCRIPT_SRC_RE = re.compile(r"""<script\b[^>]*?\bsrc=["']([^"']+)["']""", re.IGNORECASE)
_STYLESHEET_LINK_RE = re.compile(r"""<link\b[^>]*?\brel=["']stylesheet["']""", re.IGNORECASE)
_LAYER_ORDER_RE = re.compile(r"@layer\s+properties\s*,\s*theme\s*,\s*base\s*,\s*components\s*,\s*utilities\s*;")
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


def _resolve_initial_entry_js_assets(dist_dir: Path, assets_dir: Path, idx_html: Path) -> list[Path]:
    referenced: list[Path] = []
    if idx_html.is_file():
        html = idx_html.read_text(encoding="utf-8", errors="ignore")
        for raw_src in _SCRIPT_SRC_RE.findall(html):
            clean = raw_src.split("?", 1)[0].split("#", 1)[0].strip().removeprefix("./").lstrip("/")
            if clean.startswith("assets/") and clean.lower().endswith(".js"):
                cand = (dist_dir / clean).resolve()
                if cand.is_relative_to(assets_dir.resolve()) and cand.is_file() and cand not in referenced:
                    referenced.append(cand)
    if referenced:
        return referenced
    return [
        p
        for p in sorted(assets_dir.glob("*.js"))
        if p.is_file() and (p.name in {"index.js", "main.js"} or p.name.startswith(("index-", "main-")))
    ]


def _verify_staged_dist(stage_dir: Path) -> list[str]:
    dist_dir = stage_dir / "dist"
    if not dist_dir.exists():
        return []
    v: list[str] = []
    idx_html = dist_dir / "index.html"
    if not idx_html.is_file() or idx_html.stat().st_size == 0:
        v.append("Staged dist/ directory is missing non-empty dist/index.html")
    else:
        html = idx_html.read_text(encoding="utf-8", errors="ignore")
        stylesheet_match = _STYLESHEET_LINK_RE.search(html)
        layer_match = _LAYER_ORDER_RE.search(html)
        if stylesheet_match is not None and (layer_match is None or layer_match.start() > stylesheet_match.start()):
            v.append("dist/index.html must declare CSS cascade layer order before stylesheet links")
    assets_dir = dist_dir / "assets"
    if assets_dir.is_dir():
        for js_path in _resolve_initial_entry_js_assets(dist_dir, assets_dir, idx_html):
            if (sz := js_path.stat().st_size) > MAX_INITIAL_ENTRY_JS_BYTES:
                rel = js_path.relative_to(stage_dir).as_posix()
                v.append(
                    f"Initial entry JS asset exceeds 650 KiB budget ({sz} > {MAX_INITIAL_ENTRY_JS_BYTES} bytes): {rel}"
                )
        for css_path in sorted(assets_dir.glob("index-*.css")):
            css_text = css_path.read_text(encoding="utf-8", errors="ignore")
            base_pos = css_text.find("@layer base")
            comp_pos = css_text.find("@layer components")
            has_order = bool(re.search(r"@layer\s+[^;{}]*\bbase\b[^;{}]*\bcomponents\b[^;{}]*;", css_text))
            if not has_order and base_pos >= 0 and comp_pos >= 0 and comp_pos < base_pos:
                rel = css_path.relative_to(stage_dir).as_posix()
                v.append(f"CSS cascade inversion: @layer components precedes @layer base in {rel}")
    return v


def _scan_staged_files(stage_dir: Path, manifest_path: Path) -> tuple[set[str], list[str]]:
    actual_files: set[str] = set()
    v: list[str] = []
    for path in sorted(stage_dir.rglob("*")):
        if not path.is_file() or path == manifest_path:
            continue
        actual_files.add(rel := path.relative_to(stage_dir).as_posix())
        if path.name in FORBIDDEN_FILENAMES or path.name.endswith(FORBIDDEN_SUFFIXES):
            v.append(f"Forbidden legacy or private file staged: {rel}")
        if any(tok in rel.lower().split("/") for tok in FORBIDDEN_PATH_TOKENS):
            v.append(f"Forbidden legacy path segment in staged artifact: {rel}")
        if path.suffix.lower() in {".toml", ".json", ".py", ".cmd", ".sh", ".txt"} and SECRET_CONTENT_RE.search(
            path.read_bytes()[:65536].decode("utf-8", errors="ignore")
        ):
            v.append(f"Potential secret token leaked in staged file: {rel}")
    return actual_files, v


def verify_portable_dir(stage_dir: Path) -> list[str]:
    if not stage_dir.is_dir():
        return [f"Portable stage directory does not exist: {stage_dir}"]
    if not (manifest_path := stage_dir / "BUILD_MANIFEST.json").is_file():
        return [f"Missing BUILD_MANIFEST.json in {stage_dir}"]
    try:
        raw_doc = cast("object", json.loads(manifest_path.read_text(encoding="utf-8")))
    except (OSError, ValueError) as exc:
        return [f"Invalid BUILD_MANIFEST.json: {exc}"]
    if not isinstance(raw_doc, dict):
        return ["BUILD_MANIFEST.json root must be a JSON object"]
    doc = cast("dict[str, object]", raw_doc)
    v = [f"Forbidden version field in BUILD_MANIFEST.json: {k}" for k in _find_forbidden_keys(doc)]
    if not isinstance(doc.get("build"), str) or not str(doc.get("build")).strip():
        v.append("BUILD_MANIFEST.json must define a non-empty string 'build' field")
    v.extend(
        f"Required executable missing or empty: {b}"
        for b in REQUIRED_BINARIES
        if not (stage_dir / b).is_file() or (stage_dir / b).stat().st_size == 0
    )
    v.extend(f"Required staged resource missing: {r}" for r in REQUIRED_RESOURCE_PATHS if not (stage_dir / r).is_file())
    if (stage_dir / "python" / "workbench_worker").is_dir() and any(
        (stage_dir / "runtime" / "python" / "Lib" / "site-packages").glob("workbench_worker*")
    ):
        v.append("Shadowed workbench_worker copy present under runtime/python/Lib/site-packages")
    v.extend(_verify_staged_dist(stage_dir))
    if not isinstance(raw_files := doc.get("files"), list):
        return [*v, "BUILD_MANIFEST.json 'files' must be a list"]
    expected: dict[str, tuple[int, str]] = {}
    for entry_obj in cast("list[object]", raw_files):
        e = cast("dict[str, object]", entry_obj) if isinstance(entry_obj, dict) else {}
        rel = e.get("path")
        size = e.get("bytes")
        digest = e.get("sha256")
        if (
            not isinstance(rel, str)
            or not isinstance(size, int)
            or isinstance(size, bool)
            or not isinstance(digest, str)
        ):
            v.append(f"Malformed file record in BUILD_MANIFEST.json: {entry_obj}")
        else:
            expected[rel] = (size, digest)
    actual_files, scan_violations = _scan_staged_files(stage_dir, manifest_path)
    v.extend(scan_violations)
    v.extend(f"Manifest file missing from disk: {m}" for m in sorted(expected.keys() - actual_files))
    v.extend(f"Unlisted extra file present on disk: {u}" for u in sorted(actual_files - expected.keys()))
    for rel in sorted(expected.keys() & actual_files):
        exp_bytes, exp_sha = expected[rel]
        dp = stage_dir / rel
        if (act_b := dp.stat().st_size) != exp_bytes:
            v.append(f"Size mismatch for {rel}: expected {exp_bytes}, got {act_b}")
        if (act_sha := _sha256(dp)) != exp_sha:
            v.append(f"SHA-256 mismatch for {rel}: expected {exp_sha}, got {act_sha}")
    return v


def verify_artifact_target(target: Path) -> list[str]:
    if target.is_file() and target.suffix.lower() == ".zip":
        with tempfile.TemporaryDirectory(prefix="cw-verify-artifact-") as tmp:
            tmp_path = Path(tmp)
            with ZipFile(target) as zf:
                zf.extractall(tmp_path)
            subs = [p for p in tmp_path.iterdir() if p.is_dir()]
            return verify_portable_dir(
                subs[0] if len(subs) == 1 and (subs[0] / "BUILD_MANIFEST.json").is_file() else tmp_path
            )
    return verify_portable_dir(target)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    v = verify_artifact_target(args.target.resolve())
    if args.json:
        print(json.dumps({"ok": not v, "target": str(args.target), "violations": v}, indent=2))
    else:
        print(f"Artifact verified cleanly: {args.target}" if not v else "\n".join(f"FAIL: {x}" for x in v))
    return 0 if not v else 1


if __name__ == "__main__":
    raise SystemExit(main())
