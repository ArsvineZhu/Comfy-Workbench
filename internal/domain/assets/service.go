// repo-kit: allow length reason="cohesive assets domain service"
package assets

import (
	"bytes"
	"cmp"
	"compress/zlib"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	// Register standard JPEG format decoder for image.Decode and image.DecodeConfig.
	_ "image/jpeg"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
)

const assetsDDL = `
CREATE TABLE assets (
    sha256 TEXT PRIMARY KEY, width INTEGER NOT NULL, height INTEGER NOT NULL, mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL, origin_kind TEXT NOT NULL, source_name TEXT NOT NULL,
    prompt_meta_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_assets_created_at ON assets (created_at DESC);
CREATE INDEX idx_assets_origin_kind ON assets (origin_kind);
CREATE TABLE asset_tags (
    sha256 TEXT NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK (source IN ('auto', 'user')),
    category TEXT NOT NULL, tag TEXT NOT NULL, score REAL NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('auto', 'added', 'removed')),
    PRIMARY KEY (sha256, source, tag)
);
CREATE INDEX idx_asset_tags_tag ON asset_tags (tag);
CREATE TABLE asset_palettes (
    sha256 TEXT NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    is_subject INTEGER NOT NULL, coverage REAL NOT NULL, average_hex TEXT NOT NULL,
    selected_average_hex TEXT NOT NULL, swatches_json TEXT NOT NULL,
    PRIMARY KEY (sha256, is_subject)
);`

const (
	mediaOriginal   contract.MediaVariant = "original"
	selectAssetCols string                = `sha256, width, height, mime_type, size_bytes, origin_kind, source_name, prompt_meta_json, created_at, updated_at`
)

var (
	imageFileExts    = []string{".png", ".jpg", ".jpeg", ".webp"}
	fallbackNSFWList = []string{
		"nude", "completely_nude", "naked", "topless", "bottomless", "nipples", "erect_nipples", "puffy_nipples",
		"pussy", "vaginal", "clitoris", "labia", "vulva", "pubic_hair", "penis", "erection", "testicles", "anus", "genitals",
		"no_panties", "no_underwear", "cum", "cumshot", "creampie", "bukkake", "orgasm", "futanari", "sex", "group_sex", "penetration",
		"fellatio", "cunnilingus", "paizuri", "handjob", "masturbation", "fingering", "ahegao", "spread_pussy", "uncensored", "censored",
		"mosaic_censoring", "hentai", "r-18", "r18", "nsfw", "rating:explicit", "rating:e", "rating:questionable", "rating:q", "rating:sensitive",
	}
)

// SafetyEvaluator provides narrow cross-domain content safety evaluation without sibling imports.
type SafetyEvaluator interface {
	EvaluateAssetSafety(ctx context.Context, sha256 string) (contract.SafetyView, error)
	EvaluateAssetsSafety(ctx context.Context, shas []string) (map[string]contract.SafetyView, error)
	MediaPolicyBlocked(ctx context.Context, sha256 string) (bool, contract.SafetyView, error)
}

// VisionEnricher reads derived vision watermarks, character colors, subject masks, and NSFW tag classifications without sibling imports.
type VisionEnricher interface {
	ReadAssetVisionMetadata(ctx context.Context, sha256 string) (colors []contract.CharacterColor, confirmed, candidates []contract.WatermarkRect, hasMask bool, err error)
	IsNSFWTag(tag string) bool
}

// Options configures paths and optional vision enrichment for the content-addressed assets domain service.
type Options struct {
	DataDir, ComfyRoot string
	Vision             VisionEnricher
}

// Schema returns the relational DDL fragment owned by the assets domain.
func Schema() store.Fragment {
	return store.Fragment{Owner: "assets", DDL: assetsDDL, Tables: map[string]store.DataClass{"assets": store.ClassUser, "asset_tags": store.ClassUser, "asset_palettes": store.ClassDerived}}
}

// Service manages content-addressed media assets, PNG metadata, effective tags, studio media sync, and gated media streams.
type Service struct {
	db                 *store.DB
	work               *work.Engine
	blobs              *store.Blobs
	cfg                *config.Handle
	safety             SafetyEvaluator
	vision             VisionEnricher
	dataDir, comfyRoot string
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
	return &Service{db: db, work: w, blobs: blobs, cfg: cfg, safety: safety, vision: opts.Vision, dataDir: opts.DataDir, comfyRoot: comfyRoot}, nil
}

// Schema returns the relational DDL fragment owned by this service.
func (s *Service) Schema() store.Fragment { return Schema() }

func isValidSHA256Hex(sha string) bool {
	if len(sha) != (1 << 6) {
		return false
	}
	for i := range len(sha) {
		ch := sha[i]
		if (ch < '0' || ch > '9') && (ch < 'a' || ch > 'f') {
			return false
		}
	}
	return true
}

func hasParentTraversal(raw string) bool {
	for _, seg := range strings.FieldsFunc(filepath.ToSlash(raw), func(r rune) bool { return r == '/' }) {
		if seg == ".." {
			return true
		}
	}
	return false
}

func isWithinResolvedRoot(root, candidate string) bool {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return false
	}
	if realR, rErr := filepath.EvalSymlinks(absRoot); rErr == nil {
		absRoot = realR
	}
	absCand, err := filepath.Abs(candidate)
	if err != nil {
		return false
	}
	realCand, err := filepath.EvalSymlinks(absCand)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(absRoot, realCand)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func (s *Service) isNSFWTag(tag string) bool {
	if s.vision != nil && s.vision.IsNSFWTag(tag) {
		return true
	}
	norm := normalizeAssetTag(tag)
	return norm != "" && slices.Contains(fallbackNSFWList, norm)
}

