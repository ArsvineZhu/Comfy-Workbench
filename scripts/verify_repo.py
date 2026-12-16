from __future__ import annotations

import argparse
import fnmatch
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tomllib
from concurrent.futures import Future, ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from pathlib import Path
from time import perf_counter
from typing import Literal, cast, get_args

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / "apps" / "desktop"
PROTOCOL_PKG = ROOT / "packages" / "protocol"
PY_WORKER = ROOT / "python"
PROMPT_IDE = ROOT / "custom_nodes" / "ComfyUI-Prompt-IDE"
LENGTH_CONFIG = ROOT / ".config" / "skills" / "length.toml"
LENGTH_WAIVER = re.compile(r'repo-kit:\s*allow length reason="[^"]+"')
SOURCE_WAIVER_COMMENT = re.compile(r"^\s*(?://|#|/\*|<!--)\s*repo-kit:\s*allow\s+length\b")
SOURCE_NO_WAIVER_EXTS: frozenset[str] = frozenset({".go", ".ts", ".tsx", ".py", ".css"})
WALK_SKIP_DIRS: frozenset[str] = frozenset(
    {
        ".git",
        "node_modules",
        "dist",
        "build",
        "target",
        ".venv",
        "venv",
        "__pycache__",
        ".ruff_cache",
        ".mypy_cache",
        ".pytest_cache",
        "runtime",
        "studio_data",
    }
)
PRIVACY_EXCLUDES = (
    ":(exclude)local.toml",
    ":(exclude)studio_data",
    ":(exclude)legacy-readable-export",
    ":(exclude)user/prompt-ide",
    ":(exclude)custom_nodes/ComfyUI-Prompt-IDE/user",
)
Scope = Literal["contracts", "go", "desktop", "py-worker", "prompt-ide", "scripts", "length", "loc"]
SCOPES = cast("tuple[Scope, ...]", get_args(Scope))


@dataclass(frozen=True, slots=True)
class CheckResult:
    name: str
    exit_code: int
    seconds: float
    output: str = ""

    def to_dict(self, *, verbose: bool) -> dict[str, object]:
        row: dict[str, object] = {"name": self.name, "exit_code": self.exit_code, "seconds": round(self.seconds, 3)}
        if self.output and (verbose or self.exit_code != 0 or self.name == "length/files"):
            row["output"] = self.output
        return row


def run_cmd(name: str, args: list[str], cwd: Path = ROOT, *, env: dict[str, str] | None = None) -> CheckResult:
    started = perf_counter()
    try:
        proc = subprocess.run(
            args,
            cwd=cwd,
            env={**os.environ, "PYTHONUTF8": "1", **(env or {})},
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
    except OSError as exc:
        return CheckResult(name, 1, perf_counter() - started, str(exc))
    return CheckResult(name, proc.returncode, perf_counter() - started, proc.stdout.strip())


def run_gofumpt_check(golangci_bin: str, cwd: Path = ROOT) -> CheckResult:
    res = run_cmd(
        "go/gofumpt",
        [golangci_bin, "fmt", "-d", "./cmd/...", "./internal/...", "./tools/...", "./tests/..."],
        cwd=cwd,
    )
    failed = res.exit_code != 0 or bool(res.output.strip())
    code = (res.exit_code or 1) if failed else 0
    return CheckResult("go/gofumpt", code, res.seconds, res.output)


def py_mod(name: str, module: str, *args: str, cwd: Path = ROOT, env: dict[str, str] | None = None) -> CheckResult:
    return run_cmd(name, [sys.executable, "-m", module, *args], cwd=cwd, env=env)


def _as_dict(val: object) -> dict[str, object]:
    return cast("dict[str, object]", val) if isinstance(val, dict) else {}


def _int_or(tbl: dict[str, object], key: str, fallback: int) -> int:
    return val if isinstance(val := tbl.get(key), int) and not isinstance(val, bool) else fallback


def _is_git_root(root: Path) -> bool:
    if (root / ".git").exists():
        return True
    proc = subprocess.run(
        ["git", "-C", str(root), "rev-parse", "--show-toplevel"],
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.returncode == 0 and Path(proc.stdout.strip()).resolve() == root.resolve()


def _list_repo_files(root: Path) -> list[str]:
    if _is_git_root(root):
        ls_proc = subprocess.run(
            ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ".", *PRIVACY_EXCLUDES],
            cwd=root,
            capture_output=True,
            encoding="utf-8",
            check=True,
        )
        return [rel for rel in ls_proc.stdout.rstrip("\0").split("\0") if rel]
    found: list[str] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in WALK_SKIP_DIRS]
        for fn in filenames:
            rel = (Path(dirpath) / fn).relative_to(root).as_posix()
            if rel == "local.toml" or rel.startswith(
                ("legacy-readable-export/", "user/prompt-ide/", "custom_nodes/ComfyUI-Prompt-IDE/user/")
            ):
                continue
            found.append(rel)
    return sorted(found)


