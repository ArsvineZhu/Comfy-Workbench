use workbench_contracts::{
    AccessLevel, CharacterColorDto, Principal, WatermarkCandidateDto, WatermarkRegionRect,
};

use crate::error::VisionError;
use crate::service::VisionService;
use crate::store_ops::{load_character_colors, load_watermark_candidates, load_watermark_regions};

impl VisionService {
    /// Returns cached character accent colors (if previously extracted) after enforcing asset access.
    pub fn get_cached_character_colors(
        &self,
        principal: &Principal,
        sha256: &str,
    ) -> Result<Option<Vec<CharacterColorDto>>, VisionError> {
        let (valid_sha, _, _) = self.authorize_asset(principal, sha256, AccessLevel::Read)?;
        load_character_colors(self.store(), valid_sha)
    }

    /// Returns persisted watermark mask rects and auto-detected candidates for an asset.
    pub fn get_watermarks(
        &self,
        principal: &Principal,
        sha256: &str,
    ) -> Result<(Vec<WatermarkRegionRect>, Vec<WatermarkCandidateDto>), VisionError> {
        let (valid_sha, _, _) = self.authorize_asset(principal, sha256, AccessLevel::Read)?;
        let rects = load_watermark_regions(self.store(), valid_sha)?;
        let candidates = load_watermark_candidates(self.store(), valid_sha)?;
        Ok((rects, candidates))
    }
}