// BlobPath resolves the physical content-addressed path of an asset blob.
func (s *Service) BlobPath(sha string) (string, error) {
	if s.blobs == nil {
		return "", diag.NewFault(contract.ErrDataDirUnusable, "blob store not configured", nil)
	}
	clean := strings.ToLower(strings.TrimSpace(sha))
	if !isValidSHA256Hex(clean) {
		return "", diag.NewFault(contract.ErrValidation, "invalid asset sha256", map[string]any{"sha256": sha})
	}
	return s.blobs.Path(clean)
}
func (s *Service) thumbCachePath(sha string) string {
	return filepath.Join(s.dataDir, "cache", "thumbs", sha+".png")
}
func (s *Service) maskPath(sha string) string {
	return filepath.Join(s.dataDir, "assets", "masks", sha+".png")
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
	emitAssetEvent(c, sha, contract.EventResourceChanged{Resource: contract.ResourceRef{Kind: contract.ResAsset, ID: sha}, Action: "updated"})
	return nil
}
func walkFilesByExt(root string, exts []string) []string {
	var found []string
	if st, err := os.Stat(root); err == nil && st.IsDir() {
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, wErr error) error {
			if wErr == nil && !d.IsDir() && slices.Contains(exts, strings.ToLower(filepath.Ext(d.Name()))) && isWithinResolvedRoot(root, p) {
				found = append(found, p)
			}
			return nil
		})
	}
	return found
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
	now, origin := time.Now().UTC().Format(time.RFC3339Nano), cmp.Or(strings.TrimSpace(originKind), "imported")
	if err := s.work.Change(ctx, func(c *work.Change) error {
		var existingCount int
		_ = c.Tx().QueryRowContext(ctx, `SELECT COUNT(*) FROM assets WHERE sha256 = ?`, shaHex).Scan(&existingCount)
		if _, execErr := c.Tx().ExecContext(ctx, `INSERT INTO assets (`+selectAssetCols+`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(sha256) DO UPDATE SET source_name = CASE WHEN assets.source_name = '' THEN excluded.source_name ELSE assets.source_name END, prompt_meta_json = CASE WHEN assets.prompt_meta_json IN ('', '{}') THEN excluded.prompt_meta_json ELSE assets.prompt_meta_json END, updated_at = excluded.updated_at`,
			shaHex, meta.width, meta.height, meta.mimeType, sizeBytes, origin, strings.TrimSpace(sourceName), string(metaBytes), now, now); execErr != nil {
			return execErr
		}
		action := "created"
		if existingCount > 0 {
			action = "updated"
		}
		emitAssetEvent(c, shaHex, contract.EventResourceChanged{Resource: contract.ResourceRef{Kind: contract.ResAsset, ID: shaHex}, Action: action})
		return nil
	}); err != nil {
		return contract.AssetDetail{}, err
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
	var sourceName, promptMetaJSON, createdRaw, updatedRaw string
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
	offset, normTag := max(0, offset), normalizeAssetTag(tag)
	out := []contract.AssetSummary{}
	if err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		query := `SELECT ` + selectAssetCols + ` FROM assets`
		var clauses []string
		var args []any
		if strings.TrimSpace(originKind) != "" {
			clauses, args = append(clauses, `origin_kind = ?`), append(args, strings.TrimSpace(originKind))
		}
		if normTag != "" {
			clauses = append(clauses, `EXISTS (SELECT 1 FROM asset_tags t WHERE t.sha256 = assets.sha256 AND t.tag = ? AND t.state IN ('auto', 'added') AND NOT EXISTS (SELECT 1 FROM asset_tags r WHERE r.sha256 = assets.sha256 AND r.source = 'user' AND r.tag = ? AND r.state = 'removed'))`)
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
		Summary: sum, AutoTags: tagsView.AutoTags, UserTags: tagsView.UserTags, EffectiveTags: tagsView.EffectiveTags,
		Palettes: palettes, CharacterColors: colors, Watermarks: watermarks,
		Candidates: candidates, HasMask: hasMask, PromptMeta: promptMeta,
	}, nil
}

