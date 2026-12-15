package assets

import (
	"bytes"
	"cmp"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const selectAssetCols = `sha256, width, height, mime_type, size_bytes, origin_kind, source_name, prompt_meta_json, created_at, updated_at`

// PurgeOrphansOutput summarizes unreferenced blobs and cached thumbnails removed by PurgeOrphans.
type PurgeOrphansOutput struct {
	RemovedBlobs   int   `json:"removedBlobs"`
	RemovedThumbs  int   `json:"removedThumbs"`
	ReclaimedBytes int64 `json:"reclaimedBytes"`
}

// Service manages content-addressed media assets, PNG metadata, effective tags, studio media sync, and gated media streams.
type Service struct {
	db        *store.DB
	work      *work.Engine
	blobs     *store.Blobs
	cfg       *config.Handle
	safety    SafetyEvaluator
	vision    VisionEnricher
	dataDir   string
	comfyRoot string
}

// New initializes the assets domain service.
func New(db *store.DB, w *work.Engine, blobs *store.Blobs, cfg *config.Handle, safety SafetyEvaluator, opts Options) (*Service, error) {
	if blobs == nil && opts.DataDir != "" {
		var err error
		if blobs, err = store.NewBlobs(opts.DataDir); err != nil {
			return nil, err
		}
	}
	comfyRoot := opts.ComfyRoot
	if comfyRoot == "" && opts.DataDir != "" {
		comfyRoot = filepath.Join(opts.DataDir, "comfyui")
	}
	return &Service{
		db:        db,
		work:      w,
		blobs:     blobs,
		cfg:       cfg,
		safety:    safety,
		vision:    opts.Vision,
		dataDir:   opts.DataDir,
		comfyRoot: comfyRoot,
	}, nil
}

func defaultUnknownSafety() contract.SafetyView {
	return contract.SafetyView{Level: contract.SafetyUnknown, Blurred: true, Source: contract.SafetySourceNone}
}

func (s *Service) evaluateSafety(ctx context.Context, sha string) contract.SafetyView {
	if s.safety != nil {
		if sv, err := s.safety.EvaluateAssetSafety(ctx, sha); err == nil {
			return sv
		}
	}
	return defaultUnknownSafety()
}

func (s *Service) populateSummariesSafety(ctx context.Context, items []contract.AssetSummary) {
	for i := range items {
		items[i].BlobMissing = s.blobs == nil || !s.blobs.Exists(items[i].SHA256)
	}
	if s.safety == nil || len(items) == 0 {
		return
	}
	shas := make([]string, len(items))
	for i := range items {
		shas[i] = items[i].SHA256
	}
	if batch, err := s.safety.EvaluateAssetsSafety(ctx, shas); err == nil {
		for i := range items {
			if sv, ok := batch[items[i].SHA256]; ok {
				items[i].Safety = sv
			}
		}
	}
}

func emitAssetEvent(c *work.Change, sha string, ev contract.DomainEvent) {
	ref := contract.ResourceRef{Kind: contract.ResAsset, ID: sha}
	c.Emit(ev, []string{string(contract.AreaAssets)}, &ref, contract.SensMetadata)
}

func touchAndEmitAssetUpdated(ctx context.Context, c *work.Change, sha, now string) error {
	if _, err := c.Tx().ExecContext(ctx, `UPDATE assets SET updated_at = ? WHERE sha256 = ?`, now, sha); err != nil {
		return err
	}
	emitAssetEvent(c, sha, contract.EventResourceChanged{
		Resource: contract.ResourceRef{Kind: contract.ResAsset, ID: sha},
		Action:   "updated",
	})
	return nil
}

// IngestBytes stores raw image bytes in content-addressed Blobs, extracts dimensions & PNG metadata, and upserts the assets row.
func (s *Service) IngestBytes(ctx context.Context, data []byte, originKind, sourceName string) (contract.AssetDetail, error) {
	if s.blobs == nil || s.work == nil {
		return contract.AssetDetail{}, diag.NewFault(contract.ErrInternal, "assets store or work engine unavailable", nil)
	}
	meta, err := inspectImageBytes(data)
	if err != nil {
		return contract.AssetDetail{}, err
	}
	shaHex, sizeBytes, err := s.blobs.Put(bytes.NewReader(data))
	if err != nil {
		return contract.AssetDetail{}, err
	}
	metaBytes := []byte("{}")
	if len(meta.promptMeta) > 0 {
		if metaBytes, err = json.Marshal(meta.promptMeta); err != nil {
			return contract.AssetDetail{}, err
		}
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	origin := cmp.Or(strings.TrimSpace(originKind), "imported")
	if err := s.work.Change(ctx, func(c *work.Change) error {
		var existingCount int
		_ = c.Tx().QueryRowContext(ctx, `SELECT COUNT(*) FROM assets WHERE sha256 = ?`, shaHex).Scan(&existingCount)
		if _, execErr := c.Tx().ExecContext(
			ctx,
			`INSERT INTO assets (`+selectAssetCols+`)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(sha256) DO UPDATE SET
			   source_name = CASE WHEN assets.source_name = '' THEN excluded.source_name ELSE assets.source_name END,
			   prompt_meta_json = CASE WHEN assets.prompt_meta_json IN ('', '{}') THEN excluded.prompt_meta_json ELSE assets.prompt_meta_json END,
			   updated_at = excluded.updated_at`,
			shaHex, meta.width, meta.height, meta.mimeType, sizeBytes, origin, strings.TrimSpace(sourceName), string(metaBytes), now, now,
		); execErr != nil {
			return execErr
		}
		action := "created"
		if existingCount > 0 {
			action = "updated"
		}
		emitAssetEvent(c, shaHex, contract.EventResourceChanged{
			Resource: contract.ResourceRef{Kind: contract.ResAsset, ID: shaHex},
			Action:   action,
		})
		return nil
	}); err != nil {
		return contract.AssetDetail{}, err
	}
	if s.safety != nil {
		_ = s.safety.EnqueueSafetyScan(context.WithoutCancel(ctx), shaHex, "ingest")
	}
	return s.GetAsset(ctx, shaHex)
}

// IngestFile reads an image file from disk and ingests it into content-addressed storage.
func (s *Service) IngestFile(ctx context.Context, path, originKind string) (contract.AssetDetail, error) {
	if hasParentTraversal(path) {
		return contract.AssetDetail{}, diag.NewFault(contract.ErrValidation, "import path must not contain parent traversal segments", map[string]any{"path": path})
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return contract.AssetDetail{}, diag.Wrap(err, contract.ErrNotFound, "source image file not found", map[string]any{"path": path})
		}
		return contract.AssetDetail{}, err
	}
	return s.IngestBytes(ctx, raw, originKind, filepath.Base(path))
}

func (s *Service) scanSummaryRow(scanner interface{ Scan(dest ...any) error }) (contract.AssetSummary, string, error) {
	var sum contract.AssetSummary
	var sourceName string
	var promptMetaJSON string
	var createdRaw string
	var updatedRaw string
	if err := scanner.Scan(&sum.SHA256, &sum.Width, &sum.Height, &sum.MimeType, &sum.SizeBytes, &sum.OriginKind, &sourceName, &promptMetaJSON, &createdRaw, &updatedRaw); err != nil {
		return contract.AssetSummary{}, "", err
	}
	sum.Safety = defaultUnknownSafety()
	sum.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdRaw)
	sum.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
	return sum, promptMetaJSON, nil
}

