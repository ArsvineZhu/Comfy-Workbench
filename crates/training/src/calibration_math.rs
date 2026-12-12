const LAB_EPS: f64 = 216.0 / 24389.0;
const LAB_KAPPA: f64 = 24389.0 / 27.0;
const LAB_DELTA: f64 = 6.0 / 29.0;
const WHITE_D65: [f64; 3] = [0.950_470_0, 1.000_000_1, 1.088_830_0];

#[must_use]
pub fn srgb_to_linear(v: f64) -> f64 {
    let c = v.clamp(0.0, 1.0);
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

#[must_use]
pub fn linear_to_srgb(v: f64) -> f64 {
    let c = v.clamp(0.0, 1.0);
    if c <= 0.003_130_8 {
        c * 12.92
    } else {
        1.055 * c.max(1e-12).powf(1.0 / 2.4) - 0.055
    }
}

#[must_use]
pub fn srgb_u8_to_lab(red: u8, green: u8, blue: u8) -> [f32; 3] {
    let rl = srgb_to_linear(f64::from(red) / 255.0);
    let gl = srgb_to_linear(f64::from(green) / 255.0);
    let bl = srgb_to_linear(f64::from(blue) / 255.0);

    let cx = (0.412_456_4 * rl + 0.357_576_1 * gl + 0.180_437_5 * bl) / WHITE_D65[0];
    let cy = (0.212_672_9 * rl + 0.715_152_2 * gl + 0.072_175_0 * bl) / WHITE_D65[1];
    let cz = (0.019_333_9 * rl + 0.119_192_0 * gl + 0.950_304_1 * bl) / WHITE_D65[2];

    let transfer = |val: f64| {
        if val > LAB_EPS {
            val.cbrt()
        } else {
            (LAB_KAPPA * val + 16.0) / 116.0
        }
    };
    let fx = transfer(cx);
    let fy = transfer(cy);
    let fz = transfer(cz);
    [
        (116.0 * fy - 16.0) as f32,
        (500.0 * (fx - fy)) as f32,
        (200.0 * (fy - fz)) as f32,
    ]
}

#[must_use]
pub fn lab_to_linear_rgb(lab: [f64; 3]) -> [f64; 3] {
    let fy = (lab[0] + 16.0) / 116.0;
    let fx = lab[1] / 500.0 + fy;
    let fz = fy - lab[2] / 200.0;
    let inv = |v: f64| {
        if v > LAB_DELTA {
            v * v * v
        } else {
            (116.0 * v - 16.0) / LAB_KAPPA
        }
    };
    let x = inv(fx) * WHITE_D65[0];
    let y = inv(fy) * WHITE_D65[1];
    let z = inv(fz) * WHITE_D65[2];
    [
        3.240_454_836_021_408_7 * x - 1.537_138_850_102_575_1 * y - 0.498_531_546_868_481 * z,
        -0.969_266_389_875_653_8 * x + 1.876_010_928_842_491 * y + 0.041_556_082_346_673_545 * z,
        0.055_643_419_604_213_67 * x - 0.204_025_854_267_698_18 * y + 1.057_225_162_457_929 * z,
    ]
}

#[must_use]
pub fn lch_to_srgb_hex(luma: f64, chroma: f64, hue_deg: f64) -> String {
    let rad = hue_deg.to_radians();
    let (sin_h, cos_h) = rad.sin_cos();
    let probe = |scale: f64| {
        let c = chroma.max(0.0) * scale;
        lab_to_linear_rgb([luma, c * cos_h, c * sin_h])
    };
    let in_gamut = |rgb: [f64; 3]| rgb.iter().all(|&v| (-1e-6..=1.0 + 1e-6).contains(&v));
    let mut lin = probe(1.0);
    if !in_gamut(lin) {
        let mut lo = 0.0_f64;
        let mut hi = 1.0_f64;
        for _ in 0..20 {
            let mid = f64::midpoint(lo, hi);
            if in_gamut(probe(mid)) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        lin = probe(lo);
    }
    let r = (linear_to_srgb(lin[0]) * 255.0).round().clamp(0.0, 255.0) as u8;
    let g = (linear_to_srgb(lin[1]) * 255.0).round().clamp(0.0, 255.0) as u8;
    let b = (linear_to_srgb(lin[2]) * 255.0).round().clamp(0.0, 255.0) as u8;
    format!("#{r:02X}{g:02X}{b:02X}")
}

pub(crate) fn quantile_of(vals: &[f64], q: f64) -> f64 {
    if vals.is_empty() {
        return 0.0;
    }
    let mut sorted = vals.to_vec();
    sorted.sort_by(f64::total_cmp);
    quantile_sorted(&sorted, q)
}

pub(crate) fn quantile_sorted(sorted: &[f64], q: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    if sorted.len() == 1 {
        return sorted[0];
    }
    let pos = q.clamp(0.0, 1.0) * (sorted.len() - 1) as f64;
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    let frac = pos - lo as f64;
    sorted[lo] * (1.0 - frac) + sorted[hi] * frac
}

pub(crate) fn median_of(vals: &[f64]) -> f64 {
    quantile_of(vals, 0.5)
}

pub(crate) fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

pub(crate) fn round4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

fn smoothstep(v: f32) -> f32 {
    let t = v.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

fn box_blur_2d(channel: &[f32], w: usize, h: usize, radius: usize) -> Vec<f32> {
    if radius == 0 || w == 0 || h == 0 {
        return channel.to_vec();
    }
    let k = (2 * radius + 1) as f64;
    let mut horiz = vec![0.0_f64; w * h];
    let mut row_pref = vec![0.0_f64; w + 2 * radius + 1];
    for y in 0..h {
        let row = &channel[y * w..(y + 1) * w];
        row_pref[0] = 0.0;
        for px in 0..(w + 2 * radius) {
            let sx = px.saturating_sub(radius).min(w - 1);
            row_pref[px + 1] = row_pref[px] + f64::from(row[sx]);
        }
        for x in 0..w {
            horiz[y * w + x] = (row_pref[x + 2 * radius + 1] - row_pref[x]) / k;
        }
    }

    let mut out = vec![0.0_f32; w * h];
    let mut col_pref = vec![0.0_f64; h + 2 * radius + 1];
    for x in 0..w {
        col_pref[0] = 0.0;
        for py in 0..(h + 2 * radius) {
            let sy = py.saturating_sub(radius).min(h - 1);
            col_pref[py + 1] = col_pref[py] + horiz[sy * w + x];
        }
        for y in 0..h {
            out[y * w + x] = ((col_pref[y + 2 * radius + 1] - col_pref[y]) / k) as f32;
        }
    }
    out
}

fn estimate_ambient_cast(lab: &[[f32; 3]], width: usize, height: usize) -> (f64, f64, f64) {
    let bh = (height / 7).max(1);
    let bw = (width / 7).max(1);
    let mut border_l = Vec::new();
    let mut border_all_l = Vec::new();
    let mut cast_a = Vec::new();
    let mut cast_b = Vec::new();
    let mut frame_a = Vec::new();
    let mut frame_b = Vec::new();

    for py in 0..height {
        let on_y = py < bh || py >= height - bh;
        for px in 0..width {
            let is_border = on_y || px < bw || px >= width - bw;
            let [luma, ca, cb] = lab[py * width + px];
            let chroma = ca.hypot(cb);
            if is_border {
                border_all_l.push(f64::from(luma));
                if chroma <= 55.0 {
                    border_l.push(f64::from(luma));
                }
                if (4.0..=92.0).contains(&luma) && chroma <= 48.0 {
                    cast_a.push(f64::from(ca));
                    cast_b.push(f64::from(cb));
                }
            }
            if (4.0..=92.0).contains(&luma) && chroma <= 45.0 {
                frame_a.push(f64::from(ca));
                frame_b.push(f64::from(cb));
            }
        }
    }

    let bg_l50 = if border_l.len() >= 32 {
        median_of(&border_l)
    } else {
        median_of(&border_all_l)
    };
    if cast_a.len() >= 32 {
        (bg_l50, median_of(&cast_a), median_of(&cast_b))
    } else if frame_a.len() >= 16 {
        (bg_l50, median_of(&frame_a), median_of(&frame_b))
    } else {
        (bg_l50, 0.0, 0.0)
    }
}

pub(crate) fn estimate_skin_mask_lab(lab: &[[f32; 3]], w: usize, h: usize) -> Vec<f32> {
    let (bg_l50, amb_a, amb_b) = estimate_ambient_cast(lab, w, h);
    let dark_factor = ((48.0 - bg_l50) / 22.0).clamp(0.0, 1.0);
    let cool_factor =
        ((60.0 - bg_l50) / 14.0).clamp(0.0, 1.0) * ((-amb_b - 3.5) / 12.0).clamp(0.0, 1.0);
    let dim_cool = dark_factor.max(cool_factor);

    let shift_a = (0.55 * dim_cool * amb_a.min(0.0)).max(-12.0) as f32;
    let shift_b = (0.72 * dim_cool * amb_b.min(0.0)).max(-18.0) as f32;
    let luma_cut = (24.0 - 8.0 * dim_cool) as f32;

    lab.iter()
        .map(|&[l, a, b]| {
            let det_a = a - shift_a;
            let det_b = b - shift_b;
            let det_c = det_a.hypot(det_b);
            let det_h = det_b.atan2(det_a).to_degrees().rem_euclid(360.0);

            let warm_hue =
                smoothstep((det_h - 4.0) / 10.0) * (1.0 - smoothstep((det_h - 78.0) / 14.0));
            let chroma_gate =
                smoothstep((det_c - 2.5) / 5.0) * (1.0 - smoothstep((det_c - 48.0) / 12.0));
            let a_gate = smoothstep((det_a - 0.5) / 2.2);
            let warm_skin = warm_hue * chroma_gate * a_gate;

            let highlight_allow = smoothstep((l - 82.0) / 6.0)
                * (1.0 - smoothstep((-det_b - 0.8) / 2.0))
                * smoothstep(f32::midpoint(det_a, 0.5))
                * 0.85;
            let gate = warm_skin.max(highlight_allow);
            let luma_floor = smoothstep((l - luma_cut) / 12.0);
            let no_green = 1.0 - smoothstep((-det_a - 0.5) / 2.0);
            let no_cool_blue =
                1.0 - smoothstep((-det_b - 1.5) / 2.0) * (1.0 - smoothstep((det_a - 4.0) / 3.0));
            (gate * luma_floor * no_green * no_cool_blue).clamp(0.0, 1.0)
        })
        .collect()
}

pub(crate) fn estimate_halation_score(
    lab: &[[f32; 3]],
    skin_mask: &[f32],
    width: usize,
    height: usize,
) -> f64 {
    let sun_core: Vec<f32> = lab
        .iter()
        .map(|&[luma, _, _]| smoothstep((luma - 90.0) / 5.0))
        .collect();
    let core_frac =
        sun_core.iter().map(|&v| f64::from(v)).sum::<f64>() / sun_core.len().max(1) as f64;
    if core_frac < 0.004 {
        return 0.0;
    }
    let radius = (width.min(height) / 45).max(2);
    let halo = box_blur_2d(&sun_core, width, height, radius);
    let mut ring_warmth = Vec::new();
    for idx in 0..lab.len() {
        let [luma, ca, cb] = lab[idx];
        if halo[idx] > 0.08 && sun_core[idx] < 0.25 && luma > 30.0 && skin_mask[idx] < 0.35 {
            ring_warmth.push(0.7 * f64::from(ca) + 0.5 * f64::from(cb));
        }
    }
    if ring_warmth.len() < 24 {
        return round4((0.25 + core_frac * 0.8).min(0.65));
    }
    let warmth = median_of(&ring_warmth);
    round4(((warmth - 1.0) / 18.0 + core_frac * 0.35).clamp(0.0, 0.65))
}