func requireAssetMetadataAccess(access auth.Access) error {
	if !access.IsOwner() && access.Images() == contract.ImgNone {
		return diag.WithSuggestion(
			diag.NewFault(contract.ErrGrantRequired, "image permission metadataOnly required to inspect asset metadata", nil),
			"images:metadataOnly", "workbench auth refresh --images metadataOnly", false,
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
	return contract.AssetTagsView{SHA256: tv.SHA256, AutoTags: auto, UserTags: user, EffectiveTags: eff}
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
			SHA256: det.Summary.SHA256, AutoTags: det.AutoTags, UserTags: det.UserTags, EffectiveTags: det.EffectiveTags,
		})
		det.AutoTags, det.UserTags, det.EffectiveTags = filtered.AutoTags, filtered.UserTags, filtered.EffectiveTags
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
		emitAssetEvent(c, sha, contract.EventResourceDeleted{Resource: contract.ResourceRef{Kind: contract.ResAsset, ID: sha}})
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

// PurgeOrphansOutput summarizes unreferenced blobs and cached thumbnails removed by PurgeOrphans.
type PurgeOrphansOutput struct {
	RemovedBlobs   int   `json:"removedBlobs"`
	RemovedThumbs  int   `json:"removedThumbs"`
	ReclaimedBytes int64 `json:"reclaimedBytes"`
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
			if _, execErr := c.Tx().ExecContext(ctx, `INSERT INTO asset_palettes (sha256, is_subject, coverage, average_hex, selected_average_hex, swatches_json) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(sha256, is_subject) DO UPDATE SET coverage = excluded.coverage, average_hex = excluded.average_hex, selected_average_hex = excluded.selected_average_hex, swatches_json = excluded.swatches_json`,
				sha, isSubj, pal.Coverage, pal.AverageHex, pal.SelectedAverageHex, string(swBytes)); execErr != nil {
				return execErr
			}
		}
		emitAssetEvent(c, sha, contract.EventResourceChanged{Resource: contract.ResourceRef{Kind: contract.ResAsset, ID: sha}, Action: "updated"})
		return nil
	})
}
func (s *Service) readMediaStream(ctx context.Context, variant contract.MediaVariant, sha string) (*catalog.MediaStream, error) {
	sha = strings.ToLower(strings.TrimSpace(sha))
	if !isValidSHA256Hex(sha) {
		return nil, diag.NewFault(contract.ErrNotFound, "asset not found", map[string]any{"sha256": sha})
	}
	var mimeType string
	if err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		sErr := q.QueryRowContext(ctx, `SELECT mime_type FROM assets WHERE sha256 = ?`, sha).Scan(&mimeType)
		if errors.Is(sErr, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, "asset not found", map[string]any{"sha256": sha})
		}
		return sErr
	}); err != nil {
		return nil, err
	}
	if s.blobs == nil || !s.blobs.Exists(sha) {
		return nil, diag.NewFault(contract.ErrNotFound, "asset blob missing on disk", map[string]any{"sha256": sha})
	}
	sens := contract.SensSensitiveImage
	if s.safety != nil {
		blocked, sv, sErr := s.safety.MediaPolicyBlocked(ctx, sha)
		if sErr != nil {
			return nil, diag.Wrap(sErr, contract.ErrForbidden, "content safety policy check failed", map[string]any{"sha256": sha})
		}
		if blocked {
			return nil, diag.NewFault(contract.ErrForbidden, "media stream blocked by content safety policy", map[string]any{"sha256": sha, "level": string(sv.Level)})
		}
		if sv.Level == contract.SafetySafe && !sv.Blurred {
			sens = contract.SensSafeImage
		}
	}
	resRef := contract.ResourceRef{Kind: contract.ResAsset, ID: sha}
	wrap := func(rc io.ReadCloser, mt string, err error) (*catalog.MediaStream, error) {
		if err != nil {
			return nil, err
		}
		return &catalog.MediaStream{Reader: rc, MimeType: mt, Area: contract.AreaAssets, Resource: &resRef, Sensitivity: sens}, nil
	}
	switch variant {
	case contract.MediaBlob, mediaOriginal:
		rc, err := s.blobs.Open(sha)
		return wrap(rc, mimeType, err)
	case contract.MediaThumb:
		cachePath := s.thumbCachePath(sha)
		if f, err := os.Open(cachePath); err == nil {
			return wrap(f, "image/png", nil)
		}
		rc, err := s.blobs.Open(sha)
		if err != nil {
			return nil, err
		}
		srcBytes, rErr := io.ReadAll(rc)
		_ = rc.Close()
		if rErr != nil {
			return nil, rErr
		}
		thumbDim := 0x180
		if s.cfg != nil && s.cfg.Tuning().Assets.ThumbnailDim > 0 {
			thumbDim = s.cfg.Tuning().Assets.ThumbnailDim
		}
		pngBytes, tErr := generatePNGThumbnail(srcBytes, thumbDim)
		if tErr != nil {
			return nil, tErr
		}
		if s.dataDir != "" {
			if cErr := store.CommitBytes(cachePath, pngBytes); cErr != nil {
				return nil, cErr
			}
		}
		return wrap(io.NopCloser(bytes.NewReader(pngBytes)), "image/png", nil)
	case contract.MediaMask:
		f, err := os.Open(s.maskPath(sha))
		if errors.Is(err, os.ErrNotExist) {
			return nil, diag.Wrap(err, contract.ErrNotFound, "asset mask not found", map[string]any{"sha256": sha})
		}
		return wrap(f, "image/png", err)
	default:
		return nil, diag.NewFault(contract.ErrValidation, "unsupported media variant", map[string]any{"variant": string(variant)})
	}
}
func (s *Service) resolveStudioFolder(folder string) (string, string, error) {
	switch f := strings.ToLower(strings.TrimSpace(folder)); f {
	case "input", "output":
		return f, filepath.Join(s.comfyRoot, f), nil
	default:
		return "", "", diag.NewFault(contract.ErrValidation, "studio media folder must be 'input' or 'output'", map[string]any{"folder": folder})
	}
}
func inspectStudioFile(folder, root, fullPath string, withMeta bool) (contract.StudioMediaItem, error) {
	st, err := os.Stat(fullPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return contract.StudioMediaItem{}, diag.Wrap(err, contract.ErrNotFound, "studio media file not found", map[string]any{"path": fullPath})
		}
		return contract.StudioMediaItem{}, err
	}
	rel, err := filepath.Rel(root, fullPath)
	if err != nil || strings.HasPrefix(rel, "..") || !isWithinResolvedRoot(root, fullPath) {
		return contract.StudioMediaItem{}, diag.NewFault(contract.ErrValidation, "path escapes studio media folder", nil)
	}
	raw, err := os.ReadFile(fullPath)
	if err != nil {
		return contract.StudioMediaItem{}, err
	}
	meta, err := inspectImageBytes(raw)
	if err != nil {
		return contract.StudioMediaItem{}, err
	}
	sum := sha256.Sum256(raw)
	item := contract.StudioMediaItem{
		Folder: folder, RelPath: filepath.ToSlash(rel), Name: filepath.Base(fullPath), MimeType: meta.mimeType,
		SizeBytes: st.Size(), Width: meta.width, Height: meta.height, SHA256: hex.EncodeToString(sum[:]), ModifiedAt: st.ModTime().UTC(),
	}
	if withMeta {
		item.PromptMeta = meta.promptMeta
	}
	return item, nil
}

// ListStudioMedia lists image files inside ComfyUI's input and/or output directories.
func (s *Service) ListStudioMedia(_ context.Context, folder string) ([]contract.StudioMediaItem, error) {
	folders := []string{"input", "output"}
	if strings.TrimSpace(folder) != "" {
		f, _, err := s.resolveStudioFolder(folder)
		if err != nil {
			return nil, err
		}
		folders = []string{f}
	}
	items := []contract.StudioMediaItem{}
	for _, f := range folders {
		root := filepath.Join(s.comfyRoot, f)
		for _, path := range walkFilesByExt(root, imageFileExts) {
			if item, iErr := inspectStudioFile(f, root, path, false); iErr == nil {
				items = append(items, item)
			}
		}
	}
	slices.SortFunc(items, func(a, b contract.StudioMediaItem) int {
		return cmp.Or(b.ModifiedAt.Compare(a.ModifiedAt), strings.Compare(a.RelPath, b.RelPath))
	})
	return items, nil
}