// ListAssets lists ingested media assets ordered by creation timestamp descending.
func (s *Service) ListAssets(ctx context.Context, originKind, tag string, limit, offset int) ([]contract.AssetSummary, error) {
	if limit <= 0 {
		limit = 0x50
		if s.cfg != nil && s.cfg.Prefs().Ui.Gallery.PageSize > 0 {
			limit = s.cfg.Prefs().Ui.Gallery.PageSize
		}
	}
	offset = max(0, offset)
	normTag := normalizeAssetTag(tag)
	out := []contract.AssetSummary{}
	if err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		query := `SELECT ` + selectAssetCols + ` FROM assets`
		var clauses []string
		var args []any
		if strings.TrimSpace(originKind) != "" {
			clauses = append(clauses, `origin_kind = ?`)
			args = append(args, strings.TrimSpace(originKind))
		}
		if normTag != "" {
			clauses = append(clauses, `EXISTS (
				SELECT 1 FROM asset_tags t
				WHERE t.sha256 = assets.sha256
				  AND t.tag = ?
				  AND t.state IN ('auto', 'added')
				  AND NOT EXISTS (
				    SELECT 1 FROM asset_tags r
				    WHERE r.sha256 = assets.sha256
				      AND r.source = 'user'
				      AND r.tag = ?
				      AND r.state = 'removed'
				  )
			)`)
			args = append(args, normTag, normTag)
		}
		if len(clauses) > 0 {
			query += " WHERE " + strings.Join(clauses, " AND ")
		}
		rows, qErr := q.QueryContext(ctx, query+` ORDER BY created_at DESC, sha256 ASC LIMIT ? OFFSET ?`, append(args, limit, offset)...)
		if qErr != nil {
			return qErr
		}
		for rows.Next() {
			sum, _, sErr := s.scanSummaryRow(rows)
			if sErr != nil {
				_ = rows.Close()
				return sErr
			}
			out = append(out, sum)
		}
		rErr := rows.Err()
		_ = rows.Close()
		return rErr
	}); err != nil {
		return nil, err
	}
	s.populateSummariesSafety(ctx, out)
	return out, nil
}

