package vision

import (
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// ReadBatchTrainingMetadata loads effective tags, auto-tag confidence scores, confirmed watermark rectangles,
// and safety classifications for shas in chunked batch SQL queries with zero per-item query loops.
func (s *Service) ReadBatchTrainingMetadata(ctx context.Context, shas []string) (
	map[string][]string,
	map[string][]contract.AssetTagScore,
	map[string][]contract.WatermarkRect,
	map[string]contract.SafetyView,
	error,
) {
	tagsBySHA := make(map[string][]string, len(shas))
	autoScoresBySHA := make(map[string][]contract.AssetTagScore, len(shas))
	watermarksBySHA := make(map[string][]contract.WatermarkRect, len(shas))
	safetyBySHA := make(map[string]contract.SafetyView, len(shas))

	clean := make([]string, 0, len(shas))
	for _, raw := range shas {
		if sha := strings.ToLower(strings.TrimSpace(raw)); sha != "" {
			if _, seen := safetyBySHA[sha]; !seen {
				safetyBySHA[sha] = contract.SafetyView{Level: contract.SafetyUnknown, Blurred: true, Source: contract.SafetySourceNone}
				tagsBySHA[sha] = []string{}
				clean = append(clean, sha)
			}
		}
	}
	if len(clean) == 0 {
		return tagsBySHA, autoScoresBySHA, watermarksBySHA, safetyBySHA, nil
	}

	vocab, kwSHA := s.loadNSFWVocabulary()
	sig := s.thresholdSignatureWithHash(kwSHA)
	chunkSize := s.sqlInChunk()

	err := s.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		for start := 0; start < len(clean); start += chunkSize {
			chunk := clean[start:min(len(clean), start+chunkSize)]
			if err := s.readTrainingChunkQ(rctx, q, chunk, sig, vocab, tagsBySHA, autoScoresBySHA, watermarksBySHA, safetyBySHA); err != nil {
				return err
			}
		}
		return nil
	})
	return tagsBySHA, autoScoresBySHA, watermarksBySHA, safetyBySHA, err
}

