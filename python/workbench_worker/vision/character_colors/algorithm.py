from __future__ import annotations

import dataclasses
from pathlib import Path
from typing import cast

import cv2
import numpy as np
from numpy.typing import NDArray
from PIL import Image, UnidentifiedImageError

from . import accent_colors as ac
from . import palette_core as palette

BoolArray = NDArray[np.bool_]
FloatArray = NDArray[np.float64]
Uint8Array = NDArray[np.uint8]


def skin_candidates(rgb: Uint8Array, foreground: BoolArray) -> BoolArray:
    ycrcb = cast("Uint8Array", cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb))
    hsv = cast("Uint8Array", cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV))
    y = ycrcb[..., 0]
    cr = ycrcb[..., 1]
    cb = ycrcb[..., 2]
    return (y > 100) & (cr >= 136) & (cr <= 180) & (cb >= 92) & (cb <= 128) & (hsv[..., 1] >= 20) & foreground


def skin_mask(rgb: Uint8Array, foreground: BoolArray) -> BoolArray:
    if not bool(np.any(broad := skin_candidates(rgb, foreground))):
        return broad
    chroma: FloatArray = np.linalg.norm(palette.rgb_to_lab(rgb.reshape(-1, 3)).reshape(rgb.shape)[..., 1:], axis=2)
    y = cast("Uint8Array", cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb))[..., 0]
    min_seeds = max(50, int(foreground.sum() * 0.005))
    seeds = broad & (y > 150) & (chroma <= 25.0)
    if int(seeds.sum()) < min_seeds and int((seeds := broad & (chroma <= 25.0)).sum()) < min_seeds:
        return broad
    uncertain = broad & (chroma > max(30.0, float(np.percentile(chroma[seeds], 95)) + 8.0))
    core = broad & ~uncertain
    skin = broad.copy()
    cnt, labels, stats, _ = ac.connected_components_with_stats(uncertain.astype(np.uint8))
    min_area = max(30, int(foreground.size * 0.001))
    h = int(foreground.shape[0])
    w = int(foreground.shape[1])
    k3 = np.ones((3, 3), np.uint8)
    for lid in range(1, cnt):
        if int(stats[lid, cv2.CC_STAT_AREA]) < min_area:
            continue
        x, y0, bw, bh = (
            int(stats[lid, k]) for k in (cv2.CC_STAT_LEFT, cv2.CC_STAT_TOP, cv2.CC_STAT_WIDTH, cv2.CC_STAT_HEIGHT)
        )
        l0 = max(0, x - 1)
        t0 = max(0, y0 - 1)
        r0 = min(w, x + bw + 1)
        b0 = min(h, y0 + bh + 1)
        comp = cast("BoolArray", labels[t0:b0, l0:r0] == lid)
        bnd = (cast("Uint8Array", cv2.dilate(comp.astype(np.uint8), k3)) > 0) & ~comp
        if not (bool(bnd.any()) and float(np.mean(core[t0:b0, l0:r0][bnd])) >= 0.9):
            skin[t0:b0, l0:r0][comp] = False
    return skin


