use workbench_contracts::{
    AccessLevel, CharacterColorDto, ComputeReceipt, EffectiveAssetTags, MediaPolicy, Principal,
    VisionAnalysisResult, WatermarkCandidateDto, WatermarkRegionRect,
};

use crate::error::VisionError;
use crate::service::VisionService;
use crate::store_ops::{
    load_asset_tags, load_character_colors, load_nsfw_verdict, load_palettes, load_user_tags,
    load_watermark_candidates, load_watermark_regions,
};
use crate::tags::{build_analysis_result, build_effective_tags};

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

    /// Merge raw model `asset_tags` with `asset_user_tags` (`added` / `removed`),
    /// enrich with `DictionaryIndex`, and apply `&Principal` + `MediaPolicy` NSFW redaction.
    pub fn effective_tags(
        &self,
        principal: &Principal,
        sha256: &str,
    ) -> Result<EffectiveAssetTags, VisionError> {
        let (valid_sha, is_owner, media_policy) =
            self.authorize_asset(principal, sha256, AccessLevel::Read)?;
        let dictionary = self.read_dictionary()?;

        Ok(build_effective_tags(
            valid_sha,
            load_asset_tags(self.store(), valid_sha)?,
            load_user_tags(self.store(), valid_sha)?,
            load_nsfw_verdict(self.store(), valid_sha)?,
            &dictionary,
            is_owner,
            media_policy,
        ))
    }

    pub(crate) fn load_analysis_result(
        &self,
        valid_sha: &str,
        is_owner: bool,
        media_policy: MediaPolicy,
        used_cloud: bool,
        compute: ComputeReceipt,
    ) -> Result<VisionAnalysisResult, VisionError> {
        let dictionary = self.read_dictionary()?;
        Ok(build_analysis_result(
            valid_sha,
            load_asset_tags(self.store(), valid_sha)?,
            load_palettes(self.store(), valid_sha)?,
            load_character_colors(self.store(), valid_sha)?.unwrap_or_default(),
            load_watermark_candidates(self.store(), valid_sha)?,
            load_watermark_regions(self.store(), valid_sha)?,
            load_nsfw_verdict(self.store(), valid_sha)?,
            &dictionary,
            is_owner,
            media_policy,
            used_cloud,
            compute,
        ))
    }
}