def check_length(root: Path = ROOT, config_path: Path = LENGTH_CONFIG) -> list[CheckResult]:
    started = perf_counter()
    try:
        cfg = tomllib.loads(config_path.read_text(encoding="utf-8"))
        excludes = [
            str(x).removeprefix("**/")
            for x in (cast("list[object]", cfg["exclude"]) if isinstance(cfg.get("exclude"), list) else [])
        ]
        limits = _as_dict(cfg.get("limits"))
        def_tbl = _as_dict(limits.get("default"))
        ext_tbl = _as_dict(limits.get("extensions"))
        def_warn = _int_or(def_tbl, "warn", 700)
        def_block = _int_or(def_tbl, "block", 950)
        findings: list[str] = []
        blocked = False
        for rel in _list_repo_files(root):
            if not rel or any(fnmatch.fnmatchcase(rel, p) or fnmatch.fnmatchcase(rel, f"*/{p}") for p in excludes):
                continue
            path = root / rel
            if path.is_symlink() or not path.is_file() or b"\x00" in (raw := path.read_bytes())[:1024]:
                continue
            lines = raw.decode("utf-8", errors="replace").splitlines()
            ext = path.suffix.lower()
            if ext in SOURCE_NO_WAIVER_EXTS and any(SOURCE_WAIVER_COMMENT.search(ln) for ln in lines):
                blocked = True
                findings.append(
                    f"BLOCK {rel}: Source code file must decompose mixed responsibilities "
                    "instead of using allow-length waiver"
                )
                continue
            if any(LENGTH_WAIVER.search(ln) for ln in lines[:5]):
                continue
            per_ext = _as_dict(ext_tbl.get(ext.lstrip(".")))
            warn = _int_or(per_ext, "warn", def_warn)
            block = _int_or(per_ext, "block", def_block)
            if len(lines) > block:
                blocked = True
                findings.append(f"BLOCK {rel}: {len(lines)} > {block}")
            elif len(lines) > warn:
                findings.append(f"WARN {rel}: {len(lines)} > {warn}")
        return [CheckResult("length/files", int(blocked), perf_counter() - started, "\n".join(findings))]
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        return [CheckResult("length/files", 1, perf_counter() - started, str(exc))]


