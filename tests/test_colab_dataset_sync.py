"""Tests for chunked, incremental, resumable, and SSH-fallback LoRA dataset sync."""

from __future__ import annotations

import hashlib
import io
import json
import os
import subprocess
import tarfile
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from comfy_kit.cloud.colab_runner import is_transient_transport_error
from comfy_kit.cloud.colab_sdk_adapter import ColabCliError
from comfy_kit.cloud.remote_io import has_remote_traceback
from comfy_studio.api.jobs import JobManager, JobState, strip_ansi
from comfy_studio.lora import colab_ops
from comfy_studio.lora.colab_dataset_sync import (
    PROBE_BEGIN,
    PROBE_END,
    build_dataset_bundle_tar_gz,
    push_dataset_to_colab,
)
from comfy_studio.lora.project import init_project, sha256_file


def _noop_ssh(_s: str, _k: Path, _c: str, *, stdin_bytes: bytes | None = None) -> subprocess.CompletedProcess[bytes]:
    _ = stdin_bytes
    return subprocess.CompletedProcess([], 1)


def _write_incompressible_png(path: Path, size_bytes: int, seed: int) -> None:
    # Deterministic high-entropy payload so gzip compresslevel=1 keeps archive larger than part_bytes.
    rng = bytearray()
    val = seed & 0xFFFFFFFF
    while len(rng) < size_bytes:
        val = (val * 1664525 + 1013904223) & 0xFFFFFFFF
        rng.extend(val.to_bytes(4, "little"))
    path.write_bytes(bytes(rng[:size_bytes]))


def _make_project(root: Path) -> tuple[Path, dict[str, list[object]]]:
    paths = init_project(root, name="chunk_demo", preset="locon")
    _write_incompressible_png(paths.dataset_subset_dir / "001.png", 18_000, 11)
    _write_incompressible_png(paths.dataset_subset_dir / "002.png", 18_000, 29)
    (paths.dataset_subset_dir / "001.txt").write_text("1girl, solo\n", encoding="utf-8")
    (paths.dataset_subset_dir / "002.txt").write_text("1girl, smile\n", encoding="utf-8")
    manifest: dict[str, list[object]] = {
        p.name: [int(p.stat().st_size), sha256_file(p)]
        for p in sorted(paths.dataset_subset_dir.iterdir())
        if p.is_file()
    }
    return root, manifest


