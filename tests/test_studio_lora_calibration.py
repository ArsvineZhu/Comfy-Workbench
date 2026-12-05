"""Tests for multi-lighting CIELAB calibration extraction, clustering, overrides, API, and CLI."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import cast
from unittest.mock import patch

from PIL import Image, ImageDraw

from _studio_test_helpers import StudioTestCase
from comfy_studio import cli
from comfy_studio.lora.color_calibration import calibrate_lora_project
from comfy_studio.lora.project import init_project
from comfy_studio.paths import find_studio_repo_root
from comfy_studio.services import lora_calibration
from comfy_studio.studio.workflows.catalog import build_workflow_schema
from comfy_studio.studio.workflows.node_specs import list_filename_options


def _write_synthetic_scene(
    path: Path,
    *,
    bg: tuple[int, int, int],
    skin_shadow: tuple[int, int, int] | None,
    skin_lit: tuple[int, int, int] | None = None,
) -> None:
    img = Image.new("RGB", (96, 96), bg)
    if skin_shadow is not None:
        draw = ImageDraw.Draw(img)
        draw.rectangle((22, 22, 74, 48), fill=skin_shadow)
        draw.rectangle((22, 48, 74, 74), fill=skin_lit or skin_shadow)
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, format="PNG")


def _seed_diverse_scenes(raw_dir: Path) -> None:
    _write_synthetic_scene(
        raw_dir / "sunlit_01.png",
        bg=(226, 240, 255),
        skin_shadow=(232, 190, 172),
        skin_lit=(252, 232, 220),
    )
    _write_synthetic_scene(
        raw_dir / "sunlit_02.png",
        bg=(235, 244, 252),
        skin_shadow=(230, 188, 170),
        skin_lit=(250, 228, 214),
    )
    _write_synthetic_scene(
        raw_dir / "indoor_01.png",
        bg=(148, 144, 142),
        skin_shadow=(196, 152, 134),
        skin_lit=(230, 194, 176),
    )
    _write_synthetic_scene(
        raw_dir / "sunset_01.png",
        bg=(206, 128, 72),
        skin_shadow=(198, 132, 92),
        skin_lit=(240, 186, 138),
    )
    _write_synthetic_scene(
        raw_dir / "night_01.png",
        bg=(20, 28, 52),
        skin_shadow=(92, 94, 114),
        skin_lit=(126, 122, 136),
    )
    _write_synthetic_scene(
        raw_dir / "empty_bg_01.png",
        bg=(40, 165, 195),
        skin_shadow=None,
    )


class LoraColorCalibrationUnitTests(unittest.TestCase):
    def test_semantic_and_cluster_extraction_handles_night_cool_skin(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "proj"
            paths = init_project(root, name="cal_demo", preset="locon")
            _seed_diverse_scenes(paths.raw_dir)

            ws_sem = calibrate_lora_project(root, strategy="semantic")
            prof = cast(dict[str, object], ws_sem["profile"])
            self.assertEqual(prof["sourceCount"], 6)
            self.assertEqual(prof["usedCount"], 5)
            self.assertEqual(prof["skippedCount"], 1)

            by_rel = {str(item["relPath"]): item for item in cast(list[dict[str, object]], ws_sem["items"])}
            self.assertTrue(by_rel["empty_bg_01.png"]["skipped"])
            self.assertFalse(by_rel["night_01.png"]["skipped"])
            self.assertEqual(by_rel["sunlit_01.png"]["effectiveRegime"], "sunlit_day")
            self.assertEqual(by_rel["indoor_01.png"]["effectiveRegime"], "soft_indoor")
            self.assertEqual(by_rel["sunset_01.png"]["effectiveRegime"], "warm_sunset")
            self.assertEqual(by_rel["night_01.png"]["effectiveRegime"], "night_dim")

            regimes = {str(r["id"]): r for r in cast(list[dict[str, object]], prof["regimes"])}
            self.assertTrue({"sunlit_day", "soft_indoor", "warm_sunset", "night_dim"}.issubset(regimes))
            night_l = cast(list[float], cast(dict[str, object], regimes["night_dim"]["skinAnchors"])["luma"])
            sun_l = cast(list[float], cast(dict[str, object], regimes["sunlit_day"]["skinAnchors"])["luma"])
            self.assertLess(night_l[2], sun_l[2] - 20.0)

            ws_clu = calibrate_lora_project(root, strategy="cluster", cluster_count=3)
            clu_prof = cast(dict[str, object], ws_clu["profile"])
            self.assertEqual(clu_prof["strategy"], "cluster")
            clu_regs = cast(list[dict[str, object]], clu_prof["regimes"])
            self.assertEqual([r["id"] for r in clu_regs], ["cluster_0", "cluster_1", "cluster_2"])
            c0_l50 = float(cast(dict[str, float], clu_regs[0]["centroid"])["bgL50"])
            c2_l50 = float(cast(dict[str, float], clu_regs[2]["centroid"])["bgL50"])
            self.assertGreater(c0_l50, c2_l50)


class LoraColorCalibrationApiAndCliTests(StudioTestCase):
    def test_api_routes_overrides_cache_reuse_and_cli_folder(self) -> None:
        self.call("/api/lora/projects", {"name": "cal_api", "preset": "locon", "triggerWord": ""})
        proj_root = Path(self.tmp.name) / "lora_projects" / "cal_api"
        _seed_diverse_scenes(proj_root / "01_raw")
        self.call("/api/lora/projects/cal_api/sync-raw", {})

        pub_dir = Path(self.tmp.name) / "published"
        with patch.object(lora_calibration, "resolve_publish_dirs", return_value=[pub_dir]):
            res = self.call("/api/lora/projects/cal_api/calibration", {"strategy": "semantic"})
            cal = cast(dict[str, object], res["calibration"])
            prof = cast(dict[str, object], cal["profile"])
            self.assertEqual(prof["usedCount"], 5)
            self.assertTrue((pub_dir / "cal_api.json").is_file())

            with patch(
                "comfy_studio.lora.color_calibration.extract_image_color_features",
                side_effect=AssertionError("override should reuse cached color_features.json"),
            ):
                ov_res = self.call(
                    "/api/lora/projects/cal_api/calibration/override",
                    {"relPath": "indoor_01.png", "regime": "sunlit_day"},
                )
            ov_cal = cast(dict[str, object], ov_res["calibration"])
            ov_prof = cast(dict[str, object], ov_cal["profile"])
            self.assertEqual(ov_prof["overrideCount"], 1)

            self.call("/api/lora/projects/cal_api/calibration", {"strategy": "cluster", "clusterCount": 2})
            back_res = self.call("/api/lora/projects/cal_api/calibration", {"strategy": "semantic"})
            back_prof = cast(dict[str, object], cast(dict[str, object], back_res["calibration"])["profile"])
            self.assertEqual(back_prof["overrideCount"], 1)

            self.assertEqual(self.call_status("/api/lora/color-profiles"), 404)

            detail = self.call("/api/lora/projects/cal_api")
            self.assertIsNotNone(detail["calibration"])

        raw_folder = Path(self.tmp.name) / "arbitrary_folder"
        _seed_diverse_scenes(raw_folder)
        out_json = Path(self.tmp.name) / "exported.json"
        args = cli.parser().parse_args(
            [
                "--data-dir",
                self.tmp.name,
                "calibrate",
                str(raw_folder),
                "--name",
                "FolderStyle",
                "--strategy",
                "semantic",
                "--out",
                str(out_json),
            ]
        )
        with patch.object(lora_calibration, "resolve_publish_dirs", return_value=[pub_dir]):
            cli_res = cast(dict[str, object], cli.execute(args))
        self.assertTrue(out_json.is_file())
        loaded_out = cast(dict[str, object], json.loads(out_json.read_text(encoding="utf-8")))
        self.assertEqual(loaded_out["name"], "FolderStyle")
        self.assertEqual(cast(dict[str, object], cli_res["profile"])["usedCount"], 5)

        comfy_models = Path(self.tmp.name) / "fake_comfy"
        models_prof = comfy_models / "models" / "color_profiles"
        models_prof.mkdir(parents=True)
        (models_prof / "StudioTone.json").write_text("{}", encoding="utf-8")
        opts = list_filename_options("calibration_profile", comfy_root=comfy_models, data_dir=Path(self.tmp.name))
        self.assertIsNotNone(opts)
        if opts is not None:
            self.assertIn("StudioTone", opts)
            self.assertEqual(opts[0], "none")

    def test_custom_data_dir_profile_discovery_and_never_writes_repo_custom_nodes(self) -> None:
        repo_custom_nodes = (find_studio_repo_root() / "custom_nodes").resolve()
        publish_dirs = lora_calibration.resolve_publish_dirs(self.server.context)
        self.assertEqual(publish_dirs[0].resolve(), (Path(self.tmp.name) / "color_profiles").resolve())
        for directory in publish_dirs:
            self.assertFalse(directory.resolve().is_relative_to(repo_custom_nodes), str(directory))

        custom_data = Path(self.tmp.name) / "isolated_data_dir"
        prof_dir = custom_data / "color_profiles"
        prof_dir.mkdir(parents=True)
        (prof_dir / "CustomIsolatedTone.json").write_text(
            json.dumps({"version": 1, "name": "CustomIsolatedTone", "regimes": []}),
            encoding="utf-8",
        )
        schema = build_workflow_schema(
            "CunnyLite-EX-V1.json",
            {},
            None,
            comfy_root=None,
            data_dir=custom_data,
        )
        controls = cast(list[dict[str, object]], schema["controls"])
        cal_ctrl = next((c for c in controls if c.get("inputName") == "calibration_profile"), None)
        if cal_ctrl is not None:
            options = cast(list[str], cal_ctrl.get("options") or [])
            self.assertIn("CustomIsolatedTone", options)
        direct_opts = list_filename_options("calibration_profile", data_dir=custom_data)
        self.assertIsNotNone(direct_opts)
        assert direct_opts is not None
        self.assertIn("CustomIsolatedTone", direct_opts)


if __name__ == "__main__":
    unittest.main()
