"""Modular real-desktop interactive E2E test suites backed by tests.e2e.desktop_cua."""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
import time
from pathlib import Path

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from tests.e2e.desktop_cua import (
    CuaError,
    DesktopDriver,
    JsonMap,
    as_int,
    as_list,
    as_map,
    as_str,
    connect_driver,
    launch_desktop,
    save_vision_cache,
    seed_vision_cache,
    terminate_tree,
)

ROOT = Path(__file__).resolve().parents[2]


def _ensure_vision_models(
    drv: DesktopDriver, *, data_dir: Path, cache_dir: Path | None = None, timeout_s: float = 1200.0
) -> None:
    raw = as_map(drv.dispatch("models.visionSpecs", {}))
    job_ids: list[str] = []
    for raw_item in as_list(raw.get("specs")):
        item = as_map(raw_item)
        if item and not item.get("installed"):
            key = as_str(item.get("key"))
            print(f"[e2e] downloading missing vision model: {key}", flush=True)
            dl = as_map(drv.dispatch("models.download", {"id": key}))
            if jid := as_str(dl.get("id")):
                job_ids.append(jid)
    deadline = time.monotonic() + timeout_s
    last_log = 0.0
    while job_ids and time.monotonic() < deadline:
        pending: list[str] = []
        summaries: list[str] = []
        for jid in job_ids:
            jv = as_map(drv.dispatch("job.view", {"id": jid}))
            status = as_str(jv.get("status"))
            if status in {"queued", "running", "awaitingApproval", "waitingInput"}:
                pending.append(jid)
                prog = as_map(jv.get("progress"))
                summaries.append(f"{as_str(jv.get('label'))}:{status}:{as_str(prog.get('message'))}")
            elif status != "succeeded":
                raise CuaError(f"Vision model download failed: {jv}")
        job_ids = pending
        if job_ids:
            if time.monotonic() - last_log >= 15.0:
                print(f"[e2e] waiting vision models: {summaries}", flush=True)
                last_log = time.monotonic()
            time.sleep(3.0)
    if job_ids:
        raise CuaError(f"Vision model download timed out: {job_ids}")
    save_vision_cache(cache_dir, data_dir)


