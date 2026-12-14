package vision

import (
	"cmp"
	"comfy-workbench/internal/adapter/visionworker"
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
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const jobKindVisionScan = "vision.nsfw.scan"

type bgScanPayload struct {
	SHA256 string `json:"sha256"`
}

// Service implements content safety gating, ONNX vision tagging, foreground masking,
// Oklab palette computation, watermark bounding box detection, and character color extraction.
type Service struct {
	dataDir  string
	repoRoot string
	db       *store.DB
	blobs    *store.Blobs
	work     *work.Engine
	cfg      *config.Handle
	worker   *visionworker.Client
	deps     Deps
}

func New(dataDir, repoRoot string, db *store.DB, blobs *store.Blobs, workEngine *work.Engine, cfg *config.Handle, worker *visionworker.Client, deps Deps) *Service {
	svc := &Service{dataDir: dataDir, repoRoot: repoRoot, db: db, blobs: blobs, work: workEngine, cfg: cfg, worker: worker, deps: deps}
	svc.syncWorkerOptions()
	if workEngine != nil {
		workEngine.RegisterJob(work.JobKind{
			Name:   jobKindVisionScan,
			Domain: contract.DomainLocalCPU,
			Run: func(ctx context.Context, j *work.Job) (any, error) {
				var p bgScanPayload
				if err := j.Payload(&p); err != nil {
					return nil, err
				}
				return svc.scanSingleNSFW(ctx, auth.Access{}, p.SHA256, true, false)
			},
		})
	}
	return svc
}
func (s *Service) syncWorkerOptions() {
	if s.worker == nil || s.cfg == nil {
		return
	}
	prefs, tun := s.cfg.Prefs().Vision.Worker, s.cfg.Tuning().External
	opts := s.worker.Options()
	opts.IdleTimeout, opts.CVTimeout, opts.ShutdownGrace = prefs.IdleTimeout, prefs.CvTimeout, prefs.ShutdownGrace
	opts.StderrLimit, opts.RPCTimeout = tun.Process.StderrRing<<10, tun.Worker.RpcTimeout
	s.worker.UpdateOptions(opts)
}
func formatTS(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

func hasParentTraversal(raw string) bool {
	for _, seg := range strings.FieldsFunc(filepath.ToSlash(raw), func(r rune) bool { return r == '/' }) {
		if seg == ".." {
			return true
		}
	}
	return false
}

func isPathWithinRoot(root, candidate string) bool {
	if strings.TrimSpace(root) == "" {
		return false
	}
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
	if realC, cErr := filepath.EvalSymlinks(absCand); cErr == nil {
		absCand = realC
	}
	rel, err := filepath.Rel(absRoot, absCand)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func (s *Service) readRepoOrDataFile(relPath string) []byte {
	clean := strings.TrimSpace(relPath)
	if clean == "" || hasParentTraversal(clean) {
		return nil
	}
	var roots []string
	if s.dataDir != "" {
		roots = append(roots, s.dataDir)
	}
	if s.repoRoot != "" {
		roots = append(roots, s.repoRoot)
	}
	if filepath.IsAbs(clean) {
		for _, root := range roots {
			if isPathWithinRoot(root, clean) {
				if raw, err := os.ReadFile(clean); err == nil {
					return raw
				}
			}
		}
		return nil
	}
	for _, root := range roots {
		p := filepath.Join(root, clean)
		if isPathWithinRoot(root, p) {
			if raw, err := os.ReadFile(p); err == nil {
				return raw
			}
		}
	}
	return nil
}
func (s *Service) resolveImagePath(ctx context.Context, sha string) (string, error) {
	if s.deps.Assets != nil {
		if p, err := s.deps.Assets.ResolveBlobPath(ctx, sha); err == nil && p != "" {
			if st, statErr := os.Stat(p); statErr == nil && !st.IsDir() {
				return p, nil
			}
		}
	}
	if s.blobs != nil {
		p, err := s.blobs.Path(sha)
		if err != nil {
			return "", err
		}
		if st, statErr := os.Stat(p); statErr == nil && !st.IsDir() {
			return p, nil
		}
		return "", diag.NewFault(contract.ErrNotFound, "asset blob not found on disk", map[string]any{"sha256": sha})
	}
	return "", diag.NewFault(contract.ErrNotFound, "asset storage unavailable", map[string]any{"sha256": sha})
}
func (s *Service) resolveModel(ctx context.Context, key, defaultRel string) (contract.VisionModelSpec, string, error) {
	if s.deps.Models != nil {
		if spec, path, err := s.deps.Models.ResolveVisionModel(ctx, key); err == nil && path != "" {
			if st, statErr := os.Stat(path); statErr == nil && !st.IsDir() {
				return spec, path, nil
			}
		}
	}
	for _, sub := range []string{filepath.Join("models", "vision"), "vision_models"} {
		p := filepath.Join(s.dataDir, sub, filepath.FromSlash(defaultRel))
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return contract.VisionModelSpec{Key: key, RelPath: defaultRel, Installed: true}, p, nil
		}
	}
	return contract.VisionModelSpec{}, "", diag.NewFault(contract.ErrModelNotReady, "vision model is not installed", map[string]any{"modelKey": key})
}
func (s *Service) runPixAITag(ctx context.Context, imgPath string, preferGPU bool) ([]contract.AssetTagScore, string, error) {
	if s.worker == nil {
		return nil, "", diag.NewFault(contract.ErrWorkerUnavailable, "visionworker client unavailable", nil)
	}
	pixSpec, pixPath, err := s.resolveModel(ctx, "pixai_onnx", "pixai-tagger-v1.0/model_fp16.onnx")
	if err != nil {
		return nil, "", err
	}
	_, cfgPath, err := s.resolveModel(ctx, "pixai_config", "pixai-tagger-v1.0/config.json")
	if err != nil {
		return nil, "", err
	}
	tagPrefs := s.cfg.Prefs().Vision.Tagging
	req := visionworker.TagRequest{ImagePath: imgPath, ModelPath: pixPath, ConfigPath: cfgPath, RawThreshold: tagPrefs.RawThreshold, GeneralThreshold: tagPrefs.GeneralThreshold, PreferGPU: preferGPU, AllowDirectML: true}
	if pixSpec.InputSide > 0 {
		v := pixSpec.InputSide
		req.InputSide = &v
	}
	if pixSpec.NumClasses > 0 {
		v := pixSpec.NumClasses
		req.NumClasses = &v
	}
	res, err := s.worker.Tag(ctx, req, nil)
	if err != nil {
		return nil, "", err
	}
	provider := strings.Join(res.ProvidersUsed, ",")
	if provider == "" {
		provider = "CPUExecutionProvider"
	}
	return flattenTagCategories(res.Categories), provider, nil
}
func (s *Service) syncAssetsAutoTags(ctx context.Context, sha string, tags []contract.AssetTagScore) error {
	if s.deps.Assets == nil {
		return nil
	}
	if err := s.deps.Assets.SyncAutoTags(ctx, sha, tags); err != nil && diag.CodeOf(err) != contract.ErrNotFound {
		return err
	}
	return nil
}
func (s *Service) syncAssetsPalettes(ctx context.Context, sha string, palettes []contract.AssetPalette) error {
	if s.deps.Assets == nil || len(palettes) == 0 {
		return nil
	}
	if err := s.deps.Assets.SyncPalettes(ctx, sha, palettes); err != nil && diag.CodeOf(err) != contract.ErrNotFound {
		return err
	}
	return nil
}
func (s *Service) ensurePixAITags(ctx context.Context, _ auth.Access, sha, imgPath string, preferGPU bool) ([]contract.AssetTagScore, error) {
	if existing, err := s.readStoredAutoTags(ctx, sha); err == nil && len(existing) > 0 {
		_ = s.syncAssetsAutoTags(ctx, sha, existing)
		return existing, nil
	}
	tags, provider, err := s.runPixAITag(ctx, imgPath, preferGPU)
	if err != nil {
		return nil, err
	}
	now := formatTS(time.Now().UTC())
	if err := s.work.Change(ctx, func(c *work.Change) error {
		return persistVisionTagsTx(ctx, c.Tx(), sha, provider, false, "", now, tags)
	}); err != nil {
		return nil, err
	}
	if err := s.syncAssetsAutoTags(ctx, sha, tags); err != nil {
		return nil, err
	}
	return tags, nil
}
func (s *Service) Analyze(ctx context.Context, _ auth.Access, in contract.VisionAnalyzeInput) (contract.VisionAnalyzeOutput, error) {
	sha := strings.ToLower(strings.TrimSpace(in.SHA256))
	if sha == "" {
		return contract.VisionAnalyzeOutput{}, diag.NewFault(contract.ErrValidation, "sha256 is required", nil)
	}
	s.syncWorkerOptions()
	imgPath, err := s.resolveImagePath(ctx, sha)
	if err != nil {
		return contract.VisionAnalyzeOutput{}, err
	}
	tags, provider, err := s.runPixAITag(ctx, imgPath, in.PreferGPU)
	if err != nil {
		return contract.VisionAnalyzeOutput{}, err
	}
	var hasMask bool
	var maskSHA, maskPath string
	if u2Spec, u2Path, u2Err := s.resolveModel(ctx, "u2net", "u2net/u2net.onnx"); u2Err == nil {
		outMask := filepath.Join(s.dataDir, "assets", "masks", sha+".png")
		if os.MkdirAll(filepath.Dir(outMask), 0o700) == nil {
			mReq := visionworker.SubjectMaskRequest{ImagePath: imgPath, ModelPath: u2Path, OutputMaskPath: outMask}
			if u2Spec.InputSide > 0 {
				v := u2Spec.InputSide
				mReq.InputSide = &v
			}
			if _, mErr := s.worker.SubjectMask(ctx, mReq, nil); mErr == nil {
				maskPath, hasMask = outMask, true
				if s.blobs != nil {
					if mSha, _, bErr := s.blobs.PutFile(outMask); bErr == nil {
						maskSHA = mSha
					}
				}
			}
		}
	}
	palettes := s.computePalettes(ctx, imgPath, maskPath, 1.0/2.0, s.defaultPaletteCount())
	if len(palettes) > 0 {
		_ = s.persistPalettesFile(sha, palettes)
	}
	lvl, score := s.evaluateTagSafety(tags)
	sig, now, resRef := s.ThresholdSignature(), formatTS(time.Now().UTC()), &contract.ResourceRef{Kind: contract.ResAsset, ID: sha}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if err := persistVisionTagsTx(ctx, c.Tx(), sha, provider, hasMask, maskSHA, now, tags); err != nil {
			return err
		}
		if _, err := c.Tx().ExecContext(ctx, `INSERT INTO media_nsfw_cache (sha256, threshold_sig, level, score, source, evaluated_at) VALUES (?, ?, ?, ?, 'pixai', ?) ON CONFLICT(sha256, threshold_sig) DO UPDATE SET level = excluded.level, score = excluded.score, source = excluded.source, evaluated_at = excluded.evaluated_at`,
			sha, sig, string(lvl), score, now); err != nil {
			return err
		}
		c.Emit(contract.EventResourceChanged{Resource: *resRef, Action: "updated"}, []string{"vision", "assets"}, resRef, contract.SensMetadata)
		return nil
	}); err != nil {
		return contract.VisionAnalyzeOutput{}, err
	}
	if err := s.syncAssetsAutoTags(ctx, sha, tags); err != nil {
		return contract.VisionAnalyzeOutput{}, err
	}
	if err := s.syncAssetsPalettes(ctx, sha, palettes); err != nil {
		return contract.VisionAnalyzeOutput{}, err
	}
	return contract.VisionAnalyzeOutput{SHA256: sha, Provider: provider, AutoTags: tags, Palettes: palettes, HasMask: hasMask, MaskSHA256: maskSHA}, nil
}
func persistVisionTagsTx(ctx context.Context, tx *sql.Tx, sha, provider string, hasMask bool, maskSHA, now string, tags []contract.AssetTagScore) error {
	maskInt := 0
	if hasMask {
		maskInt = 1
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO vision_analyses (sha256, analyzed_at, provider, has_fg_mask, mask_blob_sha256) VALUES (?, ?, ?, ?, ?) ON CONFLICT(sha256) DO UPDATE SET analyzed_at = excluded.analyzed_at, provider = excluded.provider, has_fg_mask = excluded.has_fg_mask, mask_blob_sha256 = excluded.mask_blob_sha256`,
		sha, now, provider, maskInt, maskSHA); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM vision_tags WHERE sha256 = ?`, sha); err != nil {
		return err
	}
	for _, ts := range tags {
		if _, err := tx.ExecContext(ctx, `INSERT INTO vision_tags (sha256, category, tag, score) VALUES (?, ?, ?, ?)`, sha, ts.Category, ts.Tag, ts.Score); err != nil {
			return err
		}
	}
	return nil
}
func flattenTagCategories(categories map[string]map[string]float64) []contract.AssetTagScore {
	out := []contract.AssetTagScore{}
	for cat, entries := range categories {
		for tag, sc := range entries {
			out = append(out, contract.AssetTagScore{Category: cat, Tag: tag, Score: sc})
		}
	}
	slices.SortFunc(out, func(a, b contract.AssetTagScore) int {
		if a.Score != b.Score {
			return cmp.Compare(b.Score, a.Score)
		}
		return strings.Compare(a.Tag, b.Tag)
	})
	return out
}
func (s *Service) readStoredAutoTags(ctx context.Context, sha string) ([]contract.AssetTagScore, error) {
	out := []contract.AssetTagScore{}
	err := s.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		rows, err := q.QueryContext(rctx, `SELECT category, tag, score FROM vision_tags WHERE sha256 = ? ORDER BY score DESC, tag ASC`, sha)
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var item contract.AssetTagScore
			if err := rows.Scan(&item.Category, &item.Tag, &item.Score); err != nil {
				return err
			}
			out = append(out, item)
		}
		return rows.Err()
	})
	return out, err
}
func canonicalVisionTagKey(raw string) string {
	return strings.Join(strings.Fields(strings.ToLower(strings.TrimSpace(raw))), "_")
}
func (s *Service) ReadEffectiveTags(ctx context.Context, sha string) ([]string, error) {
	sha = strings.ToLower(strings.TrimSpace(sha))
	autoTags, err := s.readStoredAutoTags(ctx, sha)
	if err != nil {
		return nil, err
	}
	var userTags []contract.AssetUserTag
	if s.deps.Assets != nil {
		if tv, tErr := s.deps.Assets.ReadTags(ctx, sha); tErr == nil {
			userTags = tv.UserTags
			if len(autoTags) == 0 && len(tv.AutoTags) > 0 {
				autoTags = tv.AutoTags
			}
		} else if ut, uErr := s.deps.Assets.ReadUserTags(ctx, sha); uErr == nil {
			userTags = ut
		}
	}
	removed := map[string]bool{}
	var added []string
	for _, ut := range userTags {
		key := canonicalVisionTagKey(ut.Tag)
		if key == "" {
			continue
		}
		switch ut.State {
		case "removed":
			removed[key] = true
		case "added":
			added = append(added, key)
		}
	}
	seen, out := map[string]bool{}, []string{}
	for _, ts := range autoTags {
		if strings.HasPrefix(strings.ToLower(ts.Category), "rating") || strings.HasPrefix(strings.ToLower(ts.Tag), "rating:") {
			continue
		}
		key := canonicalVisionTagKey(ts.Tag)
		if key != "" && !removed[key] && !seen[key] {
			seen[key], out = true, append(out, key)
		}
	}
	for _, key := range added {
		if !removed[key] && !seen[key] {
			seen[key], out = true, append(out, key)
		}
	}
	return out, nil
}
func (s *Service) DetectWatermarks(ctx context.Context, _ auth.Access, in contract.VisionWatermarkDetectInput) (contract.VisionWatermarkView, error) {
	sha := strings.ToLower(strings.TrimSpace(in.SHA256))
	if sha == "" {
		return contract.VisionWatermarkView{}, diag.NewFault(contract.ErrValidation, "sha256 is required", nil)
	}
	if s.worker == nil {
		return contract.VisionWatermarkView{}, diag.NewFault(contract.ErrWorkerUnavailable, "visionworker client unavailable", nil)
	}
	s.syncWorkerOptions()
	imgPath, err := s.resolveImagePath(ctx, sha)
	if err != nil {
		return contract.VisionWatermarkView{}, err
	}
	wmSpec, wmPath, err := s.resolveModel(ctx, "watermark_detector", "watermark/yolo11.onnx")
	if err != nil {
		return contract.VisionWatermarkView{}, err
	}
	wmPrefs := s.cfg.Prefs().Vision.Watermark
	req := visionworker.DetectWatermarksRequest{ImagePath: imgPath, ModelPath: wmPath, ConfidenceMin: wmPrefs.ConfidenceMin, MaxRegions: wmPrefs.MaxRegions, PreferGPU: in.PreferGPU, AllowDirectML: true}
	if wmSpec.FullSide > 0 {
		v := wmSpec.FullSide
		req.FullSide = &v
	}
	if wmSpec.CropSide > 0 {
		v := wmSpec.CropSide
		req.CropSide = &v
	}
	res, err := s.worker.DetectWatermarks(ctx, req, nil)
	if err != nil {
		return contract.VisionWatermarkView{}, err
	}
	candidates := make([]contract.WatermarkRect, 0, len(res.Boxes))
	for _, b := range res.Boxes {
		candidates = append(candidates, contract.WatermarkRect{X: b.X, Y: b.Y, W: b.W, H: b.H, Confidence: b.Confidence})
	}
	existing, _ := s.readWatermarksView(ctx, sha)
	return s.persistWatermarks(ctx, sha, existing.Confirmed, candidates, false, []string{"vision", "assets"})
}
func (s *Service) UpdateWatermarks(ctx context.Context, _ auth.Access, in contract.VisionWatermarkUpdateInput) (contract.VisionWatermarkView, error) {
	sha := strings.ToLower(strings.TrimSpace(in.SHA256))
	if sha == "" {
		return contract.VisionWatermarkView{}, diag.NewFault(contract.ErrValidation, "sha256 is required", nil)
	}
	normalized := make([]contract.WatermarkRect, 0, len(in.Confirmed))
	for _, r := range in.Confirmed {
		if err := validateWatermarkRect(r); err != nil {
			return contract.VisionWatermarkView{}, err
		}
		normalized = append(normalized, r)
	}
	existing, _ := s.readWatermarksView(ctx, sha)
	return s.persistWatermarks(ctx, sha, normalized, existing.Candidates, true, []string{"vision", "assets", "lora"})
}
func (s *Service) persistWatermarks(ctx context.Context, sha string, confirmed, candidates []contract.WatermarkRect, updateConfirmed bool, topics []string) (contract.VisionWatermarkView, error) {
	if confirmed == nil {
		confirmed = []contract.WatermarkRect{}
	}
	if candidates == nil {
		candidates = []contract.WatermarkRect{}
	}
	confBytes, err := json.Marshal(confirmed)
	if err != nil {
		return contract.VisionWatermarkView{}, err
	}
	candBytes, err := json.Marshal(candidates)
	if err != nil {
		return contract.VisionWatermarkView{}, err
	}
	colClause := "candidates_json = excluded.candidates_json"
	if updateConfirmed {
		colClause = "confirmed_json = excluded.confirmed_json"
	}
	now, resRef := formatTS(time.Now().UTC()), &contract.ResourceRef{Kind: contract.ResAsset, ID: sha}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(ctx,
			`INSERT INTO watermark_detections (sha256, confirmed_json, candidates_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(sha256) DO UPDATE SET `+colClause+`, updated_at = excluded.updated_at`,
			sha, string(confBytes), string(candBytes), now); err != nil {
			return err
		}
		c.Emit(contract.EventResourceChanged{Resource: *resRef, Action: "updated"}, topics, resRef, contract.SensMetadata)
		return nil
	}); err != nil {
		return contract.VisionWatermarkView{}, err
	}
	return contract.VisionWatermarkView{SHA256: sha, Confirmed: confirmed, Candidates: candidates}, nil
}
func validateWatermarkRect(r contract.WatermarkRect) error {
	for _, v := range []float64{r.X, r.Y, r.W, r.H} {
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return diag.NewFault(contract.ErrValidation, "watermark rect coordinates must be finite", nil)
		}
	}
	if r.X < 0.0 || r.Y < 0.0 || r.W <= 0.0 || r.H <= 0.0 || r.X+r.W > 1.0 || r.Y+r.H > 1.0 {
		return diag.NewFault(contract.ErrValidation, "watermark rect must lie within normalized [0, 1] bounds", nil)
	}
	return nil
}
func (s *Service) readWatermarksView(ctx context.Context, sha string) (contract.VisionWatermarkView, error) {
	out := contract.VisionWatermarkView{SHA256: sha, Confirmed: []contract.WatermarkRect{}, Candidates: []contract.WatermarkRect{}}
	err := s.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		var confRaw, candRaw string
		err := q.QueryRowContext(rctx, `SELECT confirmed_json, candidates_json FROM watermark_detections WHERE sha256 = ?`, sha).Scan(&confRaw, &candRaw)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		_ = json.Unmarshal([]byte(confRaw), &out.Confirmed)
		_ = json.Unmarshal([]byte(candRaw), &out.Candidates)
		if out.Confirmed == nil {
			out.Confirmed = []contract.WatermarkRect{}
		}
		if out.Candidates == nil {
			out.Candidates = []contract.WatermarkRect{}
		}
		return nil
	})
	return out, err
}

