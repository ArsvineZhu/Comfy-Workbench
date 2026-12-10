use workbench_assets::{AssetError, metadata};
use workbench_contracts::{
    AssetNsfwVerdict, AssetPalette, AssetTag, CharacterColorDto, VisionOklabResult,
    WatermarkCandidateDto, WatermarkRegionRect,
};
use workbench_platform::store::StudioStore;

use crate::error::VisionError;

pub fn ensure_asset_exists(store: &StudioStore, sha256: &str) -> Result<(), VisionError> {
    store.with_read(|conn| {
        metadata::ensure_asset_exists(conn, sha256).map_err(|err| match err {
            AssetError::NotFound(id) => VisionError::NotFound(id),
            other => VisionError::Asset(other),
        })
    })
}

pub fn upsert_asset_palette(
    store: &StudioStore,
    sha256: &str,
    palette: &VisionOklabResult,
) -> Result<AssetPalette, VisionError> {
    store.with_write(|tx| Ok(metadata::upsert_asset_palette_tx(tx, sha256, palette)?))
}

pub fn save_character_colors(
    store: &StudioStore,
    sha256: &str,
    colors: &[String],
) -> Result<Vec<CharacterColorDto>, VisionError> {
    store.with_write(|tx| {
        Ok::<_, VisionError>(metadata::save_character_colors_tx(tx, sha256, colors)?)
    })?;
    Ok(colors
        .iter()
        .map(|hex| CharacterColorDto {
            hex: hex.clone(),
            label: None,
        })
        .collect())
}

pub fn load_character_colors(
    store: &StudioStore,
    sha256: &str,
) -> Result<Option<Vec<CharacterColorDto>>, VisionError> {
    let hexes = store.with_read(|conn| {
        Ok::<_, VisionError>(metadata::fetch_character_colors_opt(conn, sha256)?)
    })?;
    Ok(hexes.map(|list| {
        list.into_iter()
            .map(|hex| CharacterColorDto { hex, label: None })
            .collect()
    }))
}

pub fn save_watermark_candidates(
    store: &StudioStore,
    sha256: &str,
    candidates: &[WatermarkCandidateDto],
) -> Result<(), VisionError> {
    store.with_write(|tx| {
        Ok(metadata::save_watermark_candidates_tx(
            tx, sha256, candidates,
        )?)
    })
}

pub fn dismiss_watermark_candidates(store: &StudioStore, sha256: &str) -> Result<(), VisionError> {
    store.with_write(|tx| Ok(metadata::dismiss_watermark_candidates_tx(tx, sha256)?))
}

pub fn save_watermark_regions(
    store: &StudioStore,
    sha256: &str,
    regions: &[WatermarkRegionRect],
) -> Result<(), VisionError> {
    store.with_write(|tx| Ok(metadata::save_watermark_regions_tx(tx, sha256, regions)?))
}

pub fn load_asset_tags(store: &StudioStore, sha256: &str) -> Result<Vec<AssetTag>, VisionError> {
    store.with_read(|conn| Ok(metadata::fetch_asset_tags(conn, sha256)?))
}

pub fn load_nsfw_verdict(
    store: &StudioStore,
    sha256: &str,
) -> Result<Option<AssetNsfwVerdict>, VisionError> {
    store.with_read(|conn| Ok(metadata::fetch_nsfw_verdict(conn, sha256)?))
}

const MAX_WATERMARK_REGIONS: usize = 32;

pub fn validate_watermark_regions(regions: &[WatermarkRegionRect]) -> Result<(), VisionError> {
    if regions.len() > MAX_WATERMARK_REGIONS {
        return Err(VisionError::InvalidInput(format!(
            "at most {MAX_WATERMARK_REGIONS} watermark regions are allowed"
        )));
    }
    for rect in regions {
        if !rect.x.is_finite()
            || !rect.y.is_finite()
            || !rect.w.is_finite()
            || !rect.h.is_finite()
            || rect.w <= 0.0
            || rect.h <= 0.0
        {
            return Err(VisionError::InvalidInput(
                "watermark region dimensions must be finite positive numbers".to_owned(),
            ));
        }
    }
    Ok(())
}
