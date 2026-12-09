use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};

use image::DynamicImage;
use image::imageops::FilterType;
use serde::{Deserialize, Serialize};
use workbench_contracts::{AuditDuplicateCluster, AuditDuplicateMember};

use crate::audit::AuditInputItem;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageAuditRecord {
    pub sha256: String,
    pub rel_path: String,
    pub group_folder: String,
    pub excluded: bool,
    pub corrupt: bool,
    pub error: String,
    pub width: u32,
    pub height: u32,
    pub short_side: u32,
    pub long_side: u32,
    pub bucket: (u32, u32),
    pub dhash: u64,
}

/// Compute perceptual 64-bit horizontal difference hash (`dHash`) on a 9x8 Lanczos3 grayscale image.
#[must_use]
pub fn compute_dhash(img: &DynamicImage) -> u64 {
    let gray = img
        .grayscale()
        .resize_exact(9, 8, FilterType::Lanczos3)
        .to_luma8();
    let pixels = gray.as_raw();
    let mut bits: u64 = 0;
    let mut bit_index: u32 = 0;
    for y in 0..8_usize {
        let offset = y * 9;
        for x in 0..8_usize {
            if pixels[offset + x] > pixels[offset + x + 1] {
                bits |= 1_u64 << bit_index;
            }
            bit_index += 1;
        }
    }
    bits
}