// ReadWatermarksView returns confirmed and candidate watermark rectangles for sha.
func (s *Service) ReadWatermarksView(ctx context.Context, sha string) (contract.VisionWatermarkView, error) {
	return s.readWatermarksView(ctx, strings.ToLower(strings.TrimSpace(sha)))
}

func (s *Service) ReadWatermarkRects(ctx context.Context, sha string) ([]contract.WatermarkRect, error) {
	v, err := s.readWatermarksView(ctx, strings.ToLower(strings.TrimSpace(sha)))
	return v.Confirmed, err
}

// ReadCharacterColors returns persisted character color roles for sha.
func (s *Service) ReadCharacterColors(ctx context.Context, sha string) ([]contract.CharacterColor, error) {
	sha = strings.ToLower(strings.TrimSpace(sha))
	colors := []contract.CharacterColor{}
	err := s.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		rows, err := q.QueryContext(rctx, `SELECT role, hex, ratio FROM character_colors WHERE sha256 = ? ORDER BY position ASC`, sha)
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var col contract.CharacterColor
			if err := rows.Scan(&col.Role, &col.Hex, &col.Ratio); err != nil {
				return err
			}
			colors = append(colors, col)
		}
		return rows.Err()
	})
	return colors, err
}

// HasSubjectMask reports whether vision analysis recorded a foreground subject mask for sha.
func (s *Service) HasSubjectMask(ctx context.Context, sha string) (bool, error) {
	sha = strings.ToLower(strings.TrimSpace(sha))
	var hasMaskInt int
	err := s.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		err := q.QueryRowContext(rctx, `SELECT has_fg_mask FROM vision_analyses WHERE sha256 = ?`, sha).Scan(&hasMaskInt)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		return err
	})
	return hasMaskInt != 0, err
}

