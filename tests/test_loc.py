"""Unit tests for scripts/loc.py and tools/loc-budget.toml."""

from __future__ import annotations

import io
import json
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from typing import cast

from scripts.loc import (
    DEFAULT_BUDGET_PATH,
    classify_path,
    evaluate_loc,
    is_counted_path,
    load_budget_config,
    main,
    match_area,
)


class LocGateTests(unittest.TestCase):
    def test_budget_toml_defines_five_v3_areas_and_final_ratios(self) -> None:
        cfg = load_budget_config(DEFAULT_BUDGET_PATH)
        self.assertEqual(cfg.final_prod_min, 50_000)
        self.assertEqual(cfg.final_prod_max, 70_000)
        self.assertAlmostEqual(cfg.final_test_ratio_min, 0.10)
        self.assertAlmostEqual(cfg.final_test_ratio_max, 0.15)
        by_name = {area.name: area for area in cfg.areas}
        self.assertEqual(
            set(by_name),
            {"go_foundation", "go_domains", "desktop_ui", "python_and_scripts", "all_tests"},
        )
        self.assertEqual(by_name["go_foundation"].limit, 10_800)
        self.assertEqual(by_name["go_domains"].limit, 19_500)
        self.assertEqual(by_name["desktop_ui"].limit, 27_500)
        self.assertEqual(by_name["python_and_scripts"].limit, 9_700)
        self.assertEqual(by_name["all_tests"].limit, 8_800)

    def test_path_classification_and_area_routing(self) -> None:
        cfg = load_budget_config(DEFAULT_BUDGET_PATH)
        test_paths = (
            "tests/test_loc.py",
            "python/tests/test_rpc.py",
            "pkg/test/helper.go",
            "e2e/specs/01-smoke.spec.ts",
            "e2e/sim/fake_local_comfy.py",
            "apps/desktop/src/App.test.tsx",
            "apps/desktop/src/flow.spec.ts",
            "scripts/test_runner_check.py",
            "internal/store/sqlite_test.go",
            "python/workbench_worker/rpc_test.py",
        )
        for rel in test_paths:
            with self.subTest(rel=rel):
                self.assertEqual(classify_path(rel), "test")
                self.assertEqual(match_area(rel, "test", cfg.areas), "all_tests")

        prod_expectations = {
            "cmd/workbench/main.go": "go_foundation",
            "internal/contract/rpc.go": "go_foundation",
            "internal/config/registry.go": "go_foundation",
            "internal/host/wails.go": "go_foundation",
            "tools/genconfig/main.go": "go_foundation",
            "internal/domain/vision/service.go": "go_domains",
            "internal/adapter/comfy/client.go": "go_domains",
            "apps/desktop/src/App.tsx": "desktop_ui",
            "apps/desktop/src/styles/app.css": "desktop_ui",
            "python/workbench_worker/rpc.py": "python_and_scripts",
            "custom_nodes/ComfyUI-Prompt-IDE/prompt_ide/workflow_modes.py": "python_and_scripts",
            "scripts/loc.py": "python_and_scripts",
            "bootstrap.sh": "python_and_scripts",
            "studio.cmd": "python_and_scripts",
        }
        for rel, expected_area in prod_expectations.items():
            with self.subTest(rel=rel):
                self.assertEqual(classify_path(rel), "prod")
                self.assertEqual(match_area(rel, "prod", cfg.areas), expected_area)

    def test_generated_and_non_source_files_are_excluded(self) -> None:
        excluded = (
            "pnpm-lock.yaml",
            "Cargo.lock",
            "uv.lock",
            "go.sum",
            "data/tags/seed.py",
            "workflows/NoobAI-VPred-V1.py",
            "packages/protocol/src/generated/index.ts",
            "python/workbench_worker/schemas/vision_rpc.schema.json",
            "internal/config/generated.go",
            "README.md",
            "manifest.toml",
        )
        for rel in excluded:
            with self.subTest(rel=rel):
                self.assertFalse(is_counted_path(rel))

        self.assertTrue(is_counted_path("internal/config/loader.go"))
        self.assertTrue(is_counted_path("python/workbench_worker/vision_worker.py"))

    def test_budget_violation_and_final_ratio_enforcement(self) -> None:
        cfg = load_budget_config(DEFAULT_BUDGET_PATH)

        # 1. Area violation reported clearly under --budget
        over_area_counts = {
            "cmd/workbench/main.go": 10_801,
            "internal/domain/workflows/service.go": 19_000,
            "apps/desktop/src/App.tsx": 20_000,
            "python/workbench_worker/rpc.py": 5_000,
            "internal/domain/workflows/service_test.go": 7_000,
        }
        over_eval = evaluate_loc(over_area_counts, cfg)
        self.assertEqual(len(over_eval.budget_violations), 1)
        self.assertIn("go_foundation", over_eval.budget_violations[0])
        self.assertIn("10801 > 10800", over_eval.budget_violations[0])

        # 2. Within area budgets, valid --final prod [50k, 70k] and ratio [0.10, 0.15]
        valid_final_counts = {
            "cmd/workbench/main.go": 9_500,
            "internal/domain/workflows/service.go": 18_000,
            "apps/desktop/src/App.tsx": 24_000,
            "python/workbench_worker/rpc.py": 6_500,
            "internal/config/generated.go": 9_999,  # excluded generated file
            "internal/domain/workflows/service_test.go": 4_500,
            "tests/test_loc.py": 2_500,
        }
        # Prod = 9500 + 18000 + 24000 + 6500 = 58,000; Test = 7,000; Ratio = 7000 / 58000 = 0.120689
        ok_eval = evaluate_loc(valid_final_counts, cfg)
        self.assertEqual(ok_eval.prod_lines, 58_000)
        self.assertEqual(ok_eval.test_lines, 7_000)
        self.assertEqual(ok_eval.budget_violations, ())
        self.assertEqual(ok_eval.final_violations, ())

        # 3. Low prod total + high test ratio caught by --final
        bad_final_counts = {
            "cmd/workbench/main.go": 5_000,
            "internal/domain/workflows/service.go": 10_000,
            "apps/desktop/src/App.tsx": 10_000,
            "python/workbench_worker/rpc.py": 5_000,
            "tests/test_loc.py": 6_000,  # 6000 / 30000 = 0.20 > 0.15 and prod 30000 < 50000
        }
        bad_eval = evaluate_loc(bad_final_counts, cfg)
        self.assertEqual(bad_eval.budget_violations, ())
        self.assertEqual(len(bad_eval.final_violations), 2)
        self.assertTrue(any("outside [50000, 70000]" in v for v in bad_eval.final_violations))
        self.assertTrue(any("outside [0.10, 0.15]" in v for v in bad_eval.final_violations))

    def test_cli_json_budget_final_and_git_ref(self) -> None:
        with tempfile.TemporaryDirectory(prefix="loc-cli-") as tmp:
            root = Path(tmp)
            (root / "tools").mkdir()
            (root / "tools" / "loc-budget.toml").write_text(
                "\n".join(
                    [
                        "final_prod_min = 10",
                        "final_prod_max = 30",
                        "final_test_ratio_min = 0.10",
                        "final_test_ratio_max = 0.20",
                        "[areas.go_foundation]",
                        'kind = "prod"',
                        "limit = 15",
                        'extensions = [".go"]',
                        'globs = ["cmd/**", "internal/config/**"]',
                        "[areas.all_tests]",
                        'kind = "test"',
                        "limit = 10",
                        'globs = ["**"]',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            (root / "cmd").mkdir()
            (root / "internal" / "config").mkdir(parents=True)
            (root / "tests").mkdir()
            (root / "cmd" / "main.go").write_text("\n".join(f"// line {i}" for i in range(12)) + "\n", encoding="utf-8")
            (root / "internal" / "config" / "generated.go").write_text(
                "\n".join(f"// gen {i}" for i in range(50)) + "\n",
                encoding="utf-8",
            )
            (root / "tests" / "test_app.py").write_text("# t1\n# t2\n", encoding="utf-8")

            subprocess.run(["git", "-C", str(root), "init", "-q"], check=True)
            subprocess.run(["git", "-C", str(root), "config", "user.email", "ci@example.com"], check=True)
            subprocess.run(["git", "-C", str(root), "config", "user.name", "CI"], check=True)
            subprocess.run(["git", "-C", str(root), "add", "."], check=True)
            subprocess.run(["git", "-C", str(root), "commit", "-q", "-m", "init"], check=True)

            out = io.StringIO()
            err = io.StringIO()
            with redirect_stdout(out), redirect_stderr(err):
                rc = main(["--root", str(root), "--ref", "HEAD", "--json", "--budget", "--final"])
            self.assertEqual(rc, 0, msg=err.getvalue())
            payload = cast("dict[str, object]", json.loads(out.getvalue()))
            self.assertTrue(payload["ok"])
            self.assertEqual(payload["prodLines"], 12)
            self.assertEqual(payload["testLines"], 2)

            # Exceed area budget in working tree while HEAD stays clean
            (root / "cmd" / "main.go").write_text("\n".join(f"// line {i}" for i in range(20)) + "\n", encoding="utf-8")
            out_fail, err_fail = io.StringIO(), io.StringIO()
            with redirect_stdout(out_fail), redirect_stderr(err_fail):
                rc_fail = main(["--root", str(root), "--json", "--budget"])
            self.assertEqual(rc_fail, 1)
            fail_payload = cast("dict[str, object]", json.loads(out_fail.getvalue()))
            self.assertFalse(fail_payload["ok"])
            self.assertIn("go_foundation", err_fail.getvalue())


if __name__ == "__main__":
    _ = unittest.main()