#[must_use]
pub const fn hamming_distance(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

/// Assign optimal SDXL aspect-ratio bucket without upscaling when `no_upscale` is true.
#[must_use]
#[allow(clippy::cast_precision_loss)]
pub fn assign_sdxl_bucket(
    width: u32,
    height: u32,
    target_area: u64,
    min_reso: u32,
    max_reso: u32,
    step: u32,
    no_upscale: bool,
) -> (u32, u32) {
    if width == 0 || height == 0 || step == 0 {
        return (1024, 1024);
    }
    let target_ar = f64::from(width) / f64::from(height);
    let max_w = if no_upscale {
        ((width / step) * step).clamp(min_reso, max_reso)
    } else {
        max_reso
    };
    let max_h = if no_upscale {
        ((height / step) * step).clamp(min_reso, max_reso)
    } else {
        max_reso
    };
    let area_cap = if no_upscale {
        target_area.min(u64::from(width) * u64::from(height))
    } else {
        target_area
    };

    let mut best = (min_reso, min_reso);
    let mut best_err = f64::INFINITY;
    let mut best_area: u64 = 0;

    let mut bw = min_reso;
    while bw <= max_w {
        let mut bh = min_reso;
        while bh <= max_h {
            let area = u64::from(bw) * u64::from(bh);
            if area <= area_cap {
                let ar_err = ((f64::from(bw) / f64::from(bh)) - target_ar).abs();
                let rounded_err = (ar_err * 1_000_000.0).round() / 1_000_000.0;
                if rounded_err < best_err
                    || ((rounded_err - best_err).abs() < f64::EPSILON && area > best_area)
                {
                    best_err = rounded_err;
                    best_area = area;
                    best = (bw, bh);
                }
            }
            bh = bh.saturating_add(step);
        }
        bw = bw.saturating_add(step);
    }
    best
}

fn uf_find(parent: &mut [usize], mut x: usize) -> usize {
    while parent[x] != x {
        parent[x] = parent[parent[x]];
        x = parent[x];
    }
    x
}

#[must_use]
pub fn cluster_duplicates(
    records: &[ImageAuditRecord],
    max_distance: u32,
) -> Vec<AuditDuplicateCluster> {
    let eligible: Vec<&ImageAuditRecord> = records
        .iter()
        .filter(|rec| !rec.excluded && !rec.corrupt)
        .collect();
    let n = eligible.len();
    if n < 2 {
        return Vec::new();
    }

    let mut parent: Vec<usize> = (0..n).collect();
    let mut min_dist: BTreeMap<usize, u32> = BTreeMap::new();

    for (i, item_i) in eligible.iter().enumerate() {
        let hi = item_i.dhash;
        for (j, item_j) in eligible.iter().enumerate().skip(i + 1) {
            let dist = hamming_distance(hi, item_j.dhash);
            if dist <= max_distance {
                let ri = uf_find(&mut parent, i);
                let rj = uf_find(&mut parent, j);
                if ri != rj {
                    parent[rj] = ri;
                }
                min_dist
                    .entry(i)
                    .and_modify(|d| *d = (*d).min(dist))
                    .or_insert(dist);
                min_dist
                    .entry(j)
                    .and_modify(|d| *d = (*d).min(dist))
                    .or_insert(dist);
            }
        }
    }

    let mut groups: BTreeMap<usize, Vec<AuditDuplicateMember>> = BTreeMap::new();
    for (idx, rec) in eligible.iter().enumerate() {
        if let Some(&dist) = min_dist.get(&idx) {
            let root = uf_find(&mut parent, idx);
            groups.entry(root).or_default().push(AuditDuplicateMember {
                sha256: rec.sha256.clone(),
                rel_path: rec.rel_path.clone(),
                width: rec.width,
                height: rec.height,
                min_distance: dist,
            });
        }
    }

    let mut clusters: Vec<Vec<AuditDuplicateMember>> = groups
        .into_values()
        .filter(|members| members.len() >= 2)
        .collect();
    clusters.sort_by(|a, b| {
        b.len()
            .cmp(&a.len())
            .then_with(|| a[0].rel_path.cmp(&b[0].rel_path))
    });

    clusters
        .into_iter()
        .enumerate()
        .map(|(i, members)| AuditDuplicateCluster {
            index: u32::try_from(i + 1).unwrap_or(u32::MAX),
            members,
        })
        .collect()
}

pub(crate) fn format_item_rel_path(group_folder: &str, sha256: &str) -> String {
    let short_sha = &sha256[..12.min(sha256.len())];
    if group_folder.is_empty() {
        short_sha.to_owned()
    } else {
        format!("{group_folder}/{short_sha}")
    }
}

pub(crate) fn open_image_from_path(
    path: &std::path::Path,
) -> Result<DynamicImage, crate::error::TrainingError> {
    let reader = image::ImageReader::open(path)?.with_guessed_format()?;
    Ok(reader.decode()?)
}

fn inspect_one_item(item: &AuditInputItem) -> ImageAuditRecord {
    let rel_path = format_item_rel_path(&item.group_folder, &item.sha256);
    match open_image_from_path(&item.disk_path) {
        Ok(img) => {
            let width = img.width();
            let height = img.height();
            let dhash = if item.excluded {
                0
            } else {
                compute_dhash(&img)
            };
            let bucket = assign_sdxl_bucket(width, height, 1024 * 1024, 512, 1536, 64, true);
            ImageAuditRecord {
                sha256: item.sha256.clone(),
                rel_path,
                group_folder: item.group_folder.clone(),
                excluded: item.excluded,
                corrupt: false,
                error: String::new(),
                width,
                height,
                short_side: width.min(height),
                long_side: width.max(height),
                bucket,
                dhash,
            }
        }
        Err(err) => ImageAuditRecord {
            sha256: item.sha256.clone(),
            rel_path,
            group_folder: item.group_folder.clone(),
            excluded: item.excluded,
            corrupt: true,
            error: err.to_string(),
            width: 0,
            height: 0,
            short_side: 0,
            long_side: 0,
            bucket: (0, 0),
            dhash: 0,
        },
    }
}

#[must_use]
pub fn inspect_audit_items(items: &[AuditInputItem]) -> Vec<ImageAuditRecord> {
    if items.len() <= 1 {
        return items.iter().map(inspect_one_item).collect();
    }
    let worker_count = std::thread::available_parallelism()
        .map_or(4, std::num::NonZeroUsize::get)
        .clamp(1, 8)
        .min(items.len());
    let next_idx = AtomicUsize::new(0);
    let mut results: Vec<Option<ImageAuditRecord>> = vec![None; items.len()];

    std::thread::scope(|scope| {
        let mut handles = Vec::with_capacity(worker_count);
        let idx_ref = &next_idx;
        for _ in 0..worker_count {
            handles.push(scope.spawn(move || {
                let mut local = Vec::new();
                loop {
                    let i = idx_ref.fetch_add(1, Ordering::Relaxed);
                    if i >= items.len() {
                        break;
                    }
                    local.push((i, inspect_one_item(&items[i])));
                }
                local
            }));
        }
        for handle in handles {
            if let Ok(local) = handle.join() {
                for (i, rec) in local {
                    results[i] = Some(rec);
                }
            }
        }
    });

    results
        .into_iter()
        .enumerate()
        .map(|(i, opt)| opt.unwrap_or_else(|| inspect_one_item(&items[i])))
        .collect()
}