def run_studio_suite(drv: DesktopDriver) -> None:
    """Exercise Studio collection, presets, groups, wardrobe layers, dictionary, gallery, and workflows."""
    drv.click_text(["新建合集"])
    time.sleep(0.4)
    drv.click_selector('button[aria-label="合集设置"]')
    drv.wait_text("合集设置")
    drv.fill_input(["[role=dialog] input"], "E2E Interactive Collection", press_enter=True)
    drv.eval_json(
        "(() => {const b = document.querySelector('[role=dialog] button svg.lucide-plus')?.closest('button');"
        "if (b) b.click();})()"
    )
    time.sleep(0.25)
    drv.fill_input(
        ['[role=dialog] input[aria-label="词条"]', '[role=dialog] input[placeholder*="加入"]'],
        "1girl",
        press_enter=True,
    )
    drv.click_text(["管理预设"], scope='[role="dialog"]')
    drv.wait_text("画风与基底预设库")
    drv.close_overlays()

    drv.click_text(["添加分组"])
    time.sleep(0.3)
    drv.eval_json(
        "(() => {const btns = Array.from(document.querySelectorAll('button'));"
        "const hit = btns.reverse().find(b => {"
        "const a = b.getAttribute('aria-label') || '';"
        "return b.getBoundingClientRect().width > 0 && a.startsWith('添加词条 ·') && !a.includes('负面');"
        "}); if (hit) { hit.scrollIntoView({block:'nearest'}); hit.click(); }})()"
    )
    time.sleep(0.3)
    tag_inputs = ['.motion-expandable-field[data-state="open"] input', 'input[placeholder*="英文或中文标签"]']
    drv.fill_input(tag_inputs, "rabbit_ears", press_enter=True)
    drv.fill_input(tag_inputs, "blue_sky", press_enter=True)
    drv.click_text(["查看原文"])
    compiled = as_str(
        drv.eval_json("document.querySelector('[data-testid=compiled-display-positive]')?.innerText || ''")
    ).lower()
    if "rabbit_ears" not in compiled and "rabbit ears" not in compiled:
        raise CuaError(f"Compiled positive missing edited tag: {compiled!r}")
    for idx_from_end, action in ((1, "上移分组"), (2, "下移分组")):
        drv.eval_json(
            "(() => {const menus = Array.from(document.querySelectorAll('button[aria-label=\"分组菜单\"]'))"
            f".filter(b => b.getBoundingClientRect().width > 0); const b = menus[menus.length - {idx_from_end}];"
            "if (b) { b.scrollIntoView({block:'nearest'});"
            "b.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, button:0})); b.click(); }})()"
        )
        time.sleep(0.25)
        drv.click_text([action])
    for mode_label in ("追加修饰", "场景替换", "继承常驻"):
        drv.click_text([mode_label])
    drv.click_selector('button[aria-label="撤销"]')
    drv.click_selector('button[aria-label="重做"]')

    drv.set_switch("高级参数", True)
    drv.set_switch("高级参数", False)
    drv.set_switch("每次运行随机种子", False)
    drv.set_switch("每次运行随机种子", True)
    drv.select_radix_option(['aside button[role="combobox"]'], "NoobAI-VPred-V1")
    drv.select_radix_option(['aside button[role="combobox"]'], "CunnyLite-EX-V1")
    drv.fill_input(['aside input[aria-label="采样步数"]'], "16", press_enter=True)
    drv.click_text(["将当前采样与画幅设为合集默认"])

    drv.click_text(["配词与词典"])
    drv.fill_input(['input[placeholder*="英文词"]', 'input[placeholder*="别名或中文释义"]'], "silver_hair")
    time.sleep(0.5)
    drv.click_text(["图库"])
    drv.wait_text("扫描并归档目录")
    drv.click_text(["模型库"])
    drv.wait_text("waiIllustrious")
    drv.click_text(["提示词编排"])
    drv.shot("studio_interactive")
    drv.record("suite_studio_controls", "collection+drawer+groups+undo/redo+workflows+tabs OK")


def import_test_assets(drv: DesktopDriver, image_paths: list[str]) -> list[str]:
    imported = as_map(drv.dispatch("assets.import", {"paths": image_paths, "originKind": "reference"}))
    shas = [
        as_str(as_map(as_map(it).get("summary")).get("sha256"))
        for it in as_list(imported.get("items"))
        if as_str(as_map(as_map(it).get("summary")).get("sha256"))
    ]
    if not shas:
        raise CuaError(f"assets.import returned no assets: {imported}")
    return shas


def run_vision_suite(
    drv: DesktopDriver, image_paths: list[str], *, data_dir: Path, cache_dir: Path | None = None
) -> list[str]:
    """Import allowed images, run DirectML Vision analysis, and test canvas modes, sliders, safety, and lightbox."""
    _ensure_vision_models(drv, data_dir=data_dir, cache_dir=cache_dir)
    shas = import_test_assets(drv, image_paths)
    drv.click_text(["Hub"])
    drv.click_text(["素材与视觉"])
    drv.wait_text("分析图像")
    drv.eval_json(
        "(() => {const cards = Array.from(document.querySelectorAll('.vision-thumb-card'));"
        "const hit = cards.find(c => (c.innerText || '').includes('e10f4c49')) || cards[0];"
        "if (hit) hit.click();})()"
    )
    time.sleep(0.4)
    drv.click_text(["分析图像"])
    deadline = time.monotonic() + 240.0
    while time.monotonic() < deadline:
        vis = as_map(drv.dispatch("vision.nsfw.check", {"sha256": shas[0]}))
        jobs = [as_map(j) for j in as_list(drv.dispatch("job.list", {"limit": 10}))]
        busy_vis = [
            j
            for j in jobs
            if as_str(j.get("kind")).startswith("vision.")
            and as_str(j.get("status")) in {"queued", "running", "awaitingApproval", "waitingInput"}
        ]
        if as_map(vis.get("safety")).get("source") == "pixai" and not busy_vis:
            break
        time.sleep(1.5)
    for mode in ("主体抠图", "蒙版叠加", "主体蒙版", "水印框选", "原图"):
        drv.click_text([mode])
    for tab in ("色彩", "水印", "标签"):
        drv.click_text([tab])
    drv.set_switch("隐藏元信息", True)
    drv.set_switch("隐藏元信息", False)
    drv.click_selector('button[aria-label="放大预览"]')
    drv.wait_text("100%")
    drv.click_selector('button[aria-label="放大"], button[title="放大"]')
    drv.shot("vision_lightbox_zoom")
    drv.close_overlays()
    drv.shot("vision_analyzed")
    drv.record("suite_vision_controls", f"{len(shas)} images analyzed + 5 modes + lightbox")
    return shas


