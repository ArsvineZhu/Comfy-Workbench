package vision

import (
	"comfy-workbench/internal/adapter/visionworker"
	"comfy-workbench/internal/auth"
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
	"strings"
	"time"
)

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
	wmTuning := s.cfg.Tuning().Vision.Watermark
	req := visionworker.DetectWatermarksRequest{ImagePath: imgPath, ModelPath: wmPath, ConfidenceMin: wmPrefs.ConfidenceMin, MaxRegions: wmTuning.MaxRegions, PreferGPU: in.PreferGPU, AllowDirectML: true}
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
	now := formatTS(time.Now().UTC())
	resRef := &contract.ResourceRef{Kind: contract.ResAsset, ID: sha}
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
	colTuning := s.cfg.Tuning().Vision.Colors
	hexColors, err := s.worker.ExtractCharacterColors(ctx, visionworker.CharacterColorsRequest{ImagePath: imgPath, MaxColors: colPrefs.MaxColors, FamilyThreshold: colTuning.FamilyThreshold, JND: colTuning.Jnd}, nil)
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
	if n := s.cfg.Tuning().Studio.Preview.MaxColors; n >= 1 {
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
