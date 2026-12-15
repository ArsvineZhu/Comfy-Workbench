from __future__ import annotations

import ast
import hashlib
import http.server
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import tomllib
import unittest
from pathlib import Path
from typing import cast

from scripts import smoke_vision

ROOT = Path(__file__).resolve().parents[1]

PRIVACY_EXCLUDES = (
    ":(exclude)local.toml",
    ":(exclude)studio_data",
    ":(exclude)legacy-readable-export",
    ":(exclude)user/prompt-ide",
    ":(exclude)custom_nodes/ComfyUI-Prompt-IDE/user",
)
FORBIDDEN_PY_MARKERS = ("# " + "type: ignore", "# " + "pyright: ignore")
FORBIDDEN_TS_MARKERS = ("@" + "ts-ignore", "@" + "ts-expect-error")
FORBIDDEN_AS_ANY = re.compile(r"\bas\s+any\b")
FORBIDDEN_LEGACY_BRAND_RE = re.compile(r"\bcomfy_studio\b|comfystudio", re.IGNORECASE)
SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
_PEP695_TYPE_STMT_RE = re.compile(r"^(\s*)type\s+([A-Za-z_][A-Za-z0-9_]*)\s*=", re.MULTILINE)
_PEP695_GENERIC_DEF_RE = re.compile(r"\b((?:async\s+)?def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[[^\[\]]+\]")

FORBIDDEN_PY_ROOT_IMPORTS = frozenset({"sqlite3", "fastapi", "flask", "uvicorn"})
FORBIDDEN_PY_DOTTED_IMPORTS = frozenset({"aiohttp.web"})
EXPECTED_VISION_MODELS = ("watermark_detector", "pixai_onnx", "pixai_config", "u2net")
BINARY_VISION_MODELS = frozenset({"watermark_detector", "pixai_onnx", "u2net"})

REGISTERED_THRESHOLD_PARAMS = frozenset(
    {
        "raw_threshold",
        "general_threshold",
        "confidence_min",
        "max_regions",
        "max_colors",
        "family_threshold",
        "jnd",
        "assign_timeout",
        "query_timeout",
        "min_free_vram_mib",
        "upload_part_bytes",
        "tail_lines",
    }
)

PROD_SCAN_ROOTS = (
    "cmd/",
    "internal/",
    "tools/",
    "apps/",
    "packages/",
    "python/",
    "scripts/",
    "custom_nodes/",
    "e2e/",
    "crates/",
)


def _all_tracked_files() -> list[tuple[str, Path]]:
    git_probe = subprocess.run(
        ["git", "-C", str(ROOT), "rev-parse", "--show-toplevel"],
        capture_output=True,
        text=True,
        check=False,
    )
    if (ROOT / ".git").exists() or (
        git_probe.returncode == 0 and Path(git_probe.stdout.strip()).resolve() == ROOT.resolve()
    ):
        result = subprocess.run(
            ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ".", *PRIVACY_EXCLUDES],
            cwd=ROOT,
            capture_output=True,
            encoding="utf-8",
            check=True,
        )
        raw_paths = [rel for rel in result.stdout.rstrip("\0").split("\0") if rel]
    else:
        skip_dirs = {
            ".git",
            "node_modules",
            "dist",
            "build",
            "target",
            ".venv",
            "venv",
            "__pycache__",
            ".ruff_cache",
            "runtime",
            "studio_data",
        }
        raw_paths = list[str]()
        for dirpath, dirnames, filenames in os.walk(ROOT):
            dirnames[:] = [d for d in dirnames if d not in skip_dirs]
            for fn in filenames:
                rel = (Path(dirpath) / fn).relative_to(ROOT).as_posix()
                if rel == "local.toml" or rel.startswith(
                    ("legacy-readable-export/", "user/prompt-ide/", "custom_nodes/ComfyUI-Prompt-IDE/user/")
                ):
                    continue
                raw_paths.append(rel)
    items: list[tuple[str, Path]] = []
    for rel in sorted(raw_paths):
        norm = rel.replace("\\", "/")
        path = ROOT / norm
        if path.is_file() and not path.is_symlink():
            items.append((norm, path))
    return items