def run_settings_and_agent_suite(drv: DesktopDriver) -> None:
    """Exercise SettingsDialog controls/reset/LLM pane and Agent token popover."""
    drv.click_selector('button[aria-label="设置"]')
    drv.wait_text("工作台设置")
    drv.click_text(["浅色"])
    drv.click_text(["深色"])
    for sec in ("算力与模型", "LoRA 训练与审计", "安全与令牌", "LLM 辅助连接"):
        drv.click_text([sec])
    drv.shot("settings_dialog")
    drv.close_overlays()

    minted = as_map(
        drv.dispatch(
            "token.create",
            {
                "name": "e2e-ui-agent",
                "note": "verified via E2E",
                "grant": {
                    "ownerLevel": False,
                    "scope": "all",
                    "images": "safeImages",
                    "permissions": {"studio": "write", "compute": "write", "lora": "write"},
                },
            },
        )
    )
    if not as_str(minted.get("plaintext")):
        raise CuaError(f"token.create failed: {minted}")
    drv.click_selector('[data-testid="agent-access-trigger"]')
    drv.wait_text("e2e-ui-agent")
    drv.shot("agent_popover")
    drv.close_overlays()
    drv.click_text(["Studio"])
    drv.record("suite_settings_and_agent", "settings sections + agent token verified")


def _wait_remote_model_ready(
    session_name: str, rel_or_ckpt: str, *, min_bytes: int = 1_000_000_000, timeout_s: float = 480.0
) -> None:
    sys.path.insert(0, str(ROOT / "python"))
    from workbench_worker.colab import runner

    rel = rel_or_ckpt if "/" in rel_or_ckpt else f"checkpoints/{rel_or_ckpt}"
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        rc, out = runner.exec_script(
            session_name,
            (
                "import json, pathlib\n"
                f"p = pathlib.Path('/content/models_nvme/{rel}')\n"
                "st = pathlib.Path('/content/.nvme_stage_status.json')\n"
                "s = json.loads(st.read_text()) if st.is_file() else {}\n"
                "sz = p.stat().st_size if p.is_file() else 0\n"
                "print(json.dumps({'exists': p.is_file(), 'bytes': sz, 'stager': s}))\n"
            ),
            query_timeout=20.0,
            stream=False,
        )
        if rc == 0 and out.strip():
            last_line = out.strip().splitlines()[-1]
            info = as_map(json.loads(last_line))
            stager = as_map(info.get("stager"))
            state = as_str(stager.get("state"))
            if info.get("exists") and as_int(info.get("bytes")) >= min_bytes and state in {"ready", "done", "idle", ""}:
                return
            print(f"[e2e] waiting for {rel} on {session_name}: {last_line}", flush=True)
        time.sleep(8.0)
    raise CuaError(f"Timed out waiting for {rel} on {session_name}")


