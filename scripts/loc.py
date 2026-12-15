from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tomllib
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, cast

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_BUDGET_PATH = ROOT / "tools" / "loc-budget.toml"
COUNTED_EXTENSIONS: frozenset[str] = frozenset({".go", ".rs", ".ts", ".tsx", ".py", ".css", ".ps1", ".sh", ".cmd"})
EXCLUDED_LOCKFILES: frozenset[str] = frozenset({"pnpm-lock.yaml", "Cargo.lock", "uv.lock", "go.sum"})
EXCLUDED_EXACT_PATHS: frozenset[str] = frozenset({"internal/config/generated.go", "local.toml"})
GENERATED_HEADER_RE: re.Pattern[str] = re.compile(r"Code generated .* DO NOT EDIT\.")
EXCLUDED_PREFIXES: tuple[str, ...] = (
    "data/",
    "workflows/",
    "packages/protocol/src/generated/",
    "python/workbench_worker/schemas/",
    ".git/",
    "node_modules/",
    "dist/",
    "target/",
    ".venv/",
    ".cache/",
    "runtime/",
    "studio_data/",
    "legacy-readable-export/",
    "user/prompt-ide/",
    "custom_nodes/ComfyUI-Prompt-IDE/user/",
)
WALK_SKIP_DIRS: frozenset[str] = frozenset(
    {".git", "node_modules", "dist", "target", ".venv", "venv"} | {"__pycache__", ".cache", ".ruff_cache", "runtime"}
)
PRIVACY_EXCLUDES: tuple[str, ...] = (
    ":(exclude)local.toml",
    ":(exclude)studio_data",
    ":(exclude)legacy-readable-export",
    ":(exclude)user/prompt-ide",
    ":(exclude)custom_nodes/ComfyUI-Prompt-IDE/user",
)
FileKind = Literal["prod", "test"]


@dataclass(frozen=True, slots=True)
class AreaSpec:
    name: str
    kind: FileKind
    limit: int
    globs: tuple[str, ...]
    extensions: frozenset[str] | None = None


@dataclass(frozen=True, slots=True)
class LocBudgetConfig:
    final_prod_min: int
    final_prod_max: int
    final_test_ratio_min: float
    final_test_ratio_max: float
    areas: tuple[AreaSpec, ...]


@dataclass(frozen=True, slots=True)
class AreaReport:
    name: str
    kind: FileKind
    lines: int
    files: int
    limit: int

    @property
    def over_by(self) -> int:
        return max(0, self.lines - self.limit)


@dataclass(frozen=True, slots=True)
class LocEvaluation:
    prod_lines: int
    test_lines: int
    prod_files: int
    test_files: int
    unassigned_prod_lines: int
    unassigned_prod_files: int
    test_ratio: float | None
    by_extension: dict[str, dict[str, int]]
    areas: tuple[AreaReport, ...]
    budget_violations: tuple[str, ...]
    final_violations: tuple[str, ...]

    def active_violations(self, *, enforce_budget: bool, enforce_final: bool) -> tuple[str, ...]:
        out = list(self.budget_violations) if (enforce_budget or enforce_final) else []
        return tuple([*out, *self.final_violations] if enforce_final else out)

    def to_dict(self, *, enforce_budget: bool, enforce_final: bool) -> dict[str, object]:
        v = self.active_violations(enforce_budget=enforce_budget, enforce_final=enforce_final)
        areas = {
            a.name: {
                "kind": a.kind,
                "lines": a.lines,
                "files": a.files,
                "limit": a.limit,
                "remaining": a.limit - a.lines,
                "ok": a.lines <= a.limit,
            }
            for a in self.areas
        }
        return {
            "ok": not v,
            "prodLines": self.prod_lines,
            "testLines": self.test_lines,
            "totalLines": self.prod_lines + self.test_lines,
            "prodFiles": self.prod_files,
            "testFiles": self.test_files,
            "unassignedProdLines": self.unassigned_prod_lines,
            "unassignedProdFiles": self.unassigned_prod_files,
            "testToProdRatio": round(self.test_ratio, 6) if self.test_ratio is not None else None,
            "byExtension": self.by_extension,
            "areas": areas,
            "violations": list(v),
        }


def normalize_rel_path(raw: str) -> str:
    cleaned = raw.replace("\\", "/").strip()
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned.lstrip("/")


