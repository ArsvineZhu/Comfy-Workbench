use workbench_assets::metadata;
use workbench_contracts::{
    AccessLevel, CharacterColorDto, ComputeReceipt, EffectiveAssetTags, MediaPolicy, Principal,
    VisionAnalysisResult, WatermarkCandidateDto, WatermarkRegionRect,
};

use crate::error::VisionError;
use crate::service::VisionService;
use crate::store_ops::load_character_colors;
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

    /// Returns persisted watermark mask rects and auto-detected candidates for an asset in one read.
    pub fn get_watermarks(
        &self,
        principal: &Principal,
        sha256: &str,
    ) -> Result<(Vec<WatermarkRegionRect>, Vec<WatermarkCandidateDto>), VisionError> {
        let (valid_sha, _, _) = self.authorize_asset(principal, sha256, AccessLevel::Read)?;
        self.store().with_read(|conn| {
            let rects = metadata::fetch_watermark_regions(conn, valid_sha)?;
            let candidates = metadata::fetch_watermark_candidates(conn, valid_sha)?;
            Ok((rects, candidates))
        })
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
        // Fetch all SQLite rows in ONE read BEFORE acquiring the DictionaryIndex RwLock.
        let (raw_tags, user_tags, nsfw) = self.store().with_read(|conn| {
            let raw_tags = metadata::fetch_asset_tags(conn, valid_sha)?;
            let user_tags: Vec<_> = metadata::fetch_user_tags(conn, valid_sha)?
                .into_iter()
                .map(|u| (u.tag, u.state))
                .collect();
            let nsfw = metadata::fetch_nsfw_verdict(conn, valid_sha)?;
            Ok::<_, VisionError>((raw_tags, user_tags, nsfw))
        })?;
        let dictionary = self.read_dictionary()?;

        Ok(build_effective_tags(
            valid_sha,
            raw_tags,
            user_tags,
            nsfw,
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
        // Fetch all vision tables atomically in ONE read BEFORE acquiring DictionaryIndex RwLock.
        let (raw_tags, palettes, colors, candidates, regions, nsfw) =
            self.store().with_read(|conn| {
                let raw_tags = metadata::fetch_asset_tags(conn, valid_sha)?;
                let palettes = metadata::fetch_palettes(conn, valid_sha)?;
                let colors: Vec<CharacterColorDto> =
                    metadata::fetch_character_colors(conn, valid_sha)?
                        .into_iter()
                        .map(|hex| CharacterColorDto { hex, label: None })
                        .collect();
                let candidates = metadata::fetch_watermark_candidates(conn, valid_sha)?;
                let regions = metadata::fetch_watermark_regions(conn, valid_sha)?;
                let nsfw = metadata::fetch_nsfw_verdict(conn, valid_sha)?;
                Ok::<_, VisionError>((raw_tags, palettes, colors, candidates, regions, nsfw))
            })?;
        let dictionary = self.read_dictionary()?;

        Ok(build_analysis_result(
            valid_sha,
            raw_tags,
            palettes,
            colors,
            candidates,
            regions,
            nsfw,
            &dictionary,
            is_owner,
            media_policy,
            used_cloud,
            compute,
        ))
    }
}
