from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from typing import cast

from scripts import build_windows_portable, verify_artifact

ROOT = Path(__file__).resolve().parents[1]


class BuildAndVerifyPortableTests(unittest.TestCase):
    def test_dry_run_emits_build_stamp_without_version_fields(self) -> None:
        buf = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(buf):
            rc = build_windows_portable.main(["--dry-run", "--build", "20261214.0100+deadbee", "--output", tmp])
        self.assertEqual(rc, 0)
        payload = cast("dict[str, object]", json.loads(buf.getvalue()))
        self.assertEqual((payload["build"], payload["target"]), ("20261214.0100+deadbee", "windows-amd64"))
        self.assertNotIn("version", payload)

    def test_stage_portable_package_and_verify_integrity_and_tamper_detection(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp)
            stage_dir = build_windows_portable.build_portable_package(
                out_dir,
                root=ROOT,
                build_stamp="20261214.0100+abc1234",
                stage_only=True,
                prebuilt_binaries={
                    "workbench.exe": b"MZ-workbench-cli-binary",
                    "comfy-workbench.exe": b"MZ-comfy-workbench-wails-binary",
                },
            )
            self.assertTrue((stage_dir / "workbench.exe").is_file())
            self.assertTrue((stage_dir / "comfy-workbench.exe").is_file())
            self.assertTrue((stage_dir / "config" / "registry.toml").is_file())
            self.assertTrue((stage_dir / "manifest.toml").is_file())
            if (ROOT / "uv.lock").is_file():
                self.assertTrue((stage_dir / "uv.lock").is_file())
            self.assertTrue((stage_dir / "python" / "workbench_worker").is_dir())
            self.assertTrue((stage_dir / "custom_nodes" / "ComfyUI-Prompt-IDE").is_dir())
            self.assertFalse((stage_dir / "custom_nodes" / "ComfyUI-Prompt-IDE" / "tests").exists())
            manifest_text_first = (stage_dir / "BUILD_MANIFEST.json").read_text(encoding="utf-8")
            build_windows_portable.write_build_manifest(stage_dir, "20261214.0100+abc1234")
            manifest_text_second = (stage_dir / "BUILD_MANIFEST.json").read_text(encoding="utf-8")
            self.assertEqual(manifest_text_first, manifest_text_second)
            manifest_doc = cast("dict[str, object]", json.loads(manifest_text_first))
            self.assertEqual(manifest_doc["build"], "20261214.0100+abc1234")
            self.assertNotIn("version", manifest_doc)
            self.assertEqual(verify_artifact.verify_portable_dir(stage_dir), [])
            orig_wb = (stage_dir / "workbench.exe").read_bytes()
            (stage_dir / "workbench.exe").write_bytes(b"MZ-tampered")
            tamper_errs = verify_artifact.verify_portable_dir(stage_dir)
            self.assertTrue(any("SHA-256 mismatch for workbench.exe" in e for e in tamper_errs))
            (stage_dir / "workbench.exe").write_bytes(orig_wb)
            self.assertEqual(verify_artifact.verify_portable_dir(stage_dir), [])
            stray_rs = stage_dir / "legacy.rs"
            stray_rs.write_text("fn main() {}\n", encoding="utf-8")
            stray_secret = stage_dir / "leaked.toml"
            stray_secret.write_text('token = "cw_ag_secretTokenValue123456"\n', encoding="utf-8")
            hygiene_errs = verify_artifact.verify_portable_dir(stage_dir)
            self.assertTrue(any("Forbidden legacy or private file staged: legacy.rs" in e for e in hygiene_errs))
            self.assertTrue(any("Potential secret token leaked in staged file: leaked.toml" in e for e in hygiene_errs))
            stray_rs.unlink()
            stray_secret.unlink()
            manifest_doc["version"] = "2.0.0"
            (stage_dir / "BUILD_MANIFEST.json").write_text(json.dumps(manifest_doc), encoding="utf-8")
            ver_errs = verify_artifact.verify_portable_dir(stage_dir)
            self.assertTrue(any("Forbidden version field" in e for e in ver_errs))

    def test_verify_portable_dir_enforces_initial_entry_js_budget(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp)
            stage_dir = build_windows_portable.build_portable_package(
                out_dir,
                root=ROOT,
                build_stamp="20261214.0100+distchk",
                stage_only=True,
                prebuilt_binaries={
                    "workbench.exe": b"MZ-workbench-cli-binary",
                    "comfy-workbench.exe": b"MZ-comfy-workbench-wails-binary",
                },
            )
            assets_dir = stage_dir / "dist" / "assets"
            assets_dir.mkdir(parents=True, exist_ok=True)
            (stage_dir / "dist" / "index.html").write_text(
                '<!doctype html><script type="module" crossorigin src="/assets/index-entry1.js"></script>\n',
                encoding="utf-8",
            )
            entry_js = assets_dir / "index-entry1.js"
            lazy_js = assets_dir / "StudioCanvas-lazy1.js"
            entry_js.write_bytes(b"a" * (320 * 1024))
            lazy_js.write_bytes(b"b" * (700 * 1024))
            build_windows_portable.write_build_manifest(stage_dir, "20261214.0100+distchk")
            self.assertEqual(verify_artifact.verify_portable_dir(stage_dir), [])
            entry_js.write_bytes(b"a" * (651 * 1024))
            build_windows_portable.write_build_manifest(stage_dir, "20261214.0100+distchk")
            budget_errs = verify_artifact.verify_portable_dir(stage_dir)
            self.assertEqual(len(budget_errs), 1)
            self.assertIn("Initial entry JS asset exceeds 650 KiB budget", budget_errs[0])
            self.assertIn("dist/assets/index-entry1.js", budget_errs[0])

    def test_verify_portable_dir_enforces_css_layer_order_before_stylesheets(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp)
            stage_dir = build_windows_portable.build_portable_package(
                out_dir,
                root=ROOT,
                build_stamp="20261214.0100+csslayer",
                stage_only=True,
                prebuilt_binaries={
                    "workbench.exe": b"MZ-workbench-cli-binary",
                    "comfy-workbench.exe": b"MZ-comfy-workbench-wails-binary",
                },
            )
            index_html = stage_dir / "dist" / "index.html"
            index_html.write_text(
                '<!doctype html><link rel="stylesheet" href="/assets/ui-css.css">'
                '<link rel="stylesheet" href="/assets/index-css.css">\n',
                encoding="utf-8",
            )
            build_windows_portable.write_build_manifest(stage_dir, "20261214.0100+csslayer")
            errors = verify_artifact.verify_portable_dir(stage_dir)
            self.assertIn(
                "dist/index.html must declare CSS cascade layer order before stylesheet links",
                errors,
            )
            index_html.write_text(
                "<!doctype html><style>@layer properties,theme,base,components,utilities;</style>"
                '<link rel="stylesheet" href="/assets/ui-css.css">'
                '<link rel="stylesheet" href="/assets/index-css.css">\n',
                encoding="utf-8",
            )
            build_windows_portable.write_build_manifest(stage_dir, "20261214.0100+csslayer")
            self.assertEqual(verify_artifact.verify_portable_dir(stage_dir), [])

    def test_stage_portable_never_copies_stale_desktop_dist_index_html(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp) / "repo"
            fake_root.mkdir()
            for rel in build_windows_portable.STATIC_FILES:
                src = ROOT / rel
                if src.is_file():
                    dst = fake_root / rel
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(src, dst)
            (fake_root / "uv.lock").write_text("version = 1\n", encoding="utf-8")
            for sub_rel in (*build_windows_portable.TREE_SUBDIRS, "custom_nodes/ComfyUI-Prompt-IDE"):
                if (ROOT / sub_rel).is_dir():
                    shutil.copytree(ROOT / sub_rel, fake_root / sub_rel)
            src_index = fake_root / "apps" / "desktop" / "index.html"
            src_index.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / "apps" / "desktop" / "index.html", src_index)
            stale_dist = fake_root / "apps" / "desktop" / "dist" / "index.html"
            stale_dist.parent.mkdir(parents=True, exist_ok=True)
            stale_dist.write_text("<!doctype html><!-- STALE_DIST_MARKER -->\n", encoding="utf-8")
            os.utime(stale_dist, (1_700_000_000, 1_700_000_000))
            os.utime(src_index, (1_700_000_500, 1_700_000_500))

            with self.assertRaises(FileNotFoundError):
                build_windows_portable.stage_portable_resources(
                    fake_root, Path(tmp) / "strict_stage", allow_synthetic_dist=False
                )

            out_dir = Path(tmp) / "out"
            stage_dir = build_windows_portable.build_portable_package(
                out_dir,
                root=fake_root,
                build_stamp="20261215.0100+freshdist",
                stage_only=True,
                prebuilt_binaries={
                    "workbench.exe": b"MZ-workbench-cli",
                    "comfy-workbench.exe": b"MZ-comfy-workbench-ui",
                },
            )
            staged_html = (stage_dir / "dist" / "index.html").read_text(encoding="utf-8")
            self.assertNotIn("STALE_DIST_MARKER", staged_html)
            self.assertIn("@layer", staged_html)
            self.assertTrue((stage_dir / "uv.lock").is_file())
            self.assertEqual(verify_artifact.verify_portable_dir(stage_dir), [])


if __name__ == "__main__":
    _ = unittest.main()