def _is_prod_source(rel: str) -> bool:
    padded = f"/{rel}"
    if "/tests/" in padded or "/test/" in padded or padded.startswith("/e2e/"):
        return False
    name = rel.rsplit("/", 1)[-1]
    if (
        name.startswith("test_")
        or name.endswith(("_test.go", "_test.py", "_tests.rs", ".test.ts", ".test.tsx", ".spec.ts", ".spec.tsx"))
        or ".test." in name
        or ".spec." in name
    ):
        return False
    return not rel.startswith(
        ("packages/protocol/src/generated/", "python/workbench_worker/schemas/", "internal/config/generated.go")
    )


def _parse_python_ast(source: str, filename: str) -> ast.Module:
    try:
        return ast.parse(source, filename=filename)
    except SyntaxError:
        compat = _PEP695_TYPE_STMT_RE.sub(r"\1\2 =", source)
        compat = _PEP695_GENERIC_DEF_RE.sub(r"\1 \2", compat)
        if compat == source:
            raise
        return ast.parse(compat, filename=filename)


def _extract_imported_modules(source: str, filename: str = "<unknown>") -> set[str]:
    tree = _parse_python_ast(source, filename)
    modules: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                modules.add(alias.name)
        elif isinstance(node, ast.ImportFrom) and node.module:
            modules.add(node.module)
            for alias in node.names:
                modules.add(f"{node.module}.{alias.name}")
        elif isinstance(node, ast.Call):
            func_name: str | None = None
            if isinstance(node.func, ast.Name):
                func_name = node.func.id
            elif isinstance(node.func, ast.Attribute):
                func_name = node.func.attr
            if (
                func_name == "import_module"
                and node.args
                and isinstance(node.args[0], ast.Constant)
                and isinstance(node.args[0].value, str)
            ):
                modules.add(node.args[0].value)
    return modules


def _is_numeric_constant_expr(expr: ast.expr | None) -> bool:
    if expr is None:
        return False
    if isinstance(expr, ast.Constant):
        return isinstance(expr.value, int | float) and not isinstance(expr.value, bool)
    if isinstance(expr, ast.UnaryOp) and isinstance(expr.op, ast.UAdd | ast.USub):
        return _is_numeric_constant_expr(expr.operand)
    if isinstance(expr, ast.BinOp):
        return _is_numeric_constant_expr(expr.left) and _is_numeric_constant_expr(expr.right)
    return False


def find_threshold_default_violations(source: str, rel: str) -> list[str]:
    tree = _parse_python_ast(source, rel)
    violations: list[str] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
            continue
        pos_args = [*node.args.posonlyargs, *node.args.args]
        if node.args.defaults:
            paired_pos = pos_args[-len(node.args.defaults) :]
            for arg, default_expr in zip(paired_pos, node.args.defaults, strict=True):
                if arg.arg in REGISTERED_THRESHOLD_PARAMS and _is_numeric_constant_expr(default_expr):
                    violations.append(f"{rel}:{node.lineno} {node.name}({arg.arg}={ast.unparse(default_expr)})")
        for arg, kw_default in zip(node.args.kwonlyargs, node.args.kw_defaults, strict=True):
            if arg.arg in REGISTERED_THRESHOLD_PARAMS and _is_numeric_constant_expr(kw_default):
                assert kw_default is not None
                violations.append(f"{rel}:{node.lineno} {node.name}(*, {arg.arg}={ast.unparse(kw_default)})")
    return violations