def automatic_mask(image: Image.Image) -> BoolArray:
    rgba = np.asarray(image.convert("RGBA"), dtype=np.uint8)
    rgb = rgba[..., :3].copy()
    h = int(rgba.shape[0])
    w = int(rgba.shape[1])
    if float(np.mean(rgba[..., 3] < 128)) > 0.01:
        return rgba[..., 3] > 127
    cut = np.zeros((h, w), np.uint8)
    mx = max(1, w // 20)
    my = max(1, h // 20)
    rect = (mx, my, w - 2 * mx, h - 2 * my)
    in_sz = max(0, rect[2]) * max(0, rect[3])
    colors = np.unique(rgb.reshape(-1, 3), axis=0)
    bdr = np.concatenate(
        [rgb[:my].reshape(-1, 3), rgb[-my:].reshape(-1, 3), rgb[:, :mx].reshape(-1, 3), rgb[:, -mx:].reshape(-1, 3)]
    )
    if in_sz < 5 or h * w - in_sz < 5 or (len(colors) < 5 and len(np.unique(bdr, axis=0)) == len(colors)):
        return np.ones((h, w), dtype=bool)
    cv2.setRNGSeed(0)
    try:
        cv2.grabCut(
            rgb, cut, rect, np.zeros((1, 65), np.float64), np.zeros((1, 65), np.float64), 5, cv2.GC_INIT_WITH_RECT
        )
    except cv2.error as err:
        raise ValueError("The image's subject could not be separated for color extraction.") from err
    fg = cast("BoolArray", (cut == cv2.GC_FGD) | (cut == cv2.GC_PR_FGD))
    if float(np.mean(fg)) < 0.01:
        cands: list[BoolArray] = []
        for seed in (1, 7, 23):
            retry = np.zeros((h, w), np.uint8)
            cv2.setRNGSeed(seed)
            try:
                cv2.grabCut(
                    rgb,
                    retry,
                    rect,
                    np.zeros((1, 65), np.float64),
                    np.zeros((1, 65), np.float64),
                    5,
                    cv2.GC_INIT_WITH_RECT,
                )
            except cv2.error:
                continue
            if (
                0.01
                <= float(np.mean(cand := cast("BoolArray", (retry == cv2.GC_FGD) | (retry == cv2.GC_PR_FGD))))
                <= 0.9
            ):
                cands.append(cand)
        best = cast("BoolArray | None", None)
        best_sz = 0
        for i, a in enumerate(cands):
            for b in cands[i + 1 :]:
                ov = a & b
                sz = int((a & b).sum())
                if (
                    sz / max(min(int(a.sum()), int(b.sum())), 1) >= 0.8
                    and sz / max(int((a | b).sum()), 1) >= 0.3
                    and sz > best_sz
                ):
                    best = ov
                    best_sz = sz
        if best is not None and best_sz >= fg.size * 0.01:
            fg = best
    return fg


def foreground_weights(image: Image.Image, foreground: BoolArray) -> FloatArray:
    rgba = np.asarray(image.convert("RGBA"), dtype=np.uint8)
    h = int(rgba.shape[0])
    w = int(rgba.shape[1])
    if float(np.mean(rgba[..., 3] < 128)) > 0.01 or float(np.mean(foreground)) < 0.01:
        reg = foreground
    else:
        rad = max(2, round(min(w, h) * 0.05))
        reg = (
            cast(
                "Uint8Array",
                cv2.dilate(
                    foreground.astype(np.uint8),
                    cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * rad + 1, 2 * rad + 1)),
                ),
            )
            > 0
        )
    reg = reg & (rgba[..., 3] > 127)
    return cast("FloatArray", np.where(foreground, 1.0, 0.35) * (reg & ~skin_mask(rgba[..., :3].copy(), reg)))


def select_colors(colors: list[ac.ColorCandidate], max_colors: int) -> list[ac.ColorCandidate]:
    if not colors:
        raise ValueError("No color candidate survived the foreground filter")
    top = colors[0].score
    chosen = list[ac.ColorCandidate]()
    chosen_lab = list[FloatArray]()
    chosen_src = list[ac.ColorCandidate]()
    for col in colors:
        if col.score < top * 0.65:
            break
        lab = ac.hex_to_lab(col.hex)
        if (dup := next((i for i, pv in enumerate(chosen_lab) if ac.same_color_family(lab, pv)), None)) is not None:
            if col.score >= 0.9 * chosen_src[dup].score and col.coverage > chosen_src[dup].coverage:
                chosen[dup] = ac.ColorCandidate(hex=col.hex)
                chosen_lab[dup] = lab
                chosen_src[dup] = col
        elif len(chosen) < max_colors:
            chosen.append(ac.ColorCandidate(hex=col.hex))
            chosen_lab.append(lab)
            chosen_src.append(col)
    if (
        max_colors < 2
        or len(chosen) >= max_colors
        or sum(float(np.linalg.norm(lb[1:])) >= 15.0 for lb in chosen_lab) > 1
    ):
        return chosen
    neut = [
        (c, lb)
        for c in colors
        if c.coverage >= 0.08
        and c.score >= 0.2 * top
        and float(np.linalg.norm((lb := ac.hex_to_lab(c.hex))[1:])) < 12.0
    ]
    dark = [e for e in neut if float(e[1][0]) < 45.0]
    light = [e for e in neut if float(e[1][0]) > 65.0]
    if not dark or not light:
        return chosen
    f1 = max(dark, key=lambda e: e[0].coverage)
    f2 = max(light, key=lambda e: e[0].coverage)
    if f1[0].coverage + f2[0].coverage < 0.35:
        return chosen
    res = list[ac.ColorCandidate]()
    labs = list[FloatArray]()
    for col, lb in sorted((f1, f2), key=lambda e: -e[0].coverage)[:max_colors]:
        res.append(ac.ColorCandidate(hex=col.hex))
        labs.append(lb)
    for it, lb in zip(chosen, chosen_lab, strict=True):
        if len(res) < max_colors and all(ac.lab_delta_e(lb, pv) >= 15.0 for pv in labs):
            res.append(it)
            labs.append(lb)
    return res