class ColabDatasetSyncTests(unittest.TestCase):
    def test_transient_markers_cover_connection_reset_and_broken_pipe(self) -> None:
        self.assertTrue(is_transient_transport_error("('Connection aborted.', ConnectionResetError(10054, 'reset'))"))
        self.assertTrue(is_transient_transport_error("BrokenPipeError: [Errno 32]"))

    def test_chunked_multipart_upload_and_reassembly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root, _ = _make_project(Path(tmp) / "proj")
            expected_archive, expected_count = build_dataset_bundle_tar_gz(root)
            expected_sha = hashlib.sha256(expected_archive).hexdigest()
            part_bytes = 12_000

            uploaded: list[tuple[str, bytes]] = []
            exec_scripts: list[str] = []

            def fake_upload(_session: str, local_path: Path, remote_path: str) -> None:
                uploaded.append((remote_path, local_path.read_bytes()))

            def fake_exec(_session: str, script: str, *, timeout: float = 0, stream: bool = True) -> tuple[int, str]:
                exec_scripts.append(script)
                if PROBE_BEGIN in script:
                    return 0, f"{PROBE_BEGIN}\n" + json.dumps({"synced": {}, "parts": {}}) + f"\n{PROBE_END}"
                return 0, f"LORA_DATASET_PUSHED /drive/proj files= {expected_count} bytes= {len(expected_archive)}"

            out = push_dataset_to_colab(
                session="s1",
                project="chunk_demo",
                local_project_dir=root,
                lora_root="/drive/lora",
                drive_root="/drive",
                part_bytes=part_bytes,
                check_drive_fn=lambda _s, _d: True,
                upload_fn=fake_upload,
                exec_fn=fake_exec,
                ssh_run_fn=_noop_ssh,
            )

            self.assertIn("LORA_DATASET_PUSHED", out)
            self.assertGreaterEqual(len(uploaded), 3)
            self.assertTrue(all(len(chunk) <= part_bytes for _, chunk in uploaded))
            reassembled = b"".join(chunk for _, chunk in uploaded)
            self.assertEqual(reassembled, expected_archive)
            self.assertEqual(hashlib.sha256(reassembled).hexdigest(), expected_sha)

            apply_script = exec_scripts[-1]
            self.assertIn(expected_sha, apply_script)
            for remote_path, _ in uploaded:
                self.assertIn(f"/{remote_path}", apply_script)
            with tarfile.open(fileobj=io.BytesIO(reassembled), mode="r:gz") as tar:
                names = set(tar.getnames())
                self.assertIn("02_dataset/1_style/001.png", names)
                self.assertIn("02_dataset/1_style/002.txt", names)

    def test_resumable_upload_skips_existing_remote_parts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root, _ = _make_project(Path(tmp) / "proj")
            archive, _ = build_dataset_bundle_tar_gz(root)
            digest = hashlib.sha256(archive).hexdigest()
            part_bytes = 12_000
            slices = [archive[i : i + part_bytes] for i in range(0, len(archive), part_bytes)]
            self.assertGreaterEqual(len(slices), 3)

            part0_name = f"_lora_ds_{digest[:12]}.part0000"
            part2_name = f"_lora_ds_{digest[:12]}.part0002"
            uploaded_names: list[str] = []
            exec_scripts: list[str] = []

            def fake_upload(_session: str, _local: Path, remote_path: str) -> None:
                uploaded_names.append(remote_path)

            def fake_exec(_session: str, script: str, *, timeout: float = 0, stream: bool = True) -> tuple[int, str]:
                exec_scripts.append(script)
                if PROBE_BEGIN in script:
                    payload = {"synced": {}, "parts": {part0_name: len(slices[0]), part2_name: len(slices[2])}}
                    return 0, f"{PROBE_BEGIN}\n{json.dumps(payload)}\n{PROBE_END}"
                return 0, "LORA_DATASET_PUSHED"

            push_dataset_to_colab(
                session="s1",
                project="chunk_demo",
                local_project_dir=root,
                lora_root="/drive/lora",
                drive_root="/drive",
                part_bytes=part_bytes,
                check_drive_fn=lambda _s, _d: True,
                upload_fn=fake_upload,
                exec_fn=fake_exec,
                ssh_run_fn=_noop_ssh,
            )

            self.assertNotIn(f"content/{part0_name}", uploaded_names)
            self.assertNotIn(f"content/{part2_name}", uploaded_names)
            self.assertIn(f"content/_lora_ds_{digest[:12]}.part0001", uploaded_names)
            self.assertIn(f"/content/{part0_name}", exec_scripts[-1])
            self.assertIn(f"/content/{part2_name}", exec_scripts[-1])

    def test_incremental_delta_sync_and_npz_cache_preservation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root, manifest = _make_project(Path(tmp) / "proj")
            remote_synced = dict(manifest)
            remote_synced["002.txt"] = [10, "stalehash"]

            single_uploads: list[bytes] = []
            exec_scripts: list[str] = []

            def fake_upload(_session: str, local_path: Path, _remote: str) -> None:
                single_uploads.append(local_path.read_bytes())

            def fake_exec(_session: str, script: str, *, timeout: float = 0, stream: bool = True) -> tuple[int, str]:
                exec_scripts.append(script)
                if PROBE_BEGIN in script:
                    return 0, f"{PROBE_BEGIN}\n" + json.dumps({"synced": remote_synced, "parts": {}}) + f"\n{PROBE_END}"
                return 0, "LORA_DATASET_PUSHED"

            push_dataset_to_colab(
                session="s1",
                project="chunk_demo",
                local_project_dir=root,
                lora_root="/drive/lora",
                drive_root="/drive",
                part_bytes=20_000,
                check_drive_fn=lambda _s, _d: True,
                upload_fn=fake_upload,
                exec_fn=fake_exec,
                ssh_run_fn=_noop_ssh,
            )

            self.assertEqual(len(single_uploads), 1)
            with tarfile.open(fileobj=io.BytesIO(single_uploads[0]), mode="r:gz") as tar:
                names = set(tar.getnames())
                self.assertIn("02_dataset/1_style/002.txt", names)
                self.assertNotIn("02_dataset/1_style/001.png", names)
                self.assertNotIn("02_dataset/1_style/002.png", names)
            self.assertIn("images_changed = False", exec_scripts[-1])

            # Removing a remote image invalidates cached .npz files.
            exec_scripts.clear()
            os.unlink(root / "02_dataset" / "1_style" / "002.png")
            push_dataset_to_colab(
                session="s1",
                project="chunk_demo",
                local_project_dir=root,
                lora_root="/drive/lora",
                drive_root="/drive",
                part_bytes=20_000,
                check_drive_fn=lambda _s, _d: True,
                upload_fn=fake_upload,
                exec_fn=fake_exec,
                ssh_run_fn=_noop_ssh,
            )
            self.assertIn("images_changed = True", exec_scripts[-1])

    def test_ssh_fallback_and_cancel_abort(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root, _ = _make_project(Path(tmp) / "proj")
            expected_archive, _ = build_dataset_bundle_tar_gz(root)
            ssh_calls: list[tuple[str, bytes | None]] = []
            exec_scripts: list[str] = []
            attempts = 0

            def failing_upload(_session: str, _local: Path, _remote: str) -> None:
                nonlocal attempts
                attempts += 1
                if attempts >= 2:
                    raise ColabCliError("ConnectionResetError(10054)")

            def fake_ssh(
                _session: str, _key: Path, cmd: str, *, stdin_bytes: bytes | None = None
            ) -> subprocess.CompletedProcess[bytes]:
                ssh_calls.append((cmd, stdin_bytes))
                return subprocess.CompletedProcess([], 0, b"", b"")

            def fake_exec(_session: str, script: str, *, timeout: float = 0, stream: bool = True) -> tuple[int, str]:
                exec_scripts.append(script)
                if PROBE_BEGIN in script:
                    return 0, f"{PROBE_BEGIN}\n" + json.dumps({"synced": {}, "parts": {}}) + f"\n{PROBE_END}"
                return 0, "LORA_DATASET_PUSHED"

            with patch("comfy_studio.lora.colab_dataset_sync.ensure_ssh_key", return_value=Path(tmp) / "k"):
                push_dataset_to_colab(
                    session="s1",
                    project="chunk_demo",
                    local_project_dir=root,
                    lora_root="/drive/lora",
                    drive_root="/drive",
                    part_bytes=12_000,
                    check_drive_fn=lambda _s, _d: True,
                    upload_fn=failing_upload,
                    exec_fn=fake_exec,
                    ssh_run_fn=fake_ssh,
                )

            self.assertEqual(len(ssh_calls), 1)
            self.assertEqual(ssh_calls[0][0], "cat > /content/_lora_dataset.tar.gz")
            self.assertEqual(ssh_calls[0][1], expected_archive)
            self.assertIn("part_paths = [pathlib.Path(p) for p in []]", exec_scripts[-1])

            # Cancel stops immediately after first chunk without falling back to SSH.
            cancel_event = threading.Event()
            cancel_uploads = 0
            ssh_calls.clear()

            def cancelling_upload(_session: str, _local: Path, _remote: str) -> None:
                nonlocal cancel_uploads
                cancel_uploads += 1
                cancel_event.set()

            with self.assertRaisesRegex(ColabCliError, "cancelled"):
                push_dataset_to_colab(
                    session="s1",
                    project="chunk_demo",
                    local_project_dir=root,
                    lora_root="/drive/lora",
                    drive_root="/drive",
                    cancel_event=cancel_event,
                    part_bytes=12_000,
                    check_drive_fn=lambda _s, _d: True,
                    upload_fn=cancelling_upload,
                    exec_fn=fake_exec,
                    ssh_run_fn=fake_ssh,
                )
            self.assertEqual(cancel_uploads, 1)
            self.assertEqual(ssh_calls, [])

    def test_job_logs_strip_ansi_including_split_chunks_and_errors(self) -> None:
        raw_tb = (
            "\x1b[0;31m----\x1b[0m\x1b[0;31mFileNotFoundError\x1b[0m "
            "Traceback (most recent call\nlast)\x1b]0;title\x07\x1b"
        )
        self.assertEqual(strip_ansi(raw_tb), "----FileNotFoundError Traceback (most recent call\nlast)")

        state = JobState(id="j1", kind="test", label="ansi")
        state.append_chunk("\x1b[0;")
        state.append_chunk("31mFileNotFoundError\x1b[0m\n\x1b[1;32m70\x1b[0m ok")
        state.flush_partial()
        self.assertEqual(state.logs, ["FileNotFoundError", "70 ok"])

        mgr = JobManager()

        def failing(_log: object, _stop: threading.Event) -> dict[str, object]:
            print("\x1b[0;32msome output\x1b[0m")
            raise RuntimeError("\x1b[0;31mboom error\x1b[0m")

        snap = mgr.start("t", "label", failing)
        for _ in range(40):
            cur = mgr.snapshot(str(snap["id"]))
            if cur["status"] != "running":
                self.assertEqual(cur["status"], "failed")
                self.assertEqual(cur["error"], "boom error")
                self.assertEqual(cur["lines"], ["some output", "[ERROR] boom error"])
                break
            time.sleep(0.02)
        else:
            self.fail("Job did not finish in time")

    def test_colab_sync_detects_wrapped_ipython_traceback_and_retries_missing_tar(self) -> None:
        tb_out = (
            "\x1b[0;31mFileNotFoundError\x1b[0m Traceback (most recent call\n"
            "last) in <cell line: 0>()\n"
            "\x1b[0;31mFileNotFoundError\x1b[0m: [Errno 2] No such file or directory: '/content/_lora_toolchain.tar.gz'"
        )
        self.assertTrue(has_remote_traceback(tb_out))
        self.assertFalse(has_remote_traceback("LORA_TOOLCHAIN_SYNCED /content/drive ok"))

        exec_scripts: list[str] = []
        exec_calls = 0

        def fake_exec(_session: str, script: str, **_kw: object) -> tuple[int, str]:
            nonlocal exec_calls
            exec_calls += 1
            exec_scripts.append(script)
            if exec_calls == 1:
                return 0, tb_out
            return 0, "LORA_TOOLCHAIN_SYNCED ok"

        with (
            patch("comfy_kit.cloud.colab_runner.check_drive_mounted", return_value=True),
            patch.object(colab_ops, "upload_file") as upload,
            patch.object(colab_ops, "exec_script", side_effect=fake_exec),
        ):
            out = colab_ops.colab_sync(session="s1")
        self.assertEqual(out, "LORA_TOOLCHAIN_SYNCED ok")
        self.assertEqual(upload.call_count, 2)
        self.assertEqual(exec_calls, 2)
        self.assertIn(".toolchain.sha256", exec_scripts[0])

        with tempfile.TemporaryDirectory() as tmp:
            root, _ = _make_project(Path(tmp) / "proj")
            seen_scripts: list[str] = []

            def failing_dataset_exec(
                _session: str, script: str, *, timeout: float = 0, stream: bool = True
            ) -> tuple[int, str]:
                _ = timeout, stream
                seen_scripts.append(script)
                return 0, tb_out

            with self.assertRaises(ColabCliError):
                push_dataset_to_colab(
                    session="s1",
                    project="chunk_demo",
                    local_project_dir=root,
                    lora_root="/drive/lora",
                    drive_root="/drive",
                    part_bytes=1_000_000,
                    check_drive_fn=lambda _s, _d: True,
                    upload_fn=lambda _s, _p, _r: None,
                    exec_fn=failing_dataset_exec,
                    ssh_run_fn=_noop_ssh,
                )
            self.assertTrue(any(".dataset_apply.sha256" in s for s in seen_scripts))


if __name__ == "__main__":
    unittest.main()
