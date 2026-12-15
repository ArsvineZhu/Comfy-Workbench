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
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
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

	vocabMu     sync.Mutex
	vocabLoaded bool
	vocabKey    string
	vocabPath   string
	vocabMtime  int64
	vocabSize   int64
	vocabHash   string
	vocabCached nsfwVocabulary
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
	prefs := s.cfg.Prefs().Vision.Worker
	visTun := s.cfg.Tuning().Vision.Worker
	tun := s.cfg.Tuning().External
	opts := s.worker.Options()
	opts.IdleTimeout = prefs.IdleTimeout
	opts.CVTimeout = prefs.CvTimeout
	opts.ShutdownGrace = visTun.ShutdownGrace
	opts.StderrLimit = tun.Process.StderrRing << 10
	opts.RPCTimeout = tun.Worker.RpcTimeout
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

func (s *Service) resolveRepoOrDataFile(relPath string) (string, os.FileInfo) {
	clean := strings.TrimSpace(relPath)
	if clean == "" || hasParentTraversal(clean) {
		return "", nil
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
				if st, err := os.Stat(clean); err == nil && !st.IsDir() {
					return clean, st
				}
			}
		}
		return "", nil
	}
	for _, root := range roots {
		p := filepath.Join(root, clean)
		if isPathWithinRoot(root, p) {
			if st, err := os.Stat(p); err == nil && !st.IsDir() {
				return p, st
			}
		}
	}
	return "", nil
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
	rawThresh := s.cfg.Tuning().Vision.Tagging.RawThreshold
	req := visionworker.TagRequest{ImagePath: imgPath, ModelPath: pixPath, ConfigPath: cfgPath, RawThreshold: rawThresh, GeneralThreshold: tagPrefs.GeneralThreshold, PreferGPU: preferGPU, AllowDirectML: true}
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