def _wait_colab_online(drv: DesktopDriver, timeout_s: float = 1500.0) -> None:
    deadline = time.monotonic() + timeout_s
    last_log = 0.0
    failed_seen: set[str] = set()
    while time.monotonic() < deadline:
        cs = as_map(drv.dispatch("compute.status", {}))
        for raw_inst in as_list(cs.get("instances")):
            inst = as_map(raw_inst)
            if inst.get("kind") == "colab" and inst.get("online"):
                drv.dispatch("compute.setActive", {"id": as_str(inst.get("id"))})
                print(f"[e2e] Colab online: {inst.get('id')}", flush=True)
                return
        up_state = ""
        for raw_job in as_list(drv.dispatch("job.list", {"limit": 5})):
            job = as_map(raw_job)
            if job.get("kind") != "compute.colab.up":
                continue
            jid = as_str(job.get("id"))
            status = as_str(job.get("status"))
            up_state = f"{status}:{as_str(as_map(job.get('progress')).get('message'))}"
            if status == "awaitingApproval":
                drv.dispatch("job.approve", {"id": jid})
            elif status == "failed" and jid not in failed_seen:
                failed_seen.add(jid)
                err_map = as_map(job.get("error"))
                err_code = as_str(err_map.get("code"))
                err_msg = as_str(err_map.get("message"))
                if (err_code == "GPU_UNAVAILABLE" or "ssh: handshake failed" in err_msg) and len(failed_seen) <= 12:
                    print(
                        f"[e2e] Colab transient error ({err_code}, attempt {len(failed_seen)}), retrying...", flush=True
                    )
                    time.sleep(5.0)
                    drv.click_text(["启动并连接"])
                else:
                    raise CuaError(f"compute.colab.up failed: {job}")
            break
        if time.monotonic() - last_log >= 15.0:
            print(f"[e2e] waiting colab online ({up_state or 'polling'})...", flush=True)
            last_log = time.monotonic()
        time.sleep(4.0)
    raise CuaError("Colab ComfyUI did not become online in time")


def _wait_new_run_id(drv: DesktopDriver, seen: set[str], timeout_s: float = 120.0) -> str:
    deadline = time.monotonic() + timeout_s
    last_log = 0.0
    while time.monotonic() < deadline:
        for raw in as_list(as_map(drv.dispatch("runs.list", {"limit": 50})).get("runs")):
            if (sid := as_str(as_map(raw).get("submissionId"))) and sid not in seen:
                return sid
        if time.monotonic() - last_log >= 15.0:
            print("[e2e] waiting for new runId in runs.list...", flush=True)
            last_log = time.monotonic()
        time.sleep(1.0)
    raise CuaError("Clicking 生成图像 did not create a new run")


def _wait_run_complete(drv: DesktopDriver, sub_id: str, timeout_s: float = 420.0) -> JsonMap:
    deadline = time.monotonic() + timeout_s
    last_log = 0.0
    while time.monotonic() < deadline:
        rv = as_map(drv.dispatch("runs.get", {"submissionId": sub_id}))
        state = as_str(rv.get("state"))
        if state == "succeeded":
            print(f"[e2e] run {sub_id} succeeded", flush=True)
            return rv
        if state in {"failed", "cancelled"}:
            raise CuaError(f"Run {sub_id} ended {state}: {rv}")
        if time.monotonic() - last_log >= 12.0:
            print(f"[e2e] run {sub_id} state={state} progress={rv.get('progress')}", flush=True)
            last_log = time.monotonic()
        time.sleep(2.5)
    raise CuaError(f"Run {sub_id} timed out")


def _save_run_outputs(
    drv: DesktopDriver, run_view: JsonMap, prefix: str, out_shas: list[str], shots_dir: Path | None
) -> None:
    outputs = as_list(run_view.get("outputs"))
    if not outputs:
        raise CuaError(f"Run {run_view.get('submissionId')} succeeded with no outputs")
    preferred: list[str] = []
    fallback: list[str] = []
    for idx, raw_item in enumerate(outputs):
        item = as_map(raw_item)
        sha = as_str(item.get("assetSha256") or item.get("sha256"))
        stage = as_str(item.get("stage"))
        if not sha:
            continue
        raw = drv.fetch_media_bytes(sha, "blob")
        if len(raw) <= 1000:
            raise CuaError(f"Output {sha} ({stage}) unexpectedly small: {len(raw)} bytes")
        if shots_dir is not None:
            shots_dir.mkdir(parents=True, exist_ok=True)
            (shots_dir / f"gen_{prefix}_{idx}_{stage or 'out'}.png").write_bytes(raw)
        fallback.append(sha)
        if stage in {"final", "main", ""}:
            preferred.append(sha)
    chosen = preferred or fallback
    if not chosen:
        raise CuaError(f"Run {run_view.get('submissionId')} produced no asset SHAs")
    out_shas.extend(chosen)