def _registry_default(doc: dict[str, object], dotted_key: str) -> int | float:
    stack: list[object] = [doc]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            tbl = {str(k): v for k, v in cast("dict[object, object]", node).items()}
            if tbl.get("key") == dotted_key and "default" in tbl:
                val = tbl["default"]
                assert isinstance(val, int | float) and not isinstance(val, bool)
                return val
            stack.extend(tbl.values())
        elif isinstance(node, list):
            stack.extend(cast("list[object]", node))
    cur: object = doc
    for part in (*dotted_key.split("."), "default"):
        assert isinstance(cur, dict), f"Missing {dotted_key} in registry.toml"
        cur = cast("dict[object, object]", cur)[part]
    assert isinstance(cur, int | float) and not isinstance(cur, bool)
    return cur


class ArchitectureBoundaryTests(unittest.TestCase):
    def test_python_and_scripts_never_import_sqlite3_or_http_server_frameworks(self) -> None:
        for rel, path in _all_tracked_files():
            if not rel.startswith(("python/", "scripts/")) or path.suffix != ".py":
                continue
            modules = _extract_imported_modules(path.read_text(encoding="utf-8"), rel)
            roots = {mod.split(".", 1)[0] for mod in modules}
            for forbidden in FORBIDDEN_PY_ROOT_IMPORTS:
                self.assertNotIn(forbidden, roots, f"Forbidden import '{forbidden}' found in {rel}")
            for dotted in FORBIDDEN_PY_DOTTED_IMPORTS:
                has_dotted = any(mod == dotted or mod.startswith(f"{dotted}.") for mod in modules)
                self.assertFalse(has_dotted, f"Forbidden HTTP server import '{dotted}' found in {rel}")
            if "colab_cli" in roots:
                self.assertTrue(
                    rel.startswith("python/workbench_worker/colab/"),
                    f"colab_cli may only be imported under python/workbench_worker/colab/, found in {rel}",
                )

    def test_py01_workbench_worker_has_zero_numeric_threshold_defaults_or_shadow_drift(self) -> None:
        sample_bad = (
            "def f(raw_threshold: float = 0.10, *, max_regions: int = 32, upload_part_bytes: int = 4 * 1024): pass\n"
        )
        self.assertEqual(len(find_threshold_default_violations(sample_bad, "synthetic.py")), 3)
        sample_ok = "def f(raw_threshold: float, *, max_regions: int, query_timeout: float | None = None): pass\n"
        self.assertEqual(find_threshold_default_violations(sample_ok, "synthetic.py"), [])
        checked_files = 0
        all_violations: list[str] = []
        for rel, path in _all_tracked_files():
            if not rel.startswith("python/workbench_worker/") or path.suffix != ".py":
                continue
            sub = rel.removeprefix("python/workbench_worker/")
            if not (sub.startswith(("vision/", "colab/")) or sub.endswith("_worker.py")):
                continue
            checked_files += 1
            src = path.read_text(encoding="utf-8")
            all_violations.extend(find_threshold_default_violations(src, rel))
            self.assertNotIn("14000", src, f"Conflicting shadow VRAM default 14000 found in {rel}")
        self.assertGreater(checked_files, 0, "Expected python/workbench_worker source files to be scanned for PY-01")
        self.assertEqual(
            all_violations,
            [],
            "PY-01 violation: numeric threshold defaults found in python/workbench_worker:\n"
            + "\n".join(all_violations),
        )

        reg = tomllib.loads((ROOT / "config" / "registry.toml").read_text(encoding="utf-8"))
        sys.path.insert(0, str(ROOT / "python"))
        try:
            from workbench_worker.colab import cloud_comfy
        finally:
            sys.path.pop(0)
        tuning = cloud_comfy.DEFAULT_STAGER_TUNING
        self.assertEqual(tuning["hfDirectMinBytes"], _registry_default(reg, "compute.stager.directThresholdBytes"))
        self.assertEqual(tuning["minFreeHeadroomBytes"], _registry_default(reg, "compute.stager.freeReserveBytes"))
        self.assertEqual(tuning["hfStreamsPerFile"], _registry_default(reg, "compute.stager.streamsPerFile"))
        self.assertEqual(tuning["minFreeVramMib"], _registry_default(reg, "compute.colab.minFreeVramMib"))
        self.assertEqual(tuning["highVramMib"], _registry_default(reg, "lora.train.vramHighMib"))
        self.assertEqual(tuning["ultraVramMib"], _registry_default(reg, "lora.train.vramUltraMib"))

    def test_no_type_suppression_or_legacy_brand_identifiers_in_production_sources(self) -> None:
        for rel, path in _all_tracked_files():
            if not rel.startswith(PROD_SCAN_ROOTS) or not _is_prod_source(rel):
                continue
            if path.suffix == ".py":
                text = path.read_text(encoding="utf-8")
                for marker in FORBIDDEN_PY_MARKERS:
                    self.assertNotIn(marker, text, f"Forbidden Python suppression '{marker}' in {rel}")
                self.assertIsNone(
                    FORBIDDEN_LEGACY_BRAND_RE.search(text),
                    f"Legacy brand identifier (comfy_studio / comfystudio) forbidden in {rel}",
                )
            elif path.suffix in {".ts", ".tsx"}:
                text = path.read_text(encoding="utf-8")
                for marker in FORBIDDEN_TS_MARKERS:
                    self.assertNotIn(marker, text, f"Forbidden TS suppression '{marker}' in {rel}")
                self.assertIsNone(FORBIDDEN_AS_ANY.search(text), f"Forbidden 'as any' cast in {rel}")
                self.assertIsNone(
                    FORBIDDEN_LEGACY_BRAND_RE.search(text),
                    f"Legacy brand identifier (comfy_studio / comfystudio) forbidden in {rel}",
                )
            elif path.suffix in {".go", ".rs", ".ps1", ".sh", ".cmd"} or path.name in {
                "go.mod",
                "Cargo.toml",
                "package.json",
                "pyproject.toml",
            }:
                text = path.read_text(encoding="utf-8")
                self.assertIsNone(
                    FORBIDDEN_LEGACY_BRAND_RE.search(text),
                    f"Legacy brand identifier (comfy_studio / comfystudio) forbidden in {rel}",
                )

    def test_frontend_styles_and_tests_separated_from_src(self) -> None:
        for rel, path in _all_tracked_files():
            if not rel.startswith(("apps/desktop/src/", "packages/client/src/")):
                continue
            self.assertFalse(
                rel.endswith((".test.ts", ".test.tsx")),
                f"Frontend test file must live under tests/ rather than src/: {rel}",
            )
            if rel.startswith("apps/desktop/src/") and path.suffix == ".css":
                self.assertTrue(
                    rel.startswith("apps/desktop/src/styles/"),
                    f"Stylesheet must live under apps/desktop/src/styles/: {rel}",
                )

    def test_root_launchers_are_thin_shims_with_no_ps1(self) -> None:
        ps1_at_root = [rel for rel, path in _all_tracked_files() if path.parent == ROOT and path.suffix == ".ps1"]
        self.assertEqual(ps1_at_root, [], f"Root .ps1 launchers must be replaced by .cmd/.sh shims: {ps1_at_root}")
        for stem in ("bootstrap", "start", "studio"):
            for ext in (".cmd", ".sh"):
                shim = ROOT / f"{stem}{ext}"
                self.assertTrue(shim.is_file(), f"Missing root launcher shim: {shim.name}")
                lines = shim.read_text(encoding="utf-8").splitlines()
                self.assertGreater(len(lines), 0, f"Root launcher shim {shim.name} must not be empty")
                self.assertLessEqual(
                    len(lines), 25, f"Root launcher shim {shim.name} must remain <= 25 lines (found {len(lines)})"
                )

    def test_manifest_vision_models_integrity(self) -> None:
        manifest_path = ROOT / "manifest.toml"
        manifest = tomllib.loads(manifest_path.read_text(encoding="utf-8"))
        for key in (
            "repo",
            "runtime",
            "vision_models",
            "local_defaults",
            "comfyui",
            "sync",
            "verify",
            "colab_defaults",
            "models",
        ):
            self.assertIn(key, manifest, f"manifest.toml missing section [{key}]")
        models = cast("list[object]", manifest["models"])
        self.assertGreater(len(models), 0)
        vision_models = cast("dict[str, dict[str, object]]", manifest["vision_models"])
        for model_key in EXPECTED_VISION_MODELS:
            self.assertIn(model_key, vision_models, f"manifest.toml missing [vision_models.{model_key}]")
            entry = vision_models[model_key]
            for field in ("name", "path", "url"):
                val = entry.get(field)
                self.assertIsInstance(val, str, f"manifest.toml [vision_models.{model_key}].{field} must be string")
                self.assertTrue(
                    str(val).strip(), f"manifest.toml [vision_models.{model_key}].{field} must be non-empty"
                )
            rel_path = str(entry["path"])
            self.assertFalse(rel_path.startswith("/") or ".." in rel_path)
            self.assertTrue(str(entry["url"]).startswith("https://"))
            if model_key in BINARY_VISION_MODELS:
                sha = entry.get("sha256")
                self.assertIsInstance(sha, str, f"manifest.toml [vision_models.{model_key}].sha256 required")
                self.assertIsNotNone(SHA256_HEX_RE.fullmatch(str(sha)))
            if "size_bytes" in entry:
                size_val = entry["size_bytes"]
                self.assertIsInstance(size_val, int)
                self.assertFalse(isinstance(size_val, bool))
                self.assertGreater(cast("int", size_val), 0)
        parsed_assets = smoke_vision.load_manifest_vision_models(manifest_path)
        self.assertEqual(set(parsed_assets), set(EXPECTED_VISION_MODELS))
        registry_toml = ROOT / "config" / "registry.toml"
        if registry_toml.is_file():
            registry_doc = tomllib.loads(registry_toml.read_text(encoding="utf-8"))
            self.assertIsInstance(registry_doc, dict)

    def test_smoke_vision_resumable_range_download_and_real_vision_worker_protocol(self) -> None:
        payload = b"onnx-smoke-payload-" * 128
        expected_sha = hashlib.sha256(payload).hexdigest()
        seen_headers: list[tuple[str | None, str | None]] = []

        class RangeHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                ua = self.headers.get("User-Agent")
                rng = self.headers.get("Range")
                seen_headers.append((ua, rng))
                if rng and rng.startswith("bytes="):
                    start = int(rng.removeprefix("bytes=").split("-", 1)[0])
                    body = payload[start:]
                    self.send_response(206)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)

            def log_message(self, format: str, *args: object) -> None:
                _ = (format, args)

        httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), RangeHandler)
        port = httpd.server_address[1]
        srv_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        srv_thread.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                cache_dir = root / "cache"
                part_file = cache_dir / "u2net" / "u2net.onnx.part"
                part_file.parent.mkdir(parents=True, exist_ok=True)
                part_file.write_bytes(payload[:100])
                asset = smoke_vision.VisionModelAsset(
                    key="u2net",
                    name="U2Net",
                    rel_path="u2net/u2net.onnx",
                    url=f"http://127.0.0.1:{port}/u2net.onnx",
                    sha256=expected_sha,
                    size_bytes=len(payload),
                )
                out_path = smoke_vision.ensure_cached_asset(asset, cache_dir)
                self.assertEqual(out_path.read_bytes(), payload)
                self.assertEqual(len(seen_headers), 1)
                self.assertEqual(seen_headers[0][0], smoke_vision.DEFAULT_USER_AGENT)
                self.assertEqual(seen_headers[0][1], "bytes=100-")

                cfg_path = root / "pixai_cfg.json"
                tags = [f"tag_{i}" for i in range(30_877)]
                tags[0] = "1girl"
                tags[30_876] = "rating:general"
                cfg_path.write_text(
                    json.dumps(
                        {
                            "tags": tags,
                            "tags_split": [["general", 30_876], ["rating", 1]],
                            "category_best_threshold": {"general": 0.3, "rating": 0.3},
                        }
                    ),
                    encoding="utf-8",
                )
                shim_dir = root / "ort_shim"
                shim_dir.mkdir()
                (shim_dir / "sitecustomize.py").write_text(
                    "import numpy as np\n"
                    "from workbench_worker.vision import ort as ort_mod\n"
                    "from workbench_worker.vision.ort import TensorMeta\n"
                    "class _StubSession:\n"
                    "    def __init__(self, name):\n"
                    "        self._name = name\n"
                    "    def get_providers(self): return ['CPUExecutionProvider']\n"
                    "    def get_inputs(self):\n"
                    "        if 'pixai' in self._name: return [TensorMeta('input', (1, 3, 1008, 1008), 'float')]\n"
                    "        if 'u2net' in self._name: return [TensorMeta('input.1', (1, 3, 320, 320), 'float')]\n"
                    "        return [TensorMeta('images', (1, 3, 640, 640), 'float')]\n"
                    "    def get_outputs(self):\n"
                    "        if 'pixai' in self._name: return [TensorMeta('prediction', (1, 30877), 'float')]\n"
                    "        if 'u2net' in self._name: return [TensorMeta('1959', (1, 1, 320, 320), 'float')]\n"
                    "        return [TensorMeta('output0', (1, 5, 1), 'float')]\n"
                    "    def run(self, _out_names, feed):\n"
                    "        if 'pixai' in self._name:\n"
                    "            s = np.zeros((1, 30877), dtype=np.float32)\n"
                    "            s[0, 0] = 0.92\n"
                    "            s[0, 30876] = 0.85\n"
                    "            return [s]\n"
                    "        if 'u2net' in self._name:\n"
                    "            m = np.zeros((1, 1, 320, 320), dtype=np.float32)\n"
                    "            m[:, :, 40:280, 40:280] = 0.95\n"
                    "            return [m]\n"
                    "        b = next(iter(feed.values())).shape[0]\n"
                    "        w = np.zeros((b, 5, 1), dtype=np.float32)\n"
                    "        w[0, :, 0] = np.array([320.0, 320.0, 100.0, 50.0, 0.88], dtype=np.float32)\n"
                    "        return [w]\n"
                    "def _fake_create_session(model_path, **_kw):\n"
                    "    return _StubSession(str(model_path)), ['CPUExecutionProvider']\n"
                    "ort_mod.create_session = _fake_create_session\n",
                    encoding="utf-8",
                )
                pixai_onnx = root / "pixai.onnx"
                u2net_onnx = root / "u2net.onnx"
                wm_onnx = root / "watermark.onnx"
                for p in (pixai_onnx, u2net_onnx, wm_onnx):
                    p.write_bytes(payload)

                assets = smoke_vision.load_manifest_vision_models(ROOT / "manifest.toml")
                real_paths = {
                    "pixai_onnx": pixai_onnx,
                    "pixai_config": cfg_path,
                    "u2net": u2net_onnx,
                    "watermark_detector": wm_onnx,
                }
                thresholds = smoke_vision.resolve_thresholds(ROOT / "config" / "registry.toml")
                summary = smoke_vision.run_vision_worker_smoke(
                    python_exe=sys.executable,
                    worker_module="workbench_worker.vision_worker",
                    model_paths=real_paths,
                    assets=assets,
                    thresholds=thresholds,
                    prefer_gpu=False,
                    extra_pythonpath=shim_dir,
                )
                self.assertEqual(summary["exitCode"], 0)
                self.assertEqual(summary["maskSize"], [320, 320])
                self.assertGreaterEqual(cast("int", summary["tagCount"]), 2)
                self.assertGreaterEqual(cast("int", summary["watermarkBoxes"]), 1)
                self.assertEqual(set(cast("list[str]", summary["unloaded"])), {"pixai", "u2net", "watermark"})
        finally:
            httpd.shutdown()
            httpd.server_close()


if __name__ == "__main__":
    _ = unittest.main()
