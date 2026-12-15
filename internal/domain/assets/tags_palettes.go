package assets

import (
	"cmp"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"strings"
	"time"
)

var fallbackNSFWList = []string{
	"nude", "completely_nude", "naked", "topless", "bottomless", "nipples", "erect_nipples", "puffy_nipples",
	"pussy", "vaginal", "clitoris", "labia", "vulva", "pubic_hair", "penis", "erection", "testicles", "anus", "genitals",
	"no_panties", "no_underwear", "cum", "cumshot", "creampie", "bukkake", "orgasm", "futanari", "sex", "group_sex", "penetration",
	"fellatio", "cunnilingus", "paizuri", "handjob", "masturbation", "fingering", "ahegao", "spread_pussy", "uncensored", "censored",
	"mosaic_censoring", "hentai", "r-18", "r18", "nsfw", "rating:explicit", "rating:e", "rating:questionable", "rating:q", "rating:sensitive",
}

func (s *Service) isNSFWTag(tag string) bool {
	if s.vision != nil && s.vision.IsNSFWTag(tag) {
		return true
	}
	norm := normalizeAssetTag(tag)
	return norm != "" && slices.Contains(fallbackNSFWList, norm)
}

func requireAssetMetadataAccess(access auth.Access) error {
	if !access.IsOwner() && access.Images() == contract.ImgNone {
		return diag.WithSuggestion(
			diag.NewFault(contract.ErrGrantRequired, "image permission metadataOnly required to inspect asset metadata", nil),
			"images:metadataOnly",
			"workbench auth refresh --images metadataOnly",
			false,
		)
	}
	return nil
}

func (s *Service) filterTagsViewForAccess(access auth.Access, tv contract.AssetTagsView) contract.AssetTagsView {
	if access.IsOwner() || access.Images().Rank() >= contract.ImgAllImages.Rank() {
		return tv
	}
	auto := make([]contract.AssetTagScore, 0, len(tv.AutoTags))
	for _, at := range tv.AutoTags {
		if !s.isNSFWTag(at.Tag) && !strings.EqualFold(at.Category, "rating") {
			auto = append(auto, at)
		}
	}
	user := make([]contract.AssetUserTag, 0, len(tv.UserTags))
	for _, ut := range tv.UserTags {
		if !s.isNSFWTag(ut.Tag) {
			user = append(user, ut)
		}
	}
	eff := make([]string, 0, len(tv.EffectiveTags))
	for _, t := range tv.EffectiveTags {
		if !s.isNSFWTag(t) {
			eff = append(eff, t)
		}
	}
	return contract.AssetTagsView{
		SHA256:        tv.SHA256,
		AutoTags:      auto,
		UserTags:      user,
		EffectiveTags: eff,
	}
}

func normalizeAssetTag(raw string) string {
	return strings.Join(strings.Fields(strings.ToLower(strings.TrimSpace(raw))), "_")
}

func sortAutoTagScores(tags []contract.AssetTagScore) {
	slices.SortFunc(tags, func(a, b contract.AssetTagScore) int {
		return cmp.Or(cmp.Compare(b.Score, a.Score), strings.Compare(a.Tag, b.Tag))
	})
}

// ComputeEffectiveTags deterministically merges AutoTags filtered by removed UserTags plus added UserTags.
func ComputeEffectiveTags(autoTags []contract.AssetTagScore, userTags []contract.AssetUserTag) []string {
	removed := make(map[string]bool, len(userTags))
	var added []string
	for _, ut := range userTags {
		t := normalizeAssetTag(ut.Tag)
		if t == "" {
			continue
		}
		if ut.State == "removed" {
			removed[t] = true
		} else if ut.State == "added" && !slices.Contains(added, t) {
			added = append(added, t)
		}
	}
	slices.Sort(added)
	sortedAuto := slices.Clone(autoTags)
	sortAutoTagScores(sortedAuto)
	seen := make(map[string]bool, len(sortedAuto)+len(added))
	effective := make([]string, 0, len(sortedAuto)+len(added))
	for _, at := range sortedAuto {
		if t := normalizeAssetTag(at.Tag); t != "" && !removed[t] && !seen[t] {
			seen[t] = true
			effective = append(effective, t)
		}
	}
	for _, t := range added {
		if !removed[t] && !seen[t] {
			seen[t] = true
			effective = append(effective, t)
		}
	}
	return effective
}