def has_generated_header(payload: bytes) -> bool:
    if b"\x00" in payload[:1024]:
        return False
    return any(
        GENERATED_HEADER_RE.search(ln) is not None
        for ln in payload[:4096].decode("utf-8", errors="replace").splitlines()[:5]
    )


def is_counted_path(rel_path: str) -> bool:
    if not (rel := normalize_rel_path(rel_path)):
        return False
    name = rel.rsplit("/", 1)[-1]
    if (
        name in EXCLUDED_LOCKFILES
        or rel in EXCLUDED_EXACT_PATHS
        or rel.startswith(EXCLUDED_PREFIXES)
        or "/__pycache__/" in f"/{rel}"
    ):
        return False
    return Path(name).suffix.lower() in COUNTED_EXTENSIONS


def classify_path(rel_path: str) -> FileKind:
    rel = normalize_rel_path(rel_path)
    wrapped = f"/{rel}"
    is_t = (
        any(t in wrapped for t in ("/tests/", "/test/", "/e2e/"))
        or any(t in rel for t in (".test.", ".spec.", "test_"))
        or rel.endswith(("_test.go", "_test.py"))
    )
    return "test" if is_t else "prod"


def _expand_braces(pattern: str) -> list[str]:
    if (m := re.search(r"\{([^{}]+)\}", pattern)) is None:
        return [pattern]
    pre = pattern[: m.start()]
    suf = pattern[m.end() :]
    return [item for opt in m.group(1).split(",") for item in _expand_braces(f"{pre}{opt.strip()}{suf}")]


def _compile_single_glob(pattern: str) -> re.Pattern[str]:
    if (norm := normalize_rel_path(pattern)) == "**":
        return re.compile(r"^.*$")
    idx = 0
    length = len(norm)
    parts = ["^"]
    while idx < length:
        if norm.startswith("**/", idx):
            parts.append("(?:.+/)?")
            idx += 3
        elif norm.startswith("/**", idx) and idx + 3 == length:
            parts.append("/.+")
            idx += 3
        elif norm.startswith("**", idx):
            parts.append(".*")
            idx += 2
        elif norm[idx] in {"*", "?"}:
            parts.append("[^/]*" if norm[idx] == "*" else "[^/]")
            idx += 1
        else:
            parts.append(re.escape(norm[idx]))
            idx += 1
    return re.compile("".join([*parts, "$"]))


def glob_matches(rel_path: str, pattern: str) -> bool:
    rel = normalize_rel_path(rel_path)
    return any(_compile_single_glob(item).match(rel) is not None for item in _expand_braces(pattern))


def _req_int(mapping: dict[str, object], key: str) -> int:
    if isinstance(val := mapping.get(key), bool) or not isinstance(val, int):
        raise ValueError(f"loc-budget.toml: '{key}' must be an integer.")
    return val


def _req_float(mapping: dict[str, object], key: str) -> float:
    if isinstance(val := mapping.get(key), bool) or not isinstance(val, int | float):
        raise ValueError(f"loc-budget.toml: '{key}' must be a number.")
    return float(val)


def load_budget_config(config_path: Path = DEFAULT_BUDGET_PATH) -> LocBudgetConfig:
    raw = tomllib.loads(config_path.read_text(encoding="utf-8"))
    if not isinstance(areas_raw := raw.get("areas"), dict) or not areas_raw:
        raise ValueError("loc-budget.toml: missing [areas.*] tables.")
    areas: list[AreaSpec] = []
    for name, spec_obj in cast("dict[object, object]", areas_raw).items():
        if not isinstance(name, str) or not isinstance(spec_obj, dict):
            raise ValueError("loc-budget.toml: invalid area table.")
        spec = {str(k): v for k, v in cast("dict[object, object]", spec_obj).items()}
        if (
            (kind_raw := spec.get("kind")) not in {"prod", "test"}
            or not isinstance(globs_raw := spec.get("globs"), list)
            or not globs_raw
        ):
            raise ValueError(f"loc-budget.toml: invalid area '{name}' definition.")
        exts: frozenset[str] | None = None
        if (ext_raw := spec.get("extensions")) is not None:
            if not isinstance(ext_raw, list) or not ext_raw:
                raise ValueError(f"loc-budget.toml: area '{name}' extensions must be a non-empty list.")
            exts = frozenset(str(x).lower() for x in cast("list[object]", ext_raw))
        areas.append(
            AreaSpec(
                name,
                cast("FileKind", kind_raw),
                _req_int(spec, "limit"),
                tuple(str(x) for x in cast("list[object]", globs_raw)),
                exts,
            )
        )
    return LocBudgetConfig(
        _req_int(raw, "final_prod_min"),
        _req_int(raw, "final_prod_max"),
        _req_float(raw, "final_test_ratio_min"),
        _req_float(raw, "final_test_ratio_max"),
        tuple(areas),
    )