// GetAsset retrieves full asset detail including prompt metadata, auto/user/effective tags, derived palettes, character colors, and watermarks.
func (s *Service) GetAsset(ctx context.Context, sha string) (contract.AssetDetail, error) {
	sha = strings.ToLower(strings.TrimSpace(sha))
	if !isValidSHA256Hex(sha) {
		return contract.AssetDetail{}, diag.NewFault(contract.ErrNotFound, "asset not found", map[string]any{"sha256": sha})
	}
	var sum contract.AssetSummary
	var promptMetaJSON string
	var tagsView contract.AssetTagsView
	palettes := []contract.AssetPalette{}
	if err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var sErr error
		sum, promptMetaJSON, sErr = s.scanSummaryRow(q.QueryRowContext(ctx, `SELECT `+selectAssetCols+` FROM assets WHERE sha256 = ?`, sha))
		if errors.Is(sErr, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, "asset not found", map[string]any{"sha256": sha})
		}
		if sErr != nil {
			return sErr
		}
		if tagsView, sErr = loadTagsQuery(ctx, q, sha); sErr != nil {
			return sErr
		}
		pRows, pErr := q.QueryContext(ctx, `SELECT is_subject, coverage, average_hex, selected_average_hex, swatches_json FROM asset_palettes WHERE sha256 = ? ORDER BY is_subject ASC`, sha)
		if pErr != nil {
			return pErr
		}
		defer func() { _ = pRows.Close() }()
		for pRows.Next() {
			var pal contract.AssetPalette
			var isSubj int
			var swatchesJSON string
			if err := pRows.Scan(&isSubj, &pal.Coverage, &pal.AverageHex, &pal.SelectedAverageHex, &swatchesJSON); err != nil {
				return err
			}
			pal.IsSubject = isSubj != 0
			if swatchesJSON != "" {
				_ = json.Unmarshal([]byte(swatchesJSON), &pal.Swatches)
			}
			if pal.Swatches == nil {
				pal.Swatches = []contract.PaletteSwatch{}
			}
			palettes = append(palettes, pal)
		}
		return pRows.Err()
	}); err != nil {
		return contract.AssetDetail{}, err
	}
	sum.BlobMissing = s.blobs == nil || !s.blobs.Exists(sum.SHA256)
	sum.Safety = s.evaluateSafety(ctx, sum.SHA256)
	var promptMeta map[string]any
	if promptMetaJSON != "" && promptMetaJSON != "{}" {
		_ = json.Unmarshal([]byte(promptMetaJSON), &promptMeta)
	}
	_, maskStatErr := os.Stat(s.maskPath(sha))
	hasMask := maskStatErr == nil
	colors := []contract.CharacterColor{}
	watermarks := []contract.WatermarkRect{}
	candidates := []contract.WatermarkRect{}
	if s.vision != nil {
		if vc, wm, cand, vMask, vErr := s.vision.ReadAssetVisionMetadata(ctx, sha); vErr == nil {
			if len(vc) > 0 {
				colors = vc
			}
			if len(wm) > 0 {
				watermarks = wm
			}
			if len(cand) > 0 {
				candidates = cand
			}
			hasMask = hasMask || vMask
		}
	}
	return contract.AssetDetail{
		Summary:         sum,
		AutoTags:        tagsView.AutoTags,
		UserTags:        tagsView.UserTags,
		EffectiveTags:   tagsView.EffectiveTags,
		Palettes:        palettes,
		CharacterColors: colors,
		Watermarks:      watermarks,
		Candidates:      candidates,
		HasMask:         hasMask,
		PromptMeta:      promptMeta,
	}, nil
}