func loadTagsQuery(ctx context.Context, q store.Querier, sha string) (contract.AssetTagsView, error) {
	autoTags := []contract.AssetTagScore{}
	userTags := []contract.AssetUserTag{}
	rows, qErr := q.QueryContext(ctx, `SELECT source, category, tag, score, state FROM asset_tags WHERE sha256 = ?`, sha)
	if qErr != nil {
		return contract.AssetTagsView{}, qErr
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var source string
		var category string
		var tag string
		var state string
		var score float64
		if sErr := rows.Scan(&source, &category, &tag, &score, &state); sErr != nil {
			return contract.AssetTagsView{}, sErr
		}
		if source == "auto" {
			autoTags = append(autoTags, contract.AssetTagScore{Category: category, Tag: tag, Score: score})
		} else if source == "user" && (state == "added" || state == "removed") {
			userTags = append(userTags, contract.AssetUserTag{Tag: tag, State: state})
		}
	}
	if err := rows.Err(); err != nil {
		return contract.AssetTagsView{}, err
	}
	sortAutoTagScores(autoTags)
	slices.SortFunc(userTags, func(a, b contract.AssetUserTag) int { return strings.Compare(a.Tag, b.Tag) })
	return contract.AssetTagsView{
		SHA256:        sha,
		AutoTags:      autoTags,
		UserTags:      userTags,
		EffectiveTags: ComputeEffectiveTags(autoTags, userTags),
	}, nil
}

// GetTags returns AutoTags, UserTags, and merged EffectiveTags for an asset.
func (s *Service) GetTags(ctx context.Context, sha string) (contract.AssetTagsView, error) {
	sha = strings.ToLower(strings.TrimSpace(sha))
	var out contract.AssetTagsView
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var exists int
		if err := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM assets WHERE sha256 = ?`, sha).Scan(&exists); err != nil {
			return err
		}
		if exists == 0 {
			return diag.NewFault(contract.ErrNotFound, "asset not found", map[string]any{"sha256": sha})
		}
		var qErr error
		out, qErr = loadTagsQuery(ctx, q, sha)
		return qErr
	})
	return out, err
}

func ensureAssetExistsTx(ctx context.Context, tx *sql.Tx, sha string) error {
	var exists int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM assets WHERE sha256 = ?`, sha).Scan(&exists); err != nil {
		return err
	}
	if exists == 0 {
		return diag.NewFault(contract.ErrNotFound, "asset not found", map[string]any{"sha256": sha})
	}
	return nil
}

// SaveAutoTags replaces machine-generated ('auto') tags for an asset without altering user tag overrides.
func (s *Service) SaveAutoTags(ctx context.Context, sha string, tags []contract.AssetTagScore) error {
	sha = strings.ToLower(strings.TrimSpace(sha))
	now := time.Now().UTC().Format(time.RFC3339Nano)
	return s.work.Change(ctx, func(c *work.Change) error {
		if err := ensureAssetExistsTx(ctx, c.Tx(), sha); err != nil {
			return err
		}
		if _, err := c.Tx().ExecContext(ctx, `DELETE FROM asset_tags WHERE sha256 = ? AND source = 'auto'`, sha); err != nil {
			return err
		}
		for _, item := range tags {
			if norm := normalizeAssetTag(item.Tag); norm != "" {
				if _, err := c.Tx().ExecContext(
					ctx,
					`INSERT INTO asset_tags (sha256, source, category, tag, score, state)
					 VALUES (?, 'auto', ?, ?, ?, 'auto')
					 ON CONFLICT(sha256, source, tag) DO UPDATE SET
					   category = excluded.category,
					   score = excluded.score`,
					sha, cmp.Or(strings.TrimSpace(item.Category), "general"), norm, item.Score,
				); err != nil {
					return err
				}
			}
		}
		return touchAndEmitAssetUpdated(ctx, c, sha, now)
	})
}