func (s *Service) readTrainingChunkQ(
	ctx context.Context,
	q store.Querier,
	chunk []string,
	sig string,
	vocab nsfwVocabulary,
	tagsBySHA map[string][]string,
	autoScoresBySHA map[string][]contract.AssetTagScore,
	watermarksBySHA map[string][]contract.WatermarkRect,
	safetyBySHA map[string]contract.SafetyView,
) error {
	if err := s.evalSafetyChunkQ(ctx, q, chunk, sig, vocab, safetyBySHA); err != nil {
		return err
	}
	args := make([]any, len(chunk))
	for i, sha := range chunk {
		args[i] = sha
	}
	ph := sqlPlaceholders(len(chunk))

	wmRows, err := q.QueryContext(ctx, `SELECT sha256, confirmed_json FROM watermark_detections WHERE sha256 IN (`+ph+`)`, args...)
	if err != nil {
		return err
	}
	for wmRows.Next() {
		var sha, confRaw string
		if sErr := wmRows.Scan(&sha, &confRaw); sErr != nil {
			_ = wmRows.Close()
			return sErr
		}
		var rects []contract.WatermarkRect
		_ = json.Unmarshal([]byte(confRaw), &rects)
		if len(rects) > 0 {
			watermarksBySHA[sha] = rects
		}
	}
	if err := wmRows.Err(); err != nil {
		_ = wmRows.Close()
		return err
	}
	_ = wmRows.Close()

	visionAuto := make(map[string][]contract.AssetTagScore, len(chunk))
	vtRows, err := q.QueryContext(ctx, `SELECT sha256, category, tag, score FROM vision_tags WHERE sha256 IN (`+ph+`) ORDER BY sha256 ASC, score DESC, tag ASC`, args...)
	if err != nil {
		return err
	}
	for vtRows.Next() {
		var sha string
		var item contract.AssetTagScore
		if sErr := vtRows.Scan(&sha, &item.Category, &item.Tag, &item.Score); sErr != nil {
			_ = vtRows.Close()
			return sErr
		}
		visionAuto[sha] = append(visionAuto[sha], item)
	}
	if err := vtRows.Err(); err != nil {
		_ = vtRows.Close()
		return err
	}
	_ = vtRows.Close()

	assetAuto := make(map[string][]contract.AssetTagScore, len(chunk))
	userTags := make(map[string][]contract.AssetUserTag, len(chunk))
	atRows, atErr := q.QueryContext(ctx, `SELECT sha256, source, category, tag, score, state FROM asset_tags WHERE sha256 IN (`+ph+`)`, args...)
	if atErr != nil && !strings.Contains(atErr.Error(), "no such table: asset_tags") {
		return atErr
	}
	if atErr == nil {
		for atRows.Next() {
			var sha, src, cat, tag, state string
			var score float64
			if sErr := atRows.Scan(&sha, &src, &cat, &tag, &score, &state); sErr != nil {
				_ = atRows.Close()
				return sErr
			}
			switch {
			case src == "auto":
				assetAuto[sha] = append(assetAuto[sha], contract.AssetTagScore{Category: cat, Tag: tag, Score: score})
			case src == "user" && (state == "added" || state == "removed"):
				userTags[sha] = append(userTags[sha], contract.AssetUserTag{Tag: tag, State: state})
			}
		}
		if err := atRows.Err(); err != nil {
			_ = atRows.Close()
			return err
		}
		_ = atRows.Close()
	}

	for _, sha := range chunk {
		autoList := visionAuto[sha]
		if len(autoList) == 0 && len(assetAuto[sha]) > 0 {
			autoList = assetAuto[sha]
			slices.SortFunc(autoList, func(a, b contract.AssetTagScore) int {
				return cmp.Or(cmp.Compare(b.Score, a.Score), strings.Compare(a.Tag, b.Tag))
			})
		}
		if len(autoList) > 0 {
			autoScoresBySHA[sha] = autoList
		}
		tagsBySHA[sha] = mergeEffectiveVisionTags(autoList, userTags[sha])
	}
	return nil
}

// PurgeAssetArtifacts deletes vision SQLite rows across all 7 vision tables and removes derived mask/palette files on disk for shas.
func (s *Service) PurgeAssetArtifacts(ctx context.Context, shas []string) error {
	seen := make(map[string]bool, len(shas))
	clean := make([]string, 0, len(shas))
	for _, raw := range shas {
		if sha := strings.ToLower(strings.TrimSpace(raw)); sha != "" && !seen[sha] {
			seen[sha] = true
			clean = append(clean, sha)
		}
	}
	if len(clean) == 0 {
		return nil
	}
	if s.work != nil {
		chunkSize := s.sqlInChunk()
		tables := []string{
			"vision_tags",
			"vision_analyses",
			"media_nsfw_overrides",
			"media_nsfw_cache",
			"watermark_detections",
			"character_colors",
			"vision_queue",
		}
		if err := s.work.Change(ctx, func(c *work.Change) error {
			for start := 0; start < len(clean); start += chunkSize {
				chunk := clean[start:min(len(clean), start+chunkSize)]
				args := make([]any, len(chunk))
				for i, sha := range chunk {
					args[i] = sha
				}
				ph := sqlPlaceholders(len(chunk))
				for _, tbl := range tables {
					if _, err := c.Tx().ExecContext(ctx, `DELETE FROM `+tbl+` WHERE sha256 IN (`+ph+`)`, args...); err != nil {
						return err
					}
				}
			}
			return nil
		}); err != nil {
			return err
		}
	}
	if s.dataDir != "" {
		for _, sha := range clean {
			_ = os.Remove(filepath.Join(s.dataDir, "assets", "masks", sha+".png"))
			_ = os.Remove(filepath.Join(s.dataDir, "assets", "palettes", sha+".json"))
		}
	}
	return nil
}