// SyncStudioMedia scans ComfyUI input/output media directories and optionally ingests images into content-addressed storage.
func (s *Service) SyncStudioMedia(ctx context.Context, folder string, ingest bool) ([]contract.StudioMediaItem, error) {
	items, err := s.ListStudioMedia(ctx, folder)
	if err != nil || !ingest {
		return items, err
	}
	for i := range items {
		full := filepath.Join(s.comfyRoot, items[i].Folder, filepath.FromSlash(items[i].RelPath))
		if detail, iErr := s.IngestFile(ctx, full, "studio_"+items[i].Folder); iErr == nil {
			items[i].SHA256, items[i].PromptMeta = detail.Summary.SHA256, detail.PromptMeta
		}
	}
	return items, nil
}

// StudioMediaMetadata extracts dimensions, SHA-256, and PNG prompt/workflow metadata for a specific ComfyUI media file.
func (s *Service) StudioMediaMetadata(_ context.Context, folder, relPath string) (contract.StudioMediaItem, error) {
	f, root, err := s.resolveStudioFolder(folder)
	if err != nil {
		return contract.StudioMediaItem{}, err
	}
	if hasParentTraversal(relPath) {
		return contract.StudioMediaItem{}, diag.NewFault(contract.ErrValidation, "invalid studio media relative path", map[string]any{"relPath": relPath})
	}
	cleanRel := filepath.Clean(filepath.FromSlash(strings.TrimSpace(relPath)))
	if cleanRel == "." || cleanRel == "" || strings.HasPrefix(cleanRel, "..") || filepath.IsAbs(cleanRel) {
		return contract.StudioMediaItem{}, diag.NewFault(contract.ErrValidation, "invalid studio media relative path", map[string]any{"relPath": relPath})
	}
	return inspectStudioFile(f, root, filepath.Join(root, cleanRel), true)
}