def _stage_noobai_and_loras(drv: DesktopDriver, session_name: str) -> None:
    stage_job = as_map(
        drv.dispatch(
            "compute.colab.stage",
            {
                "sessionName": session_name,
                "stageProfile": "noobai",
                "tiers": ["required", "style_lora", "optional_extra"],
                "include": ["noobai_vpred_10", "si_illustrious", "cunnystyle"],
                "includeDriveLoras": False,
            },
        )
    )
    if jid := as_str(stage_job.get("id")):
        for _ in range(180):
            jv = as_map(drv.dispatch("job.view", {"id": jid}))
            st = as_str(jv.get("status"))
            if st == "succeeded":
                break
            if st == "failed":
                raise CuaError(f"compute.colab.stage noobai failed: {jv}")
            time.sleep(3.0)
    _wait_remote_model_ready(session_name, "noobai-xl-vpred-v1.0.safetensors")
    _wait_remote_model_ready(session_name, "loras/si_illustrious_v1.safetensors", min_bytes=100_000_000)
    _wait_remote_model_ready(session_name, "loras/CunnystyleV9.2.safetensors", min_bytes=100_000_000)


def run_live_colab_generation_suite(drv: DesktopDriver, session_name: str, shas: list[str]) -> list[str]:
    """Connect live Colab session without Drive and run CunnyLite txt2img/img2img/batch & NoobAI-VPred generation."""
    drv.click_text(["Hub"])
    drv.click_text(["算力与实例"])
    drv.wait_text("Colab & SSH 隧道")
    drv.click_text(["Colab & SSH 隧道"])
    drv.fill_input(['input[aria-label="目标会话名"]'], session_name)
    drv.set_switch("挂载 Google Drive", False)
    drv.set_switch("建立本地 SSH 隧道", True)
    drv.click_text(["启动并连接"])
    _wait_colab_online(drv)
    _wait_remote_model_ready(session_name, "waiIllustriousSDXL_v170.safetensors")
    drv.shot("compute_colab_online")
    _stage_noobai_and_loras(drv, session_name)

    generated_shas: list[str] = []
    drv.click_text(["Studio"])
    for wf_name, tag in (("CunnyLite-EX-V1", "cunnylite_t2i"), ("NoobAI-VPred-V1", "noobai_vpred_t2i")):
        drv.select_radix_option(['aside button[role="combobox"]'], wf_name)
        drv.wait_text("生成图像", timeout_s=30.0)
        runs_out = as_map(drv.dispatch("runs.list", {"limit": 50}))
        seen = {as_str(as_map(r).get("submissionId")) for r in as_list(runs_out.get("runs"))}
        drv.click_text(["生成图像"])
        rv = _wait_run_complete(drv, _wait_new_run_id(drv, seen))
        _save_run_outputs(drv, rv, tag, generated_shas, drv.shots_dir)
        drv.shot(f"studio_{tag}_done")

    drv.select_radix_option(['aside button[role="combobox"]'], "CunnyLite-EX-V1")
    i2i = as_map(
        drv.dispatch(
            "runs.submit",
            {
                "workflowName": "CunnyLite-EX-V1",
                "title": "E2E CunnyLite img2img",
                "positive": "masterpiece, best quality, 1girl, amiya, rabbit_ears, solo, upper_body",
                "negative": "lowres, worst quality, watermark",
                "overrides": {
                    "source": "scene",
                    "width": 768,
                    "height": 1024,
                    "steps": 16,
                    "cfg": 5.5,
                    "img2img_denoise": 0.65,
                },
                "inputAssets": {"scene": shas[0]},
            },
        )
    )
    if sid := as_str(i2i.get("submissionId")):
        rv_i2i = _wait_run_complete(drv, sid)
        _save_run_outputs(drv, rv_i2i, "cunnylite_img2img", generated_shas, drv.shots_dir)

    drv.click_text(["批量生成"])
    drv.wait_text("批量")
    drv.fill_input(['input[aria-label*="指定种子列表"]', '[role=dialog] input[placeholder*="42"]'], "42, 43")
    drv.click_text(["加入队列"], scope='[role="dialog"]')
    drv.click_text(["Hub"])
    drv.click_text(["运行历史"])
    drv.wait_text("批次队列")
    drv.click_text(["批次队列"])
    drv.shot("hub_runs_batch_live")
    for raw_b in as_list(as_map(drv.dispatch("batches.list", {"limit": 10})).get("batches")):
        if bid := as_str(as_map(raw_b).get("id")):
            drv.dispatch("runs.cancelBatch", {"id": bid})
    for raw_r in as_list(as_map(drv.dispatch("runs.list", {"limit": 20})).get("runs")):
        rm = as_map(raw_r)
        if as_str(rm.get("state")) in {"queued", "running"} and (sid := as_str(rm.get("submissionId"))):
            drv.dispatch("runs.cancel", {"submissionId": sid})
    drv.click_text(["运行记录"])
    drv.shot("hub_runs_live_outputs")
    drv.record("suite_live_colab_generation", f"generated={len(generated_shas)} images")
    return generated_shas