def run_scope(scope: Scope, *, final: bool = False) -> list[CheckResult]:
    if scope == "contracts":
        if not (go_bin := shutil.which("go")):
            return [CheckResult("contracts/go", 1, 0.0, "Go toolchain not found in PATH.")]
        out = [
            run_cmd("contracts/configgen", [go_bin, "run", "./tools/configgen", "--check"]),
            run_cmd("contracts/contractgen", [go_bin, "run", "./tools/contractgen", "--check"]),
        ]
        if (ROOT / "ARCHITECTURE_MAP.md").is_file():
            out.append(run_cmd("contracts/archmap", [sys.executable, "scripts/gen_architecture_map.py", "--check"]))
        return out
    if scope == "go":
        if not (go_bin := shutil.which("go")):
            return [CheckResult("go/toolchain", 1, 0.0, "Go toolchain not found in PATH.")]
        ci = os.environ.get("CI", "").strip().lower() in {"1", "true", "yes"}
        out = [run_cmd("go/archgate", [go_bin, "run", "./tools/archgate", "--root", "."])]
        golangci_bin = shutil.which("golangci-lint")
        out.append(
            run_gofumpt_check(golangci_bin)
            if golangci_bin
            else CheckResult("go/gofumpt", int(ci), 0.0, "no golangci-lint")
        )
        for label, bin_name, extra in (
            ("go/deadcode", "deadcode", ["./cmd/..."]),
            ("go/golangci-lint", "golangci-lint", ["run", "./..."]),
        ):
            found = shutil.which(bin_name)
            out.append(run_cmd(label, [found, *extra]) if found else CheckResult(label, int(ci), 0.0, f"no {bin_name}"))
        return [*out, run_cmd("go/test-race", [go_bin, "test", "-race", "./tests/..."])]
    if scope == "desktop":
        if not (pnpm := shutil.which("pnpm.cmd" if os.name == "nt" else "pnpm") or shutil.which("pnpm")):
            return [CheckResult("desktop/pnpm", 1, 0.0, "pnpm not found in PATH.")]
        dt = str(DESKTOP)
        out = [
            run_cmd("desktop/prettier", [pnpm, "--dir", dt, "run", "format:check"]),
            run_cmd("desktop/tsc", [pnpm, "--dir", dt, "exec", "tsc", "--noEmit"]),
            run_cmd(
                "desktop/oxlint",
                [pnpm, "--dir", dt, "exec", "oxlint", "-c", "../../.oxlintrc.json", "--deny-warnings", "src", "tests"],
            ),
            run_cmd(
                "scripts/oxlint-js",
                [
                    str(DESKTOP / "node_modules" / ".bin" / ("oxlint.cmd" if os.name == "nt" else "oxlint")),
                    "-c",
                    ".oxlintrc.json",
                    "--deny-warnings",
                    "scripts/smoke_desktop_probe.js",
                    "tests/e2e/cua_bridge.js",
                ],
            ),
            run_cmd("desktop/knip", [pnpm, "--dir", dt, "exec", "knip", "--production"]),
            run_cmd("desktop/vitest", [pnpm, "--dir", dt, "exec", "vitest", "run"]),
        ]
        return (
            [*out, run_cmd("protocol/typecheck", [pnpm, "--dir", str(PROTOCOL_PKG), "run", "typecheck"])]
            if (PROTOCOL_PKG / "package.json").is_file()
            else out
        )
    if scope == "py-worker":
        return [
            py_mod("py-worker/ruff-check", "ruff", "check", "python"),
            py_mod("py-worker/ruff-format", "ruff", "format", "--check", "python"),
            py_mod("py-worker/basedpyright", "basedpyright", "--project", str(PY_WORKER / "pyproject.toml")),
            py_mod(
                "py-worker/unittest",
                "unittest",
                "discover",
                "-s",
                "tests",
                cwd=PY_WORKER,
                env={"PYTHONPATH": str(PY_WORKER)},
            ),
        ]
    if scope == "prompt-ide":
        t = ("__init__.py", "prompt_ide", "tests")
        out = [
            py_mod("prompt-ide/ruff-check", "ruff", "check", *t, cwd=PROMPT_IDE),
            py_mod("prompt-ide/ruff-format", "ruff", "format", "--check", *t, cwd=PROMPT_IDE),
        ]
        if importlib.util.find_spec("torch") is not None and importlib.util.find_spec("numpy") is not None:
            out.extend(
                [
                    py_mod("prompt-ide/basedpyright", "basedpyright", "--project", "pyproject.toml", cwd=PROMPT_IDE),
                    py_mod("prompt-ide/unittest", "unittest", "discover", "-s", "tests", cwd=PROMPT_IDE),
                ]
            )
        return out
    if scope == "scripts":
        return [
            py_mod("scripts/ruff-check", "ruff", "check", "scripts", "tests"),
            py_mod("scripts/ruff-format", "ruff", "format", "--check", "scripts", "tests"),
            py_mod("scripts/basedpyright", "basedpyright", "scripts", "tests"),
            py_mod("scripts/unittest", "unittest", "discover", "-s", "tests"),
        ]
    if scope == "length":
        return check_length()
    return [run_cmd("loc/budget", [sys.executable, "scripts/loc.py", "--budget", *(["--final"] if final else [])])]


