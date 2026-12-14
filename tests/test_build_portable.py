"""Behavioral unit tests for scripts/build_windows_portable.py and scripts/verify_artifact.py."""

from __future__ import annotations

import contextlib
import io
import json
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
        self.assertEqual(payload["build"], "20261214.0100+deadbee")
        self.assertEqual(payload["target"], "windows-amd64")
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

            # 1. Tamper with binary payload -> SHA-256 & size mismatch
            orig_wb = (stage_dir / "workbench.exe").read_bytes()
            (stage_dir / "workbench.exe").write_bytes(b"MZ-tampered")
            tamper_errs = verify_artifact.verify_portable_dir(stage_dir)
            self.assertTrue(any("SHA-256 mismatch for workbench.exe" in e for e in tamper_errs))
            (stage_dir / "workbench.exe").write_bytes(orig_wb)
            self.assertEqual(verify_artifact.verify_portable_dir(stage_dir), [])

            # 2. Stray legacy Rust / private config / secret token files -> rejected
            stray_rs = stage_dir / "legacy.rs"
            stray_rs.write_text("fn main() {}\n", encoding="utf-8")
            stray_secret = stage_dir / "leaked.toml"
            stray_secret.write_text('token = "cw_ag_secretTokenValue123456"\n', encoding="utf-8")
            hygiene_errs = verify_artifact.verify_portable_dir(stage_dir)
            self.assertTrue(any("Forbidden legacy or private file staged: legacy.rs" in e for e in hygiene_errs))
            self.assertTrue(any("Potential secret token leaked in staged file: leaked.toml" in e for e in hygiene_errs))
            stray_rs.unlink()
            stray_secret.unlink()

            # 3. Forbidden version key in BUILD_MANIFEST.json -> rejected
            manifest_doc["version"] = "2.0.0"
            (stage_dir / "BUILD_MANIFEST.json").write_text(json.dumps(manifest_doc), encoding="utf-8")
            ver_errs = verify_artifact.verify_portable_dir(stage_dir)
            self.assertTrue(any("Forbidden version field" in e for e in ver_errs))


if __name__ == "__main__":
    _ = unittest.main()