def _wait_click(drv: DesktopDriver, labels: list[str], *, exact: bool = True, timeout_s: float = 45.0) -> str:
    deadline = time.monotonic() + timeout_s
    while True:
        try:
            return drv.click_text(labels, exact=exact)
        except CuaError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.5)


def _train_single_preset(
    drv: DesktopDriver,
    *,
    name: str,
    preset: str,
    base_model: str,
    pred_type: str,
    trigger: str,
    steps: int,
    session_name: str,
    sample_shas: list[str],
    conv_dim: int | None = None,
    conv_alpha: int | None = None,
) -> list[str]:
    drv.click_text(["新建项目"])
    drv.fill_input(['[role=dialog] input[aria-label="项目名称"]'], name)
    drv.click_text(["标准 LoRA" if preset == "lora" else "LoCon (LyCORIS)"], scope='[role="dialog"]', exact=True)
    drv.click_text(["v-prediction" if pred_type == "vpred" else "EPS 标准"], scope='[role="dialog"]', exact=True)
    drv.select_radix_option(['[role=dialog] button[aria-label="目标底模"]'], base_model)
    drv.fill_input(['[role=dialog] input[aria-label="触发词"]'], trigger)
    drv.click_text(["创建项目"], scope='[role="dialog"]')
    drv.wait_text(name)

    drv.dispatch(
        "lora.items.batchUpsert",
        {"projectName": name, "items": [{"sha256": s, "excluded": False} for s in sample_shas]},
    )
    drv.click_text(["样本与标注"], exact=True)
    _wait_click(drv, ["增量打标"], exact=False)
    if not drv.eval_json("!!document.querySelector('input[aria-label=\"目标总步数\"]')"):
        drv.click_text(["网络容量与学习率"])
    drv.fill_input(['input[aria-label="目标总步数"]'], str(steps))
    drv.fill_input(['input[aria-label="等效批大小"]'], "1")
    drv.fill_input(['input[aria-label="网络维度"]'], "16")
    drv.fill_input(['input[aria-label="网络 Alpha"]'], "8")
    if conv_dim and conv_alpha:
        drv.fill_input(['input[aria-label="卷积维度"]'], str(conv_dim))
        drv.fill_input(['input[aria-label="卷积 Alpha"]'], str(conv_alpha))
    _wait_click(drv, ["保存容量配置"])
    time.sleep(0.5)
    drv.click_text(["审计与质检"], exact=True)
    _wait_click(drv, ["运行审计"])
    time.sleep(1.0)
    drv.click_text(["色彩校准"], exact=True)
    _wait_click(drv, ["运行 Lab 校准"])
    time.sleep(1.0)
    drv.click_text(["云端训练"], exact=True)
    _wait_click(drv, ["刷新状态"])
    _wait_click(drv, ["规划"])
    _wait_click(drv, ["构建训练集"])
    time.sleep(0.5)
    drv.fill_input(['input[aria-label="选择会话"]'], session_name)
    seen_jobs = {as_str(as_map(j).get("id")) for j in as_list(drv.dispatch("job.list", {"limit": 10}))}
    _wait_click(drv, ["启动训练"])

    deadline = time.monotonic() + 900.0
    last_log = 0.0
    train_job_done = False
    sync_timeouts = 0
    while time.monotonic() < deadline:
        for raw_job in as_list(drv.dispatch("job.list", {"limit": 10})):
            job = as_map(raw_job)
            jid = as_str(job.get("id"))
            if not as_str(job.get("kind")).startswith("lora."):
                continue
            status = as_str(job.get("status"))
            if status == "awaitingApproval":
                drv.dispatch("job.approve", {"id": jid})
            elif status == "failed" and jid not in seen_jobs:
                raise CuaError(f"Training job {jid} failed for {name}: {job.get('error')}")
            elif status == "succeeded" and jid not in seen_jobs:
                train_job_done = True
        if not train_job_done:
            time.sleep(3.0)
            continue
        try:
            sync_out = as_map(drv.dispatch("lora.colab.sync", {"projectName": name, "sessionName": session_name}))
            sync_timeouts = 0
        except TimeoutError:
            sync_timeouts += 1
            if sync_timeouts > 3:
                raise
            print(f"[e2e] transient sync timeout ({sync_timeouts}/3) for {name}, retrying...", flush=True)
            time.sleep(10.0)
            continue
        running = bool(sync_out.get("trainRunning"))
        ec = sync_out.get("exitCode")
        ckpts = [as_str(c) for c in as_list(sync_out.get("remoteCheckpoints")) if as_str(c)]
        if time.monotonic() - last_log >= 15.0:
            tail = as_str(sync_out.get("tailLog")).splitlines()[-2:]
            print(f"[e2e] train {name} running={running} ec={ec} tail={tail!r}", flush=True)
            last_log = time.monotonic()
        if not running and ckpts and ec in {0, None}:
            if not as_str(sync_out.get("syncedCheckpoint")):
                sync_out = as_map(
                    drv.dispatch(
                        "lora.colab.sync",
                        {"projectName": name, "sessionName": session_name, "checkpoint": ckpts[-1]},
                    )
                )
                if not as_str(sync_out.get("syncedCheckpoint")):
                    raise CuaError(f"Checkpoint pull failed for {name}: {sync_out}")
            drv.shot(f"lora_{preset}_trained")
            return ckpts
        if not running and isinstance(ec, int) and not isinstance(ec, bool) and ec != 0:
            raise CuaError(f"Training {name} failed (exit={ec}): {sync_out.get('tailLog')}")
        time.sleep(6.0)
    raise CuaError(f"Training {name} timed out")