func (s *Service) Analyze(ctx context.Context, access auth.Access, in contract.VisionAnalyzeInput) (contract.VisionAnalyzeOutput, error) {
	sha := strings.ToLower(strings.TrimSpace(in.SHA256))
	if sha == "" {
		return contract.VisionAnalyzeOutput{}, diag.NewFault(contract.ErrValidation, "sha256 is required", nil)
	}
	if s.worker == nil {
		return contract.VisionAnalyzeOutput{}, diag.NewFault(contract.ErrWorkerUnavailable, "visionworker client unavailable", nil)
	}
	s.syncWorkerOptions()
	imgPath, err := s.resolveImagePath(ctx, sha)
	if err != nil {
		return contract.VisionAnalyzeOutput{}, err
	}

	var skippedSteps []string
	var tags []contract.AssetTagScore
	var provider string
	tags, provider, pixErr := s.runPixAITag(ctx, imgPath, in.PreferGPU)
	if pixErr != nil {
		if diag.CodeOf(pixErr) != contract.ErrModelNotReady {
			return contract.VisionAnalyzeOutput{}, pixErr
		}
		skippedSteps = append(skippedSteps, "pixai")
	}

	var hasMask, u2Ready bool
	var maskSHA, maskPath string
	if u2Spec, u2Path, u2Err := s.resolveModel(ctx, "u2net", "u2net/u2net.onnx"); u2Err != nil {
		if diag.CodeOf(u2Err) != contract.ErrModelNotReady {
			return contract.VisionAnalyzeOutput{}, u2Err
		}
		skippedSteps = append(skippedSteps, "u2net")
	} else {
		u2Ready = true
		outMask := filepath.Join(s.dataDir, "assets", "masks", sha+".png")
		if os.MkdirAll(filepath.Dir(outMask), 0o700) == nil {
			mReq := visionworker.SubjectMaskRequest{ImagePath: imgPath, ModelPath: u2Path, OutputMaskPath: outMask}
			if u2Spec.InputSide > 0 {
				v := u2Spec.InputSide
				mReq.InputSide = &v
			}
			if _, mErr := s.worker.SubjectMask(ctx, mReq, nil); mErr == nil {
				maskPath = outMask
				hasMask = true
				if s.blobs != nil {
					if mSha, _, bErr := s.blobs.PutFile(outMask); bErr == nil {
						maskSHA = mSha
					}
				}
			}
		}
	}

	var wmReady bool
	var wmCandidates []contract.WatermarkRect
	if _, _, wmErr := s.resolveModel(ctx, "watermark_detector", "watermark/yolo11.onnx"); wmErr != nil {
		if diag.CodeOf(wmErr) != contract.ErrModelNotReady {
			return contract.VisionAnalyzeOutput{}, wmErr
		}
		skippedSteps = append(skippedSteps, "watermark")
	} else {
		wmReady = true
		if wmView, wErr := s.DetectWatermarks(ctx, access, contract.VisionWatermarkDetectInput{SHA256: sha, PreferGPU: in.PreferGPU}); wErr == nil {
			wmCandidates = wmView.Candidates
		}
	}

	if pixErr != nil && !u2Ready && !wmReady {
		return contract.VisionAnalyzeOutput{}, diag.NewFault(contract.ErrModelNotReady, "no vision models are installed", map[string]any{"missing": skippedSteps})
	}

	palettes := s.computePalettes(ctx, imgPath, maskPath, 1.0/2.0, s.defaultPaletteCount())
	if len(palettes) > 0 {
		_ = s.persistPalettesFile(sha, palettes)
	}
	var charColors []contract.CharacterColor
	if ccOut, ccErr := s.ExtractCharacterColors(ctx, access, contract.VisionCharacterColorsInput{SHA256: sha}); ccErr == nil {
		charColors = ccOut.Colors
	}

	var lvl contract.SafetyLevel
	var score float64
	var safetySource contract.SafetySource
	if pixErr == nil {
		lvl, score = s.evaluateTagSafety(tags)
		safetySource = contract.SafetySourcePixAI
	} else {
		if fLvl, fScore, fErr := s.fastScreenFile(imgPath); fErr == nil {
			lvl, score, safetySource = fLvl, fScore, contract.SafetySourceFast
		}
	}
	sig := s.ThresholdSignature()
	now := formatTS(time.Now().UTC())
	resRef := &contract.ResourceRef{Kind: contract.ResAsset, ID: sha}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if pixErr == nil {
			if err := persistVisionTagsTx(ctx, c.Tx(), sha, provider, hasMask, maskSHA, now, tags); err != nil {
				return err
			}
		} else if hasMask {
			if _, mErr := c.Tx().ExecContext(ctx, `INSERT INTO vision_analyses (sha256, analyzed_at, provider, has_fg_mask, mask_blob_sha256) VALUES (?, ?, '', 1, ?) ON CONFLICT(sha256) DO UPDATE SET has_fg_mask = 1, mask_blob_sha256 = excluded.mask_blob_sha256, analyzed_at = excluded.analyzed_at`,
				sha, now, maskSHA); mErr != nil {
				return mErr
			}
		}
		if safetySource != "" {
			if _, err := c.Tx().ExecContext(ctx, `INSERT INTO media_nsfw_cache (sha256, threshold_sig, level, score, source, evaluated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(sha256, threshold_sig) DO UPDATE SET level = excluded.level, score = excluded.score, source = excluded.source, evaluated_at = excluded.evaluated_at WHERE media_nsfw_cache.source != 'pixai' OR excluded.source = 'pixai'`,
				sha, sig, string(lvl), score, string(safetySource), now); err != nil {
				return err
			}
		}
		c.Emit(contract.EventResourceChanged{Resource: *resRef, Action: "updated"}, []string{"vision", "assets"}, resRef, contract.SensMetadata)
		return nil
	}); err != nil {
		return contract.VisionAnalyzeOutput{}, err
	}
	if pixErr == nil {
		if err := s.syncAssetsAutoTags(ctx, sha, tags); err != nil {
			return contract.VisionAnalyzeOutput{}, err
		}
	}
	if err := s.syncAssetsPalettes(ctx, sha, palettes); err != nil {
		return contract.VisionAnalyzeOutput{}, err
	}
	safetyView, _ := s.ResolveSafety(ctx, sha)
	if tags == nil {
		tags = []contract.AssetTagScore{}
	}
	if palettes == nil {
		palettes = []contract.AssetPalette{}
	}
	return contract.VisionAnalyzeOutput{
		SHA256:              sha,
		Provider:            provider,
		AutoTags:            tags,
		Palettes:            palettes,
		HasMask:             hasMask,
		MaskSHA256:          maskSHA,
		Safety:              safetyView,
		WatermarkCandidates: wmCandidates,
		CharacterColors:     charColors,
		SkippedSteps:        skippedSteps,
	}, nil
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
	seen := map[string]bool{}
	out := []string{}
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