func (s *Service) ExtractCharacterColors(ctx context.Context, _ auth.Access, in contract.VisionCharacterColorsInput) (contract.VisionCharacterColorsOutput, error) {
	sha := strings.ToLower(strings.TrimSpace(in.SHA256))
	if sha == "" {
		return contract.VisionCharacterColorsOutput{}, diag.NewFault(contract.ErrValidation, "sha256 is required", nil)
	}
	if s.worker == nil {
		return contract.VisionCharacterColorsOutput{}, diag.NewFault(contract.ErrWorkerUnavailable, "visionworker client unavailable", nil)
	}
	s.syncWorkerOptions()
	imgPath, err := s.resolveImagePath(ctx, sha)
	if err != nil {
		return contract.VisionCharacterColorsOutput{}, err
	}
	colPrefs := s.cfg.Prefs().Vision.Colors
	hexColors, err := s.worker.ExtractCharacterColors(ctx, visionworker.CharacterColorsRequest{ImagePath: imgPath, MaxColors: colPrefs.MaxColors, FamilyThreshold: colPrefs.FamilyThreshold, JND: colPrefs.Jnd}, nil)
	if err != nil {
		return contract.VisionCharacterColorsOutput{}, err
	}
	roles := []string{"primary", "secondary", "accent"}
	colors := make([]contract.CharacterColor, 0, len(hexColors))
	baseRatio := 1.0 / float64(max(1, len(hexColors)))
	for idx, hx := range hexColors {
		role := "accent"
		if idx < len(roles) {
			role = roles[idx]
		}
		colors = append(colors, contract.CharacterColor{Role: role, Hex: strings.ToUpper(strings.TrimSpace(hx)), Ratio: baseRatio})
	}
	resRef := &contract.ResourceRef{Kind: contract.ResAsset, ID: sha}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(ctx, `DELETE FROM character_colors WHERE sha256 = ?`, sha); err != nil {
			return err
		}
		for pos, col := range colors {
			if _, err := c.Tx().ExecContext(ctx, `INSERT INTO character_colors (sha256, position, role, hex, ratio) VALUES (?, ?, ?, ?, ?)`,
				sha, pos, col.Role, col.Hex, col.Ratio); err != nil {
				return err
			}
		}
		c.Emit(contract.EventResourceChanged{Resource: *resRef, Action: "updated"}, []string{"vision", "assets"}, resRef, contract.SensMetadata)
		return nil
	}); err != nil {
		return contract.VisionCharacterColorsOutput{}, err
	}
	return contract.VisionCharacterColorsOutput{SHA256: sha, Colors: colors}, nil
}
func (s *Service) RecomputePalette(ctx context.Context, _ auth.Access, in contract.VisionPaletteRecomputeInput) (contract.VisionPaletteRecomputeOutput, error) {
	sha := strings.ToLower(strings.TrimSpace(in.SHA256))
	if sha == "" {
		return contract.VisionPaletteRecomputeOutput{}, diag.NewFault(contract.ErrValidation, "sha256 is required", nil)
	}
	if s.worker == nil {
		return contract.VisionPaletteRecomputeOutput{}, diag.NewFault(contract.ErrWorkerUnavailable, "visionworker client unavailable", nil)
	}
	s.syncWorkerOptions()
	imgPath, err := s.resolveImagePath(ctx, sha)
	if err != nil {
		return contract.VisionPaletteRecomputeOutput{}, err
	}
	thresh := in.MaskThreshold
	if thresh <= 0.0 || thresh > 1.0 {
		thresh = 1.0 / 2.0
	}
	count := in.ColorCount
	if count <= 0 {
		count = s.defaultPaletteCount()
	}
	var maskPath string
	if in.UseSubjectMask {
		if cand := filepath.Join(s.dataDir, "assets", "masks", sha+".png"); func() bool { st, e := os.Stat(cand); return e == nil && !st.IsDir() }() {
			maskPath = cand
		}
	}
	palettes := s.computePalettes(ctx, imgPath, maskPath, thresh, count)
	if len(palettes) == 0 {
		return contract.VisionPaletteRecomputeOutput{}, diag.NewFault(contract.ErrUpstream, "failed to compute oklab palette", nil)
	}
	if err := s.persistPalettesFile(sha, palettes); err != nil {
		return contract.VisionPaletteRecomputeOutput{}, err
	}
	if err := s.syncAssetsPalettes(ctx, sha, palettes); err != nil {
		return contract.VisionPaletteRecomputeOutput{}, err
	}
	return contract.VisionPaletteRecomputeOutput{SHA256: sha, Palettes: palettes}, nil
}
func (s *Service) defaultPaletteCount() int {
	if n := s.cfg.Prefs().Studio.Preview.MaxColors; n >= 1 {
		return n
	}
	return 1 << 2
}
func (s *Service) computePalettes(ctx context.Context, imgPath, maskPath string, thresh float64, count int) []contract.AssetPalette {
	var palettes []contract.AssetPalette
	if fullRes, err := s.worker.Oklab(ctx, visionworker.OklabRequest{ImagePath: imgPath, Threshold: thresh, ColorCount: count}, nil); err == nil {
		palettes = append(palettes, mapOklabPalette(fullRes))
	}
	if maskPath != "" {
		mp := maskPath
		if subRes, err := s.worker.Oklab(ctx, visionworker.OklabRequest{ImagePath: imgPath, MaskPath: &mp, Threshold: thresh, ColorCount: count}, nil); err == nil {
			palettes = append(palettes, mapOklabPalette(subRes))
		}
	}
	return palettes
}
func mapOklabPalette(res visionworker.OklabResult) contract.AssetPalette {
	swatches := make([]contract.PaletteSwatch, 0, len(res.Swatches))
	for _, sw := range res.Swatches {
		swatches = append(swatches, contract.PaletteSwatch{Hex: sw.Hex, Ratio: sw.Fraction})
	}
	return contract.AssetPalette{IsSubject: res.IsSubject, Coverage: res.Coverage, AverageHex: res.AverageHex, SelectedAverageHex: res.SelectedAverageHex, Swatches: swatches}
}
func (s *Service) persistPalettesFile(sha string, palettes []contract.AssetPalette) error {
	if s.dataDir == "" {
		return nil
	}
	raw, err := json.Marshal(palettes)
	if err != nil {
		return err
	}
	return store.CommitBytes(filepath.Join(s.dataDir, "assets", "palettes", sha+".json"), raw)
}
func (s *Service) Unload(ctx context.Context, _ auth.Access, in contract.VisionUnloadInput) (contract.VisionUnloadOutput, error) {
	if s.worker == nil {
		return contract.VisionUnloadOutput{Unloaded: []string{}}, nil
	}
	unloaded, err := s.worker.Unload(ctx, in.ModelKind)
	if err != nil {
		return contract.VisionUnloadOutput{}, err
	}
	return contract.VisionUnloadOutput{Unloaded: unloaded}, nil
}
func (s *Service) AnalyzeBatch(ctx context.Context, shas []string, preferGPU bool) error {
	for _, sha := range shas {
		if _, err := s.Analyze(ctx, auth.Access{}, contract.VisionAnalyzeInput{SHA256: sha, PreferGPU: preferGPU}); err != nil {
			return err
		}
	}
	return nil
}
func (s *Service) DetectWatermarksBatch(ctx context.Context, shas []string, preferGPU bool) error {
	for _, sha := range shas {
		if _, err := s.DetectWatermarks(ctx, auth.Access{}, contract.VisionWatermarkDetectInput{SHA256: sha, PreferGPU: preferGPU}); err != nil {
			return err
		}
	}
	return nil
}