def run_live_lora_and_locon_suite(drv: DesktopDriver, session_name: str, all_shas: list[str]) -> None:
    """Exercise full LoRA (wai/eps) and LoCon (noobai/v_prediction) config, planning, and live GPU training."""
    samples = all_shas[:4] if len(all_shas) >= 4 else (all_shas * 2)[:4]
    drv.click_text(["Hub"])
    drv.click_text(["LoRA 工坊"])
    drv.wait_text("新建项目")
    lora_ckpts = _train_single_preset(
        drv,
        name="e2e_amiya_lora",
        preset="lora",
        base_model="waiIllustriousSDXL_v170.safetensors",
        pred_type="eps",
        trigger="amiya_e2e",
        steps=10,
        session_name=session_name,
        sample_shas=samples,
    )
    locon_ckpts = _train_single_preset(
        drv,
        name="e2e_vpred_locon",
        preset="locon",
        base_model="noobai-xl-vpred-v1.0.safetensors",
        pred_type="vpred",
        trigger="locon_e2e",
        steps=8,
        session_name=session_name,
        sample_shas=samples,
        conv_dim=8,
        conv_alpha=4,
    )
    drv.record("suite_live_lora_locon", {"loraCheckpoints": lora_ckpts, "loconCheckpoints": locon_ckpts})