// StudioMediaModels lists available checkpoints and LoRAs under ComfyUI's models directory.
func (s *Service) StudioMediaModels(_ context.Context) (contract.StudioMediaModels, error) {
	listWeights := func(sub string) []string {
		root, names := filepath.Join(s.comfyRoot, "models", sub), []string{}
		for _, p := range walkFilesByExt(root, []string{".safetensors", ".ckpt", ".pt"}) {
			if rel, rErr := filepath.Rel(root, p); rErr == nil {
				names = append(names, filepath.ToSlash(rel))
			}
		}
		slices.Sort(names)
		return names
	}
	return contract.StudioMediaModels{Checkpoints: listWeights("checkpoints"), Loras: listWeights("loras")}, nil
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
	seen, effective := make(map[string]bool, len(sortedAuto)+len(added)), make([]string, 0, len(sortedAuto)+len(added))
	for _, at := range sortedAuto {
		if t := normalizeAssetTag(at.Tag); t != "" && !removed[t] && !seen[t] {
			seen[t], effective = true, append(effective, t)
		}
	}
	for _, t := range added {
		if !removed[t] && !seen[t] {
			seen[t], effective = true, append(effective, t)
		}
	}
	return effective
}
func loadTagsQuery(ctx context.Context, q store.Querier, sha string) (contract.AssetTagsView, error) {
	autoTags, userTags := []contract.AssetTagScore{}, []contract.AssetUserTag{}
	rows, qErr := q.QueryContext(ctx, `SELECT source, category, tag, score, state FROM asset_tags WHERE sha256 = ?`, sha)
	if qErr != nil {
		return contract.AssetTagsView{}, qErr
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var source, category, tag, state string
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
	return contract.AssetTagsView{SHA256: sha, AutoTags: autoTags, UserTags: userTags, EffectiveTags: ComputeEffectiveTags(autoTags, userTags)}, nil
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
				if _, err := c.Tx().ExecContext(ctx, `INSERT INTO asset_tags (sha256, source, category, tag, score, state) VALUES (?, 'auto', ?, ?, ?, 'auto') ON CONFLICT(sha256, source, tag) DO UPDATE SET category = excluded.category, score = excluded.score`,
					sha, cmp.Or(strings.TrimSpace(item.Category), "general"), norm, item.Score); err != nil {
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
			}{{remove, "removed", 0.0}, {add, "added", 1.0}} {
				for _, t := range op.tags {
					if norm := normalizeAssetTag(t); norm != "" {
						if _, err := c.Tx().ExecContext(ctx, `INSERT INTO asset_tags (sha256, source, category, tag, score, state) VALUES (?, 'user', 'user', ?, ?, ?) ON CONFLICT(sha256, source, tag) DO UPDATE SET state = excluded.state, score = excluded.score`,
							sha, norm, op.score, op.state); err != nil {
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

// Snapshotter returns an auth.Snapshotter capturing and restoring user tag state for ResAsset proposals.
func (s *Service) Snapshotter() auth.Snapshotter { return &assetTagSnapshotter{svc: s} }

type assetTagSnapshotter struct{ svc *Service }
type assetSnapshotPayload struct {
	SHA256   string                  `json:"sha256"`
	UserTags []contract.AssetUserTag `json:"userTags"`
}

func (a *assetTagSnapshotter) Revision(ctx context.Context, id string) (string, error) {
	det, err := a.svc.GetAsset(ctx, id)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	_, _ = h.Write([]byte(det.Summary.SHA256 + "|" + det.Summary.UpdatedAt.Format(time.RFC3339Nano)))
	for _, ut := range det.UserTags {
		_, _ = h.Write([]byte("|" + ut.Tag + ":" + ut.State))
	}
	return hex.EncodeToString(h.Sum(nil))[:0x10], nil
}

func (a *assetTagSnapshotter) Snapshot(ctx context.Context, id string) (json.RawMessage, error) {
	tv, err := a.svc.GetTags(ctx, id)
	if err != nil {
		return nil, err
	}
	return json.Marshal(assetSnapshotPayload{SHA256: tv.SHA256, UserTags: tv.UserTags})
}

func (a *assetTagSnapshotter) Restore(ctx context.Context, id string, snapshot json.RawMessage) error {
	var snap assetSnapshotPayload
	if err := json.Unmarshal(snapshot, &snap); err != nil {
		return err
	}
	sha, now := strings.ToLower(strings.TrimSpace(id)), time.Now().UTC().Format(time.RFC3339Nano)
	return a.svc.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(ctx, `DELETE FROM asset_tags WHERE sha256 = ? AND source = 'user'`, sha); err != nil {
			return err
		}
		for _, ut := range snap.UserTags {
			score := 0.0
			if ut.State == "added" {
				score = 1.0
			}
			if _, err := c.Tx().ExecContext(ctx, `INSERT INTO asset_tags (sha256, source, category, tag, score, state) VALUES (?, 'user', 'user', ?, ?, ?)`, sha, ut.Tag, score, ut.State); err != nil {
				return err
			}
		}
		return touchAndEmitAssetUpdated(ctx, c, sha, now)
	})
}

type (
	ImportAssetsInput struct {
		Path       string   `json:"path,omitempty"`
		Paths      []string `json:"paths,omitempty"`
		OriginKind string   `json:"originKind,omitempty"`
	}
	ImportAssetsOutput struct {
		Items []contract.AssetDetail `json:"items"`
	}
	UploadAssetInput struct {
		DataB64    string `json:"dataB64"`
		SourceName string `json:"sourceName,omitempty"`
		OriginKind string `json:"originKind,omitempty"`
	}
	ListAssetsInput struct {
		OriginKind string `json:"originKind,omitempty"`
		Tag        string `json:"tag,omitempty"`
		Limit      int    `json:"limit,omitempty"`
		Offset     int    `json:"offset,omitempty"`
	}
	ListAssetsOutput struct {
		Items []contract.AssetSummary `json:"items"`
	}
	AssetSHAInput struct {
		SHA256 string `json:"sha256"`
	}
	DeleteAssetInput struct {
		SHA256     string `json:"sha256"`
		DeleteBlob bool   `json:"deleteBlob,omitempty"`
	}
	SyncStudioMediaInput struct {
		Folder string `json:"folder,omitempty"`
		Ingest bool   `json:"ingest,omitempty"`
	}
	StudioMediaListInput struct {
		Folder string `json:"folder,omitempty"`
	}
	StudioMediaListOutput struct {
		Items []contract.StudioMediaItem `json:"items"`
	}
	StudioMediaMetadataInput struct {
		Folder  string `json:"folder"`
		RelPath string `json:"relPath"`
	}
	UpdateTagsInput struct {
		SHA256 string   `json:"sha256"`
		Add    []string `json:"add,omitempty"`
		Remove []string `json:"remove,omitempty"`
		Clear  []string `json:"clear,omitempty"`
	}
	BatchTagsInput struct {
		SHA256s []string `json:"sha256s"`
		Add     []string `json:"add,omitempty"`
		Remove  []string `json:"remove,omitempty"`
		Clear   []string `json:"clear,omitempty"`
	}
	BatchTagsOutput struct {
		Items []contract.AssetTagsView `json:"items"`
	}
)

func assetRefFromSHA(raw string) *contract.ResourceRef {
	if sha := strings.ToLower(strings.TrimSpace(raw)); sha != "" {
		return &contract.ResourceRef{Kind: contract.ResAsset, ID: sha}
	}
	return nil
}

// Register binds all assets capabilities and fail-closed media readers onto the host Catalog.
func (s *Service) Register(cat *catalog.Catalog) error {
	for _, variant := range []contract.MediaVariant{contract.MediaBlob, mediaOriginal, contract.MediaThumb, contract.MediaMask} {
		cat.RegisterMediaReader(variant, s.readMediaStream)
	}
	catalog.Register(cat, catalog.Descriptor{Name: "assets.import", Summary: "Import local image files or directories", Req: auth.Area(contract.AreaAssets, contract.PermWrite), Risk: catalog.RiskNormal, Positional: []string{"path"}},
		func(ctx context.Context, x *catalog.CallCtx, in ImportAssetsInput) (ImportAssetsOutput, error) {
			var targets []string
			for _, p := range append([]string{in.Path}, in.Paths...) {
				if trimmed := strings.TrimSpace(p); trimmed != "" {
					if hasParentTraversal(trimmed) {
						return ImportAssetsOutput{}, diag.NewFault(contract.ErrValidation, "import path must not contain parent traversal segments", map[string]any{"path": trimmed})
					}
					targets = append(targets, trimmed)
				}
			}
			if len(targets) == 0 {
				return ImportAssetsOutput{}, diag.NewFault(contract.ErrValidation, "path or paths required for assets.import", nil)
			}
			var files []string
			for _, tgt := range targets {
				lst, err := os.Lstat(tgt)
				if err != nil {
					if os.IsNotExist(err) {
						return ImportAssetsOutput{}, diag.Wrap(err, contract.ErrNotFound, "import path not found", map[string]any{"path": tgt})
					}
					return ImportAssetsOutput{}, err
				}
				if lst.Mode()&os.ModeSymlink != 0 && x != nil && !x.Access.IsOwner() {
					return ImportAssetsOutput{}, diag.NewFault(contract.ErrValidation, "non-owner import paths must not be symbolic links", map[string]any{"path": tgt})
				}
				st, err := os.Stat(tgt)
				if err != nil {
					return ImportAssetsOutput{}, err
				}
				if st.IsDir() {
					files = append(files, walkFilesByExt(tgt, imageFileExts)...)
				} else {
					files = append(files, tgt)
				}
			}
			items := make([]contract.AssetDetail, len(files))
			for i, fp := range files {
				var err error
				if items[i], err = s.IngestFile(ctx, fp, in.OriginKind); err != nil {
					return ImportAssetsOutput{}, err
				}
			}
			return ImportAssetsOutput{Items: items}, nil
		})
	catalog.Register(cat, catalog.Descriptor{Name: "assets.upload", Summary: "Upload base64-encoded image bytes", Req: auth.Area(contract.AreaAssets, contract.PermWrite), Risk: catalog.RiskNormal},
		func(ctx context.Context, _ *catalog.CallCtx, in UploadAssetInput) (contract.AssetDetail, error) {
			raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(in.DataB64))
			if err != nil {
				return contract.AssetDetail{}, diag.Wrap(err, contract.ErrValidation, "invalid base64 image payload", nil)
			}
			return s.IngestBytes(ctx, raw, cmp.Or(in.OriginKind, "uploaded"), in.SourceName)
		})
	catalog.Register(cat, catalog.Descriptor{Name: "assets.list", Summary: "List content-addressed media assets", Req: auth.Area(contract.AreaAssets, contract.PermRead), Risk: catalog.RiskRead},
		func(ctx context.Context, x *catalog.CallCtx, in ListAssetsInput) (ListAssetsOutput, error) {
			if x != nil {
				if err := requireAssetMetadataAccess(x.Access); err != nil {
					return ListAssetsOutput{}, err
				}
				if !x.Access.IsOwner() && x.Access.Images().Rank() < contract.ImgAllImages.Rank() && strings.TrimSpace(in.Tag) != "" && s.isNSFWTag(in.Tag) {
					return ListAssetsOutput{Items: []contract.AssetSummary{}}, nil
				}
			}
			items, err := s.ListAssets(ctx, in.OriginKind, in.Tag, in.Limit, in.Offset)
			return ListAssetsOutput{Items: items}, err
		})
	catalog.Register(cat, catalog.Descriptor{Name: "assets.get", Summary: "Get detailed asset metadata, PNG chunks, tags, and palettes", Req: auth.Area(contract.AreaAssets, contract.PermRead), Risk: catalog.RiskRead, Positional: []string{"sha256"},
		Resource: func(in any) *contract.ResourceRef { return assetRefFromSHA(in.(AssetSHAInput).SHA256) }},
		func(ctx context.Context, x *catalog.CallCtx, in AssetSHAInput) (contract.AssetDetail, error) {
			if x != nil {
				return s.getAssetForAccess(ctx, x.Access, in.SHA256)
			}
			return s.GetAsset(ctx, in.SHA256)
		})
	catalog.Register(cat, catalog.Descriptor{Name: "assets.delete", Summary: "Delete an asset record and optionally its blob", Req: auth.Area(contract.AreaAssets, contract.PermWrite), Risk: catalog.RiskNormal, Positional: []string{"sha256"},
		Resource: func(in any) *contract.ResourceRef { return assetRefFromSHA(in.(DeleteAssetInput).SHA256) }},
		func(ctx context.Context, _ *catalog.CallCtx, in DeleteAssetInput) (catalog.AckOutput, error) {
			return catalog.AckOutput{OK: true}, s.DeleteAsset(ctx, in.SHA256, in.DeleteBlob)
		})
	catalog.Register(cat, catalog.Descriptor{Name: "assets.purgeOrphans", Summary: "Garbage-collect unreferenced blobs and cached thumbnails", Req: auth.Area(contract.AreaAssets, contract.PermWrite), Risk: catalog.RiskNormal},
		func(ctx context.Context, _ *catalog.CallCtx, _ catalog.EmptyInput) (PurgeOrphansOutput, error) {
			return s.PurgeOrphans(ctx)
		})
	catalog.Register(cat, catalog.Descriptor{Name: "assets.syncStudioMedia", Summary: "Scan and optionally ingest ComfyUI media folders", Req: auth.Area(contract.AreaAssets, contract.PermWrite), Risk: catalog.RiskNormal},
		func(ctx context.Context, _ *catalog.CallCtx, in SyncStudioMediaInput) (StudioMediaListOutput, error) {
			items, err := s.SyncStudioMedia(ctx, in.Folder, in.Ingest)
			return StudioMediaListOutput{Items: items}, err
		})
	catalog.Register(cat, catalog.Descriptor{Name: "assets.studioMedia.list", Summary: "List media files in ComfyUI folders", Req: auth.Area(contract.AreaAssets, contract.PermRead), Risk: catalog.RiskRead},
		func(ctx context.Context, _ *catalog.CallCtx, in StudioMediaListInput) (StudioMediaListOutput, error) {
			items, err := s.ListStudioMedia(ctx, in.Folder)
			return StudioMediaListOutput{Items: items}, err
		})
	catalog.Register(cat, catalog.Descriptor{Name: "assets.studioMedia.metadata", Summary: "Inspect dimensions and PNG metadata of a studio media file", Req: auth.Area(contract.AreaAssets, contract.PermRead), Risk: catalog.RiskRead},
		func(ctx context.Context, _ *catalog.CallCtx, in StudioMediaMetadataInput) (contract.StudioMediaItem, error) {
			return s.StudioMediaMetadata(ctx, in.Folder, in.RelPath)
		})
	catalog.Register(cat, catalog.Descriptor{Name: "assets.studioMedia.models", Summary: "List checkpoints and LoRAs in ComfyUI folders", Req: auth.Area(contract.AreaAssets, contract.PermRead), Risk: catalog.RiskRead},
		func(ctx context.Context, _ *catalog.CallCtx, _ catalog.EmptyInput) (contract.StudioMediaModels, error) {
			return s.StudioMediaModels(ctx)
		})
	catalog.Register(cat, catalog.Descriptor{Name: "assets.tags.get", Summary: "Get auto, user, and effective tags for an asset", Req: auth.Area(contract.AreaAssets, contract.PermRead), Risk: catalog.RiskRead, Positional: []string{"sha256"},
		Resource: func(in any) *contract.ResourceRef { return assetRefFromSHA(in.(AssetSHAInput).SHA256) }},
		func(ctx context.Context, x *catalog.CallCtx, in AssetSHAInput) (contract.AssetTagsView, error) {
			if x != nil {
				if err := requireAssetMetadataAccess(x.Access); err != nil {
					return contract.AssetTagsView{}, err
				}
			}
			tv, err := s.GetTags(ctx, in.SHA256)
			if err != nil || x == nil {
				return tv, err
			}
			return s.filterTagsViewForAccess(x.Access, tv), nil
		})
	catalog.Register(cat, catalog.Descriptor{
		Name: "assets.tags.update", Summary: "Add or remove user tag overrides on an asset",
		Req: auth.Area(contract.AreaAssets, contract.PermWrite), Risk: catalog.RiskNormal, Positional: []string{"sha256"},
		Resource: func(in any) *contract.ResourceRef { return assetRefFromSHA(in.(UpdateTagsInput).SHA256) },
		Proposable: &catalog.ProposableSpec{
			Title: func(in any) string {
				s := in.(UpdateTagsInput).SHA256
				return fmt.Sprintf("Update tags on asset %s", s[:min(len(s), 0x0c)])
			},
			Summary: func(in any) string {
				v := in.(UpdateTagsInput)
				return fmt.Sprintf("add=%d remove=%d clear=%d on %s", len(v.Add), len(v.Remove), len(v.Clear), v.SHA256)
			},
		},
	}, func(ctx context.Context, _ *catalog.CallCtx, in UpdateTagsInput) (contract.AssetTagsView, error) {
		return s.UpdateUserTags(ctx, in.SHA256, in.Add, in.Remove, in.Clear)
	})
	catalog.Register(cat, catalog.Descriptor{Name: "assets.tags.batch", Summary: "Batch update user tag overrides across multiple assets", Req: auth.Area(contract.AreaAssets, contract.PermWrite), Risk: catalog.RiskNormal},
		func(ctx context.Context, _ *catalog.CallCtx, in BatchTagsInput) (BatchTagsOutput, error) {
			items, err := s.BatchUpdateUserTags(ctx, in.SHA256s, in.Add, in.Remove, in.Clear)
			return BatchTagsOutput{Items: items}, err
		})
	return nil
}

var pngMagic = [0x08]byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}

type parsedImageMeta struct {
	width, height int
	mimeType      string
	promptMeta    map[string]any
}

func inspectImageBytes(data []byte) (parsedImageMeta, error) {
	if len(data) < 0x0c {
		return parsedImageMeta{}, diag.NewFault(contract.ErrValidation, "image payload too short", nil)
	}
	if bytes.Equal(data[:0x08], pngMagic[:]) {
		cfg, err := png.DecodeConfig(bytes.NewReader(data))
		if err != nil {
			return parsedImageMeta{}, diag.Wrap(err, contract.ErrValidation, "invalid png header", nil)
		}
		return parsedImageMeta{width: cfg.Width, height: cfg.Height, mimeType: "image/png", promptMeta: extractPNGTextChunks(data)}, nil
	}
	if data[0] == 0xff && data[1] == 0xd8 {
		cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
		if err != nil {
			return parsedImageMeta{}, diag.Wrap(err, contract.ErrValidation, "invalid jpeg header", nil)
		}
		return parsedImageMeta{width: cfg.Width, height: cfg.Height, mimeType: "image/jpeg"}, nil
	}
	if string(data[:0x04]) == "RIFF" && string(data[0x08:0x0c]) == "WEBP" {
		w, h, err := parseWebPDimensions(data)
		return parsedImageMeta{width: w, height: h, mimeType: "image/webp"}, err
	}
	return parsedImageMeta{}, diag.NewFault(contract.ErrValidation, "unsupported image format (expected png, jpeg, or webp)", nil)
}
func parseWebPDimensions(data []byte) (int, int, error) {
	if len(data) < 0x1e {
		return 0, 0, diag.NewFault(contract.ErrValidation, "truncated webp header", nil)
	}
	chunkTag, payload := string(data[0x0c:0x10]), data[0x14:]
	switch chunkTag {
	case "VP8X":
		if len(payload) < 0x0a {
			return 0, 0, diag.NewFault(contract.ErrValidation, "truncated webp VP8X chunk", nil)
		}
		w := 1 + (int(payload[4]) | (int(payload[5]) << 0x08) | (int(payload[6]) << 0x10))
		h := 1 + (int(payload[7]) | (int(payload[8]) << 0x08) | (int(payload[9]) << 0x10))
		return w, h, nil
	case "VP8L":
		if len(payload) < 0x05 || payload[0] != 0x2f {
			return 0, 0, diag.NewFault(contract.ErrValidation, "invalid webp VP8L signature", nil)
		}
		bits := binary.LittleEndian.Uint32(payload[1:5])
		return int(bits&0x3fff) + 1, int((bits>>0x0e)&0x3fff) + 1, nil
	case "VP8 ":
		if len(payload) < 0x0a || payload[3] != 0x9d || payload[4] != 0x01 || payload[5] != 0x2a {
			return 0, 0, diag.NewFault(contract.ErrValidation, "invalid webp VP8 frame header", nil)
		}
		return int(binary.LittleEndian.Uint16(payload[6:8]) & 0x3fff), int(binary.LittleEndian.Uint16(payload[8:10]) & 0x3fff), nil
	default:
		return 0, 0, diag.NewFault(contract.ErrValidation, "unrecognized webp chunk "+chunkTag, nil)
	}
}
func extractPNGTextChunks(data []byte) map[string]any {
	if len(data) < 0x08 || !bytes.Equal(data[:0x08], pngMagic[:]) {
		return nil
	}
	out := make(map[string]any)
	for pos := 0x08; pos+0x0c <= len(data); {
		length := int(binary.BigEndian.Uint32(data[pos : pos+0x04]))
		if length < 0 || pos+0x0c+length > len(data) {
			break
		}
		cType, chunk := string(data[pos+0x04:pos+0x08]), data[pos+0x08:pos+0x08+length]
		pos += 0x0c + length
		if cType == "IEND" {
			break
		}
		var key, val string
		var ok bool
		switch cType {
		case "tEXt":
			if nul := bytes.IndexByte(chunk, 0); nul > 0 {
				key, val, ok = strings.TrimSpace(string(chunk[:nul])), string(chunk[nul+1:]), true
			}
		case "zTXt":
			if nul := bytes.IndexByte(chunk, 0); nul > 0 && nul+2 <= len(chunk) && chunk[nul+1] == 0 {
				txt, err := inflateBoundedZlib(chunk[nul+2:])
				key, val, ok = strings.TrimSpace(string(chunk[:nul])), txt, err == nil
			}
		case "iTXt":
			key, val, ok = decodeITXTChunk(chunk)
		}
		if ok && key != "" {
			storePromptMetaEntry(out, key, val)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}
func decodeITXTChunk(chunk []byte) (string, string, bool) {
	nul := bytes.IndexByte(chunk, 0)
	if nul <= 0 || nul+0x03 > len(chunk) {
		return "", "", false
	}
	key, compFlag, compMethod, rest := strings.TrimSpace(string(chunk[:nul])), chunk[nul+1], chunk[nul+2], chunk[nul+0x03:]
	for range 2 {
		end := bytes.IndexByte(rest, 0)
		if end < 0 {
			return "", "", false
		}
		rest = rest[end+1:]
	}
	if compFlag == 1 {
		if compMethod != 0 {
			return "", "", false
		}
		inflated, err := inflateBoundedZlib(rest)
		return key, inflated, err == nil
	}
	return key, string(rest), true
}
func inflateBoundedZlib(compressed []byte) (string, error) {
	zr, err := zlib.NewReader(bytes.NewReader(compressed))
	if err != nil {
		return "", err
	}
	defer func() { _ = zr.Close() }()
	raw, err := io.ReadAll(io.LimitReader(zr, 1<<23))
	return string(raw), err
}
func storePromptMetaEntry(dst map[string]any, rawKey, rawVal string) {
	key, lowerKey, cleanVal := strings.TrimSpace(rawKey), strings.ToLower(strings.TrimSpace(rawKey)), diag.RedactString(strings.TrimSpace(rawVal))
	if cleanVal == "" {
		return
	}
	switch lowerKey {
	case "prompt", "workflow":
		var parsed any
		if json.Unmarshal([]byte(cleanVal), &parsed) == nil && parsed != nil {
			dst[lowerKey] = parsed
			return
		}
		dst[lowerKey] = cleanVal
	case "parameters":
		dst["parameters"] = cleanVal
		if parsed := parseA1111Parameters(cleanVal); len(parsed) > 0 {
			dst["parsedParameters"] = parsed
		}
	default:
		dst[key] = cleanVal
	}
}
func parseA1111Parameters(text string) map[string]string {
	out := make(map[string]string)
	var posLines, negLines []string
	inNeg := false
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(line)
		switch {
		case strings.HasPrefix(trimmed, "Negative prompt:"):
			inNeg = true
			if rem := strings.TrimSpace(strings.TrimPrefix(trimmed, "Negative prompt:")); rem != "" {
				negLines = append(negLines, rem)
			}
		case strings.HasPrefix(trimmed, "Steps:"):
			for _, kv := range strings.Split(trimmed, ",") {
				if colon := strings.IndexByte(kv, ':'); colon > 0 {
					if k, v := strings.TrimSpace(kv[:colon]), strings.TrimSpace(kv[colon+1:]); k != "" && v != "" {
						out[k] = v
					}
				}
			}
		case inNeg:
			negLines = append(negLines, trimmed)
		case trimmed != "":
			posLines = append(posLines, trimmed)
		}
	}
	if len(posLines) > 0 {
		out["positive"] = strings.Join(posLines, "\n")
	}
	if len(negLines) > 0 {
		out["negative"] = strings.Join(negLines, "\n")
	}
	return out
}
func generatePNGThumbnail(srcBytes []byte, maxSide int) ([]byte, error) {
	if maxSide <= 0 {
		maxSide = 0x180
	}
	var outImg image.Image
	if srcImg, _, err := image.Decode(bytes.NewReader(srcBytes)); err != nil {
		meta, mErr := inspectImageBytes(srcBytes)
		if mErr != nil {
			return nil, diag.Wrap(err, contract.ErrValidation, "cannot decode image for thumbnail", nil)
		}
		tw, th := fitDimensions(meta.width, meta.height, maxSide)
		ph := image.NewNRGBA(image.Rect(0, 0, tw, th))
		draw.Draw(ph, ph.Bounds(), &image.Uniform{C: color.NRGBA{R: 0x24, G: 0x28, B: 0x30, A: 0xff}}, image.Point{}, draw.Src)
		outImg = ph
	} else {
		b := srcImg.Bounds()
		if b.Dx() <= 0 || b.Dy() <= 0 {
			return nil, diag.NewFault(contract.ErrValidation, "decoded image has empty dimensions", nil)
		}
		dw, dh := fitDimensions(b.Dx(), b.Dy(), maxSide)
		outImg = resizeBoxNRGBA(srcImg, dw, dh)
	}
	var out bytes.Buffer
	if encErr := png.Encode(&out, outImg); encErr != nil {
		return nil, encErr
	}
	return out.Bytes(), nil
}
func fitDimensions(w, h, maxSide int) (int, int) {
	if w <= maxSide && h <= maxSide {
		return max(1, w), max(1, h)
	}
	if w >= h {
		return maxSide, max(1, (h*maxSide+w/2)/w)
	}
	return max(1, (w*maxSide+h/2)/h), maxSide
}
func resizeBoxNRGBA(src image.Image, dstW, dstH int) *image.NRGBA {
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	dst := image.NewNRGBA(image.Rect(0, 0, dstW, dstH))
	for dy := range dstH {
		sy0, sy1 := sb.Min.Y+(dy*sh)/dstH, max(sb.Min.Y+(dy*sh)/dstH+1, min(sb.Max.Y, sb.Min.Y+((dy+1)*sh+dstH-1)/dstH))
		for dx := range dstW {
			sx0, sx1 := sb.Min.X+(dx*sw)/dstW, max(sb.Min.X+(dx*sw)/dstW+1, min(sb.Max.X, sb.Min.X+((dx+1)*sw+dstW-1)/dstW))
			var rSum, gSum, bSum, aSum, samples uint64
			for sy := sy0; sy < sy1; sy++ {
				for sx := sx0; sx < sx1; sx++ {
					r, g, b, a := src.At(sx, sy).RGBA()
					rSum, gSum, bSum, aSum, samples = rSum+uint64(r>>0x08), gSum+uint64(g>>0x08), bSum+uint64(b>>0x08), aSum+uint64(a>>0x08), samples+1
				}
			}
			samples = max(1, samples)
			dst.SetNRGBA(dx, dy, color.NRGBA{R: uint8(rSum / samples), G: uint8(gSum / samples), B: uint8(bSum / samples), A: uint8(aSum / samples)})
		}
	}
	return dst
}