def match_area(rel_path: str, kind: FileKind, areas: tuple[AreaSpec, ...]) -> str | None:
    rel = normalize_rel_path(rel_path)
    ext = Path(rel_path).suffix.lower()
    return next(
        (
            a.name
            for a in areas
            if a.kind == kind
            and (a.extensions is None or ext in a.extensions)
            and any(glob_matches(rel, g) for g in a.globs)
        ),
        None,
    )


def count_lines_bytes(payload: bytes) -> int:
    return 0 if b"\x00" in payload[:1024] else len(payload.decode("utf-8", errors="replace").splitlines())


def _is_git_root(root: Path) -> bool:
    if (root / ".git").exists():
        return True
    p = subprocess.run(
        ["git", "-C", str(root), "rev-parse", "--show-toplevel"], capture_output=True, text=True, check=False
    )
    return p.returncode == 0 and Path(p.stdout.strip()).resolve() == root.resolve()


def _collect_working_tree(root: Path) -> dict[str, int]:
    candidates: list[str] = []
    if _is_git_root(root):
        res = subprocess.run(
            ["git", "-C", str(root), "ls-files", "-c", "-o", "--exclude-standard", "-z", "--", ".", *PRIVACY_EXCLUDES],
            capture_output=True,
            encoding="utf-8",
            check=True,
        )
        candidates = [normalize_rel_path(item) for item in res.stdout.rstrip("\0").split("\0") if item]
    else:
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in WALK_SKIP_DIRS]
            candidates.extend((Path(dirpath) / fn).relative_to(root).as_posix() for fn in filenames)
    counts: dict[str, int] = {}
    for rel in sorted(set(candidates)):
        path = root / rel
        if (
            is_counted_path(rel)
            and not path.is_symlink()
            and path.is_file()
            and not has_generated_header(payload := path.read_bytes())
        ):
            counts[rel] = count_lines_bytes(payload)
    return counts


def _collect_git_ref(root: Path, ref: str) -> dict[str, int]:
    ls_res = subprocess.run(
        ["git", "-C", str(root), "ls-tree", "-r", "-z", ref], capture_output=True, text=True, check=True
    )
    blobs: list[tuple[str, str]] = []
    for entry in ls_res.stdout.rstrip("\0").split("\0"):
        if entry and "\t" in entry:
            meta, raw_path = entry.split("\t", 1)
            parts = meta.split()
            rel = normalize_rel_path(raw_path)
            if len(parts) >= 3 and parts[1] == "blob" and parts[0] not in {"120000", "160000"} and is_counted_path(rel):
                blobs.append((rel, parts[2]))
    if not blobs:
        return {}
    cat_res = subprocess.run(
        ["git", "-C", str(root), "cat-file", "--batch"],
        input="".join(f"{oid}\n" for _, oid in blobs).encode("utf-8"),
        capture_output=True,
        check=True,
    )
    buf = memoryview(cat_res.stdout)
    pos = 0
    counts: dict[str, int] = {}
    for rel, _ in blobs:
        nl = cat_res.stdout.find(b"\n", pos)
        header = bytes(buf[pos:nl]).decode("ascii", errors="replace").split()
        if nl < 0 or len(header) < 3 or header[1] != "blob":
            raise RuntimeError(f"Unexpected git cat-file header for {rel}")
        size = int(header[2])
        if not has_generated_header(payload := bytes(buf[nl + 1 : nl + 1 + size])):
            counts[rel] = count_lines_bytes(payload)
        pos = nl + 2 + size
    return dict(sorted(counts.items()))