def _parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--cdp-port", type=int, default=9335)
    parser.add_argument("--attach-port", type=int, default=None, help="Attach to an existing desktop_cua launch port")
    parser.add_argument("--data-dir", type=Path, default=None)
    parser.add_argument(
        "--keep-open", action="store_true", help="Leave desktop window running on exit for CUA debugging"
    )
    parser.add_argument("--images", nargs="+", required=True)
    parser.add_argument("--colab-session", default="comfy-l4")
    parser.add_argument("--run-live-gpu", action="store_true")
    parser.add_argument("--suites", default=None, help="Comma-separated: studio,vision,settings,colab_gen,lora")
    parser.add_argument("--vision-cache-dir", type=Path, default=None)
    parser.add_argument("--shots-dir", type=Path, default=None)
    parser.add_argument("--report", type=Path, default=None)
    return parser.parse_args(argv)


def _execute_suites(drv: DesktopDriver, args: argparse.Namespace, suites: set[str], data_dir: Path) -> str:
    build_stamp = drv.wait_desktop_ready()
    drv.record("desktop_boot", build_stamp)
    img_paths = [str(Path(p).resolve()) for p in args.images]
    if "studio" in suites:
        run_studio_suite(drv)
    shas = (
        run_vision_suite(drv, img_paths, data_dir=data_dir, cache_dir=args.vision_cache_dir)
        if "vision" in suites
        else import_test_assets(drv, img_paths)
    )
    if "settings" in suites:
        run_settings_and_agent_suite(drv)
    gen_shas: list[str] = []
    if "colab_gen" in suites:
        gen_shas = run_live_colab_generation_suite(drv, args.colab_session, shas)
    if "lora" in suites:
        run_live_lora_and_locon_suite(drv, args.colab_session, [*shas, *gen_shas])
    return build_stamp


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    default_suites = "studio,vision,settings,colab_gen,lora" if args.run_live_gpu else "studio,vision,settings"
    suites = {s.strip() for s in (args.suites or default_suites).split(",") if s.strip()}

    tmp_dir = (
        tempfile.TemporaryDirectory(prefix="cw-desktop-e2e-", ignore_cleanup_errors=True)
        if args.data_dir is None and args.attach_port is None
        else None
    )
    data_dir = args.data_dir or (Path(tmp_dir.name) / "data" if tmp_dir else Path("data"))
    proc = None
    cdp_port = int(args.attach_port or args.cdp_port)
    if args.attach_port is None:
        seed_vision_cache(args.vision_cache_dir, data_dir)
        proc = launch_desktop(args.binary, data_dir, data_dir.parent / "wv2", cdp_port)
    try:
        drv = connect_driver(cdp_port, shots_dir=args.shots_dir, timeout_sec=25.0, pid=proc.pid if proc else None)
        try:
            try:
                build_stamp = _execute_suites(drv, args, suites, data_dir)
            except CuaError:
                drv.shot("failure_state")
                raise
            errs = drv.uncaught_errors()
            summary: JsonMap = {"ok": not errs, "build": build_stamp, "errors": errs, "steps": drv.steps}
            if args.report is not None:
                args.report.parent.mkdir(parents=True, exist_ok=True)
                args.report.write_text(json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8")
            print(json.dumps({"ok": summary["ok"], "steps": len(drv.steps), "errors": errs}, ensure_ascii=False))
            return 0 if summary["ok"] else 1
        finally:
            drv.cdp.close()
    finally:
        if proc is not None and not args.keep_open:
            terminate_tree(proc)
        if tmp_dir is not None and not args.keep_open:
            tmp_dir.cleanup()


if __name__ == "__main__":
    raise SystemExit(main())