def detect_changed_scopes() -> list[Scope]:
    changed: list[str] = []
    for sub in (["diff", "--name-only", "HEAD"], ["ls-files", "--others", "--exclude-standard"]):
        proc = subprocess.run(
            ["git", *sub, "--", ".", *PRIVACY_EXCLUDES], cwd=ROOT, capture_output=True, text=True, check=False
        )
        if proc.returncode == 0:
            changed.extend(ln.strip() for ln in proc.stdout.splitlines() if ln.strip())
    selected: list[Scope] = []
    for rel in changed:
        if rel.startswith(("cmd/", "internal/", "tools/", "tests/kernel/", "tests/e2e/")) or rel in {
            "go.mod",
            "go.sum",
            "config/registry.toml",
        }:
            selected.extend(["go", "contracts"])
        elif rel.startswith(("apps/desktop/", "packages/protocol/")) or rel in {"pnpm-lock.yaml", ".oxlintrc.json"}:
            selected.append("desktop")
        elif rel.startswith("python/"):
            selected.append("py-worker")
        elif rel.startswith("custom_nodes/"):
            selected.append("prompt-ide")
        elif rel.startswith(("scripts/", "tests/")):
            selected.append("scripts")
    return list(dict.fromkeys([*selected, "length", "loc"]))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scopes", nargs="*", metavar="SCOPE", help=", ".join(SCOPES))
    parser.add_argument("--jobs", type=int, default=3)
    for flag in ("--json", "--verbose", "--changed", "--final"):
        parser.add_argument(flag, action="store_true")
    args = parser.parse_intermixed_args(argv)
    raw_scopes = [str(s) for s in cast("list[object]", args.scopes)]
    if bad := [s for s in raw_scopes if s not in SCOPES]:
        parser.error(f"Unknown scope(s): {', '.join(bad)}")
    scopes = cast("list[Scope]", list(dict.fromkeys(raw_scopes))) or (
        detect_changed_scopes() if args.changed else list(SCOPES)
    )
    started = perf_counter()
    by_scope: dict[Scope, list[CheckResult]] = {}
    with ThreadPoolExecutor(max_workers=max(1, min(int(args.jobs), len(scopes)))) as pool:
        futs: dict[Future[list[CheckResult]], Scope] = {
            pool.submit(run_scope, s, final=bool(args.final)): s for s in scopes
        }
        for fut in as_completed(futs):
            by_scope[futs[fut]] = fut.result()
    results = [r for s in scopes for r in by_scope[s]]
    ok = all(r.exit_code == 0 for r in results)
    elapsed = round(perf_counter() - started, 3)
    if args.json:
        print(
            json.dumps(
                {
                    "ok": ok,
                    "seconds": elapsed,
                    "scopes": scopes,
                    "checks": [r.to_dict(verbose=bool(args.verbose)) for r in results],
                }
            )
        )
    else:
        for r in results:
            print(f"{'FAIL' if r.exit_code else 'PASS'} {r.name} ({r.seconds:.2f}s)")
            if r.output and (r.exit_code != 0 or args.verbose or r.name == "length/files"):
                print(r.output)
        print(f"{'All checks passed' if ok else 'Verification failed'} in {elapsed:.2f}s.")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