def evaluate_loc(file_line_counts: dict[str, int], config: LocBudgetConfig) -> LocEvaluation:
    prod_lines = 0
    test_lines = 0
    prod_files = 0
    test_files = 0
    unassigned_lines = 0
    unassigned_files = 0
    area_lines = {a.name: 0 for a in config.areas}
    area_files = {a.name: 0 for a in config.areas}
    by_ext: dict[str, dict[str, int]] = {}
    for raw_path, lines in sorted(file_line_counts.items()):
        if not is_counted_path(rel := normalize_rel_path(raw_path)):
            continue
        kind = classify_path(rel)
        bucket = by_ext.setdefault(Path(rel).suffix.lower(), {"prodLines": 0, "testLines": 0, "files": 0})
        bucket["files"] += 1
        area_name = match_area(rel, kind, config.areas)
        if kind == "prod":
            prod_lines += lines
            prod_files += 1
            bucket["prodLines"] += lines
            if area_name is None:
                unassigned_lines += lines
                unassigned_files += 1
        else:
            test_lines += lines
            test_files += 1
            bucket["testLines"] += lines
        if area_name is not None:
            area_lines[area_name] += lines
            area_files[area_name] += 1
    reports = tuple(AreaReport(a.name, a.kind, area_lines[a.name], area_files[a.name], a.limit) for a in config.areas)
    budget_violations_list = [
        f"Area '{r.name}' ({r.kind}) exceeded budget: {r.lines} > {r.limit} (+{r.over_by} LOC across {r.files} files)"
        for r in reports
        if r.lines > r.limit
    ]
    if unassigned_files > 0 or unassigned_lines > 0:
        budget_violations_list.append(
            f"Unassigned Prod must be 0, found {unassigned_lines} LOC across {unassigned_files} files"
        )
    budget_v = tuple(budget_violations_list)
    ratio: float | None = (test_lines / prod_lines) if prod_lines > 0 else None
    final_v: list[str] = []
    if not (config.final_prod_min <= prod_lines <= config.final_prod_max):
        final_v.append(f"Final production LOC {prod_lines} outside [{config.final_prod_min}, {config.final_prod_max}]")
    if ratio is None or not (config.final_test_ratio_min <= ratio <= config.final_test_ratio_max):
        desc = "undefined" if ratio is None else f"{ratio:.4f} ({test_lines}/{prod_lines})"
        lo = config.final_test_ratio_min
        hi = config.final_test_ratio_max
        final_v.append(f"Final test/prod ratio {desc} outside [{lo:.2f}, {hi:.2f}]")
    return LocEvaluation(
        prod_lines,
        test_lines,
        prod_files,
        test_files,
        unassigned_lines,
        unassigned_files,
        ratio,
        dict(sorted(by_ext.items())),
        reports,
        budget_v,
        tuple(final_v),
    )


def _format_report(ev: LocEvaluation, violations: tuple[str, ...]) -> str:
    ratio_txt = f"{ev.test_ratio * 100:.2f}%" if ev.test_ratio is not None else "n/a"
    lines = [
        f"Production LOC : {ev.prod_lines:,} ({ev.prod_files} files)",
        f"Test LOC       : {ev.test_lines:,} ({ev.test_files} files, ratio={ratio_txt})",
    ]
    if ev.unassigned_prod_lines > 0 or ev.unassigned_prod_files > 0:
        lines.append(f"Unassigned Prod: {ev.unassigned_prod_lines:,} ({ev.unassigned_prod_files} files)")
    lines.extend(["", f"{'Area':<22} {'Kind':<6} {'LOC':>9} {'Limit':>9} {'Delta':>9} {'Status':<6}"])
    for a in ev.areas:
        st = "FAIL" if a.lines > a.limit else "OK"
        lines.append(f"{a.name:<22} {a.kind:<6} {a.lines:>9,} {a.limit:>9,} {a.lines - a.limit:>+9,} {st:<6}")
    if violations:
        lines.extend(["", "Violations:", *(f"  - {m}" for m in violations)])
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--ref", default=None)
    for flag in ("--json", "--budget", "--final"):
        p.add_argument(flag, action="store_true")
    p.add_argument("--root", type=Path, default=ROOT)
    p.add_argument("--config", type=Path, default=None)
    args = p.parse_args(argv)
    root = args.root.resolve()
    cfg_path = args.config.resolve() if args.config is not None else (root / "tools" / "loc-budget.toml")
    config = load_budget_config(cfg_path if cfg_path.is_file() else DEFAULT_BUDGET_PATH)
    ev = evaluate_loc(_collect_git_ref(root, args.ref) if args.ref else _collect_working_tree(root), config)
    violations = ev.active_violations(enforce_budget=bool(args.budget), enforce_final=bool(args.final))
    if args.json:
        print(json.dumps(ev.to_dict(enforce_budget=bool(args.budget), enforce_final=bool(args.final)), indent=2))
        for msg in violations:
            print(f"LOC violation: {msg}", file=sys.stderr)
    else:
        print(_format_report(ev, violations))
    return 1 if violations else 0


if __name__ == "__main__":
    raise SystemExit(main())