def extract(path: Path, *, max_colors: int, family_threshold: float, jnd: float) -> list[ac.ColorCandidate]:
    try:
        with Image.open(path) as src:
            data = palette.prepare_data(src, jnd=jnd)
            image = src.convert("RGBA")
    except UnidentifiedImageError as err:
        raise ValueError(f"Not a valid image file: {err}") from err
    src_metrics = palette.compute_color_metrics(data)
    h, w = data.image_shape
    image = image.resize((w, h), Image.Resampling.LANCZOS)
    pixels = np.asarray(image.convert("RGB"), dtype=np.uint8)
    rgba = np.asarray(image, dtype=np.uint8)
    fg = automatic_mask(image)
    weights = foreground_weights(image, fg)
    if not bool(np.any(fg & (weights > 0))):
        raise ValueError("Could not identify non-skin colors in the subject.")
    if int((valid := weights > 0).sum()) < 10:
        raise ValueError("The selected foreground contains too few usable pixels")
    pw = weights[valid]
    tw = float(weights[valid].sum())
    bins, inv = np.unique(data.coarse_binned[valid], axis=0, return_inverse=True)
    mass = cast("FloatArray", np.bincount(inv, weights=pw, minlength=len(bins)))
    rv = pixels[valid].astype(np.float64)
    sums = np.stack([np.bincount(inv, weights=rv[:, i] * pw, minlength=len(bins)) for i in range(3)], axis=1)
    metrics = dict[palette.BinKey, palette.ColorMetrics]()
    avg_rgb = dict[palette.BinKey, FloatArray]()
    for i, b in enumerate(bins):
        key: palette.BinKey = (int(b[0]), int(b[1]), int(b[2]))
        if float(mass[i]) >= 5.0 and key in src_metrics:
            metrics[key] = dataclasses.replace(src_metrics[key], coverage=float(mass[i] / tw))
            avg_rgb[key] = cast("FloatArray", sums[i] / mass[i])
    if not metrics:
        raise ValueError("No stable color candidates found in the selected foreground")
    groups = palette.cluster_into_families(metrics, family_threshold=family_threshold)
    opaque = float(np.mean(rgba[..., 3] < 128)) <= 0.01
    enc = palette.encode_bins(data.coarse_binned) if opaque else None
    bdr = np.zeros((h, w), dtype=bool)
    if opaque:
        bdr[[0, -1], :] = bdr[:, [0, -1]] = True
    img_ctr = np.average(
        np.array([m.lab for m in metrics.values()], np.float64),
        axis=0,
        weights=np.array([m.coverage for m in metrics.values()], np.float64),
    )
    colors: list[ac.ColorCandidate] = []
    for grp in groups:
        gw = np.array([metrics[k].coverage for k in grp], dtype=np.float64)
        if (cov := float(gw.sum())) < 0.001:
            continue
        labs = np.array([metrics[k].lab for k in grp], dtype=np.float64)
        ctr = np.average(labs, axis=0, weights=gw)
        rep = np.clip(np.rint(avg_rgb[grp[int(np.argmin(np.linalg.norm(labs - ctr, axis=1)))]]), 0, 255).astype(int)
        chr_v = float(np.linalg.norm(ctr[1:]))
        g_con = float(np.linalg.norm(ctr - img_ctr))
        con = float(np.average([metrics[k].local_contrast for k in grp], weights=gw))
        coh = float(np.average([metrics[k].coherence for k in grp], weights=gw))
        bg_pen = 1.0
        if (
            opaque
            and enc is not None
            and (fc := int((fp := np.isin(enc, np.array([palette.encode_bin_key(k) for k in grp], np.int64))).sum()))
            and fc / fp.size >= 0.12
            and float(np.mean(fp[bdr])) >= 0.35
            and float(np.sum(fp & fg)) / fc < 0.1
        ):
            bg_pen = 0.2
        sc = (
            (cov**0.25)
            * (0.35 + min(chr_v / 45.0, 1.2))
            * (0.6 + min(g_con / 40.0, 2.0))
            * (0.7 + 0.3 * coh)
            * (1.0 + min(con, 40.0) / 100.0)
            * bg_pen
        )
        colors.append(ac.ColorCandidate(f"#{int(rep[0]):02X}{int(rep[1]):02X}{int(rep[2]):02X}", sc, cov, chr_v, g_con))
    colors.sort(key=lambda c: -c.score)
    if not colors:
        raise ValueError("No color candidate survived the foreground filter")
    out_skin = skin_candidates(pixels, rgba[..., 3] > 127) if (opaque and float(np.mean(fg)) >= 0.01) else None
    return ac.augment_palette(
        colors, select_colors(colors, max_colors), ac.hue_candidates(image, weights, out_skin), max_colors
    )