func (s *Service) getAssetForAccess(ctx context.Context, access auth.Access, sha string) (contract.AssetDetail, error) {
	if err := requireAssetMetadataAccess(access); err != nil {
		return contract.AssetDetail{}, err
	}
	det, err := s.GetAsset(ctx, sha)
	if err != nil {
		return contract.AssetDetail{}, err
	}
	if !access.IsOwner() && access.Images().Rank() < contract.ImgAllImages.Rank() {
		filtered := s.filterTagsViewForAccess(access, contract.AssetTagsView{
			SHA256:        det.Summary.SHA256,
			AutoTags:      det.AutoTags,
			UserTags:      det.UserTags,
			EffectiveTags: det.EffectiveTags,
		})
		det.AutoTags = filtered.AutoTags
		det.UserTags = filtered.UserTags
		det.EffectiveTags = filtered.EffectiveTags
		if access.Images() == contract.ImgMetadataOnly || det.Summary.Safety.Level != contract.SafetySafe || det.Summary.Safety.Blurred {
			det.PromptMeta = nil
		}
	}
	return det, nil
}

// DeleteAsset deletes an asset record and optionally removes its underlying blob and thumbnail.
func (s *Service) DeleteAsset(ctx context.Context, sha string, deleteBlob bool) error {
	sha = strings.ToLower(strings.TrimSpace(sha))
	if !isValidSHA256Hex(sha) {
		return diag.NewFault(contract.ErrNotFound, "asset not found", map[string]any{"sha256": sha})
	}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		res, execErr := c.Tx().ExecContext(ctx, `DELETE FROM assets WHERE sha256 = ?`, sha)
		if execErr != nil {
			return execErr
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return diag.NewFault(contract.ErrNotFound, "asset not found", map[string]any{"sha256": sha})
		}
		emitAssetEvent(c, sha, contract.EventResourceDeleted{
			Resource: contract.ResourceRef{Kind: contract.ResAsset, ID: sha},
		})
		return nil
	}); err != nil {
		return err
	}
	if deleteBlob && s.blobs != nil {
		_ = s.blobs.Delete(sha)
	}
	_ = os.Remove(s.thumbCachePath(sha))
	return nil
}

// PurgeOrphans removes any blobs and cached thumbnails that have no referencing row in the assets table.
func (s *Service) PurgeOrphans(ctx context.Context) (PurgeOrphansOutput, error) {
	referenced := make(map[string]bool)
	if err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		rows, qErr := q.QueryContext(ctx, `SELECT sha256 FROM assets`)
		if qErr != nil {
			return qErr
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var sha string
			if sErr := rows.Scan(&sha); sErr != nil {
				return sErr
			}
			referenced[sha] = true
		}
		return rows.Err()
	}); err != nil {
		return PurgeOrphansOutput{}, err
	}
	var report PurgeOrphansOutput
	if s.blobs != nil {
		allSHAs, lErr := s.blobs.ListSHAs()
		if lErr != nil {
			return PurgeOrphansOutput{}, lErr
		}
		for _, sha := range allSHAs {
			if !referenced[sha] {
				if p, pErr := s.blobs.Path(sha); pErr == nil {
					if st, stErr := os.Stat(p); stErr == nil {
						report.ReclaimedBytes += st.Size()
					}
				}
				if s.blobs.Delete(sha) == nil {
					report.RemovedBlobs++
				}
			}
		}
	}
	thumbsDir := filepath.Join(s.dataDir, "cache", "thumbs")
	entries, _ := os.ReadDir(thumbsDir)
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".png") && !referenced[strings.TrimSuffix(e.Name(), ".png")] {
			if info, iErr := e.Info(); iErr == nil {
				report.ReclaimedBytes += info.Size()
			}
			if os.Remove(filepath.Join(thumbsDir, e.Name())) == nil {
				report.RemovedThumbs++
			}
		}
	}
	return report, nil
}