// UpdateUserTags applies user 'added', 'removed', and 'clear' tag overrides on a single asset.
func (s *Service) UpdateUserTags(ctx context.Context, sha string, add, remove, clearTags []string) (contract.AssetTagsView, error) {
	results, err := s.BatchUpdateUserTags(ctx, []string{sha}, add, remove, clearTags)
	if err != nil {
		return contract.AssetTagsView{}, err
	}
	return results[0], nil
}

// BatchUpdateUserTags applies user tag mutations atomically across multiple assets.
func (s *Service) BatchUpdateUserTags(ctx context.Context, shas, add, remove, clearTags []string) ([]contract.AssetTagsView, error) {
	var cleanSHAs []string
	for _, raw := range shas {
		if norm := strings.ToLower(strings.TrimSpace(raw)); norm != "" && !slices.Contains(cleanSHAs, norm) {
			cleanSHAs = append(cleanSHAs, norm)
		}
	}
	if len(cleanSHAs) == 0 {
		return nil, diag.NewFault(contract.ErrValidation, "at least one valid asset sha256 is required", nil)
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		for _, sha := range cleanSHAs {
			if err := ensureAssetExistsTx(ctx, c.Tx(), sha); err != nil {
				return err
			}
			for _, t := range clearTags {
				if norm := normalizeAssetTag(t); norm != "" {
					if _, err := c.Tx().ExecContext(ctx, `DELETE FROM asset_tags WHERE sha256 = ? AND source = 'user' AND tag = ?`, sha, norm); err != nil {
						return err
					}
				}
			}
			for _, op := range []struct {
				tags  []string
				state string
				score float64
			}{
				{remove, "removed", 0.0},
				{add, "added", 1.0},
			} {
				for _, t := range op.tags {
					if norm := normalizeAssetTag(t); norm != "" {
						if _, err := c.Tx().ExecContext(
							ctx,
							`INSERT INTO asset_tags (sha256, source, category, tag, score, state)
							 VALUES (?, 'user', 'user', ?, ?, ?)
							 ON CONFLICT(sha256, source, tag) DO UPDATE SET
							   state = excluded.state,
							   score = excluded.score`,
							sha, norm, op.score, op.state,
						); err != nil {
							return err
						}
					}
				}
			}
			if err := touchAndEmitAssetUpdated(ctx, c, sha, now); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return nil, err
	}
	out := make([]contract.AssetTagsView, len(cleanSHAs))
	for i, sha := range cleanSHAs {
		tv, err := s.GetTags(ctx, sha)
		if err != nil {
			return nil, err
		}
		out[i] = tv
	}
	return out, nil
}

// SavePalettes persists derived subject or full-image color palettes in asset_palettes.
func (s *Service) SavePalettes(ctx context.Context, sha string, palettes []contract.AssetPalette) error {
	sha = strings.ToLower(strings.TrimSpace(sha))
	return s.work.Change(ctx, func(c *work.Change) error {
		if err := ensureAssetExistsTx(ctx, c.Tx(), sha); err != nil {
			return err
		}
		for _, pal := range palettes {
			swBytes, err := json.Marshal(pal.Swatches)
			if err != nil {
				return err
			}
			isSubj := 0
			if pal.IsSubject {
				isSubj = 1
			}
			if _, execErr := c.Tx().ExecContext(
				ctx,
				`INSERT INTO asset_palettes (sha256, is_subject, coverage, average_hex, selected_average_hex, swatches_json)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(sha256, is_subject) DO UPDATE SET
				   coverage = excluded.coverage,
				   average_hex = excluded.average_hex,
				   selected_average_hex = excluded.selected_average_hex,
				   swatches_json = excluded.swatches_json`,
				sha, isSubj, pal.Coverage, pal.AverageHex, pal.SelectedAverageHex, string(swBytes),
			); execErr != nil {
				return execErr
			}
		}
		emitAssetEvent(c, sha, contract.EventResourceChanged{
			Resource: contract.ResourceRef{Kind: contract.ResAsset, ID: sha},
			Action:   "updated",
		})
		return nil
	})
}
