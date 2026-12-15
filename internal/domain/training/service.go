package training

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	jobKindColabTrain         = "lora.colab.train"
	defaultTrainingSQLInChunk = 0x100
)

type imgDims struct {
	w int
	h int
}

// Service implements LoRA/LoCon project management, dHash/bucket dataset auditing,
// CIE Lab color calibration, RGBA masked dataset preparation, and VRAM-aware planning.
type Service struct {
	dataDir  string
	repoRoot string
	db       *store.DB
	blobs    *store.Blobs
	work     *work.Engine
	cfg      *config.Handle
	deps     Deps
}

func New(dataDir, repoRoot string, db *store.DB, blobs *store.Blobs, workEngine *work.Engine, cfg *config.Handle, deps Deps) *Service {
	svc := &Service{
		dataDir:  dataDir,
		repoRoot: repoRoot,
		db:       db,
		blobs:    blobs,
		work:     workEngine,
		cfg:      cfg,
		deps:     deps,
	}
	if workEngine != nil {
		workEngine.RegisterJob(work.JobKind{
			Name:   jobKindColabTrain,
			Domain: contract.DomainRemoteSession,
			Run:    svc.runColabTrainJob,
		})
	}
	return svc
}

func (s *Service) sqlInChunk() int {
	if s.cfg != nil {
		if n := s.cfg.Tuning().Store.SqlInChunk; n > 0 {
			return n
		}
	}
	return defaultTrainingSQLInChunk
}

func formatTS(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

func parseTS(raw string) time.Time {
	t, _ := time.Parse(time.RFC3339Nano, raw)
	return t
}

func nextRevision(seed string) string {
	var nonce [1 << 3]byte
	_, _ = rand.Read(nonce[:])
	h := sha256.New()
	_, _ = h.Write([]byte(seed))
	_, _ = h.Write(nonce[:])
	return hex.EncodeToString(h.Sum(nil))[:1<<4]
}

func (s *Service) readWordFile(relPath string) []byte {
	clean := strings.TrimSpace(relPath)
	if clean == "" || contract.HasParentTraversal(clean) {
		return nil
	}
	var candidates []string
	if filepath.IsAbs(clean) {
		if contract.IsWithinRoot(s.dataDir, clean) || contract.IsWithinRoot(s.repoRoot, clean) {
			candidates = append(candidates, clean)
		}
	} else {
		if s.dataDir != "" {
			if p := filepath.Join(s.dataDir, clean); contract.IsWithinRoot(s.dataDir, p) {
				candidates = append(candidates, p)
			}
		}
		if s.repoRoot != "" {
			if p := filepath.Join(s.repoRoot, clean); contract.IsWithinRoot(s.repoRoot, p) {
				candidates = append(candidates, p)
			}
		}
	}
	for _, p := range candidates {
		if raw, err := os.ReadFile(p); err == nil {
			return raw
		}
	}
	return nil
}

func (s *Service) loadWordSet(relPath string) map[string]bool {
	out := map[string]bool{}
	for _, line := range strings.Split(string(s.readWordFile(relPath)), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if norm := normalizeTagToken(trimmed); norm != "" {
			out[norm] = true
		}
	}
	return out
}

func (s *Service) buildBlacklistSet(cfg contract.LoraProjectConfig) map[string]bool {
	set := s.loadWordSet("data/training/tag_blacklist.txt")
	for _, extra := range cfg.ExtraBlacklist {
		if norm := normalizeTagToken(extra); norm != "" {
			set[norm] = true
		}
	}
	for _, keep := range cfg.KeepTags {
		if norm := normalizeTagToken(keep); norm != "" {
			delete(set, norm)
		}
	}
	return set
}

func (s *Service) ListProjects(ctx context.Context, _ auth.Access) ([]contract.LoraProjectSummary, error) {
	list := []contract.LoraProjectSummary{}
	err := s.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		rows, err := q.QueryContext(rctx, `SELECT p.name, p.preset, p.base_model, p.prediction_type, p.trigger_word, p.revision, p.created_at, p.updated_at, COUNT(i.sha256), COALESCE(SUM(CASE WHEN i.excluded = 1 THEN 1 ELSE 0 END), 0) FROM lora_projects p LEFT JOIN lora_project_items i ON i.project_name = p.name GROUP BY p.name ORDER BY p.updated_at DESC, p.name ASC`)
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var sum contract.LoraProjectSummary
			var createdAt string
			var updated string
			if err := rows.Scan(&sum.Name, &sum.Preset, &sum.BaseModel, &sum.PredictionType, &sum.TriggerWord, &sum.Revision, &createdAt, &updated, &sum.ItemCount, &sum.ExcludedCount); err != nil {
				return err
			}
			sum.CreatedAt = parseTS(createdAt)
			sum.UpdatedAt = parseTS(updated)
			list = append(list, sum)
		}
		return rows.Err()
	})
	return list, err
}

func (s *Service) loadBatchAssetDimensionsQ(ctx context.Context, q store.Querier, shas []string) (map[string]imgDims, error) {
	dims := make(map[string]imgDims, len(shas))
	if len(shas) == 0 {
		return dims, nil
	}
	chunkSize := s.sqlInChunk()
	for start := 0; start < len(shas); start += chunkSize {
		chunk := shas[start:min(len(shas), start+chunkSize)]
		args := make([]any, len(chunk))
		for i, sha := range chunk {
			args[i] = sha
		}
		ph := strings.TrimSuffix(strings.Repeat("?,", len(chunk)), ",")
		rows, err := q.QueryContext(ctx, `SELECT sha256, width, height FROM assets WHERE sha256 IN (`+ph+`)`, args...)
		if err != nil {
			if strings.Contains(err.Error(), "no such table: assets") {
				return dims, nil
			}
			return nil, err
		}
		for rows.Next() {
			var sha string
			var d imgDims
			if sErr := rows.Scan(&sha, &d.w, &d.h); sErr != nil {
				_ = rows.Close()
				return nil, sErr
			}
			dims[sha] = d
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, err
		}
		_ = rows.Close()
	}
	return dims, nil
}

func (s *Service) GetProject(ctx context.Context, _ auth.Access, name string) (contract.LoraProjectDetail, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return contract.LoraProjectDetail{}, diag.NewFault(contract.ErrValidation, "projectName is required", nil)
	}
	var detail contract.LoraProjectDetail
	var cfgRaw, calRaw, remoteRaw, createdRaw, updatedRaw string
	var rawItems []rawProjectItem
	var dimsBySHA map[string]imgDims
	err := s.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		err := q.QueryRowContext(rctx, `SELECT name, preset, base_model, prediction_type, trigger_word, revision, config_json, calibration_override_json, remote_state_json, created_at, updated_at FROM lora_projects WHERE name = ?`, name).Scan(
			&detail.Summary.Name,
			&detail.Summary.Preset,
			&detail.Summary.BaseModel,
			&detail.Summary.PredictionType,
			&detail.Summary.TriggerWord,
			&detail.Summary.Revision,
			&cfgRaw,
			&calRaw,
			&remoteRaw,
			&createdRaw,
			&updatedRaw,
		)
		if errors.Is(err, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, "lora project not found", map[string]any{"projectName": name})
		}
		if err != nil {
			return err
		}
		rows, err := q.QueryContext(rctx, `SELECT sha256, group_folder, caption_override, excluded, mask_rects_json FROM lora_project_items WHERE project_name = ? ORDER BY group_folder ASC, sha256 ASC`, name)
		if err != nil {
			return err
		}
		for rows.Next() {
			var it rawProjectItem
			var excl int
			if sErr := rows.Scan(&it.sha256, &it.groupFolder, &it.captionOverride, &excl, &it.maskRectsJSON); sErr != nil {
				_ = rows.Close()
				return sErr
			}
			it.excluded = excl == 1
			rawItems = append(rawItems, it)
		}
		if rErr := rows.Err(); rErr != nil {
			_ = rows.Close()
			return rErr
		}
		_ = rows.Close()
		shas := make([]string, len(rawItems))
		for i, ri := range rawItems {
			shas[i] = ri.sha256
		}
		var dErr error
		dimsBySHA, dErr = s.loadBatchAssetDimensionsQ(rctx, q, shas)
		return dErr
	})
	if err != nil {
		return contract.LoraProjectDetail{}, err
	}
	detail.Summary.CreatedAt = parseTS(createdRaw)
	detail.Summary.UpdatedAt = parseTS(updatedRaw)
	_ = json.Unmarshal([]byte(cfgRaw), &detail.Config)
	if calRaw != "" && calRaw != "{}" && calRaw != "null" {
		_ = json.Unmarshal([]byte(calRaw), &detail.CalibrationOverride)
	}
	if remoteRaw != "" {
		var rState remoteProjectState
		_ = json.Unmarshal([]byte(remoteRaw), &rState)
		detail.RemoteCheckpoints = rState.RemoteCheckpoints
	}

	var batchTags map[string][]string
	var batchWatermarks map[string][]contract.WatermarkRect
	var batchSafety map[string]contract.SafetyView
	if s.deps.Vision != nil && len(rawItems) > 0 {
		shas := make([]string, len(rawItems))
		for i, ri := range rawItems {
			shas[i] = ri.sha256
		}
		batchTags, _, batchWatermarks, batchSafety, _ = s.deps.Vision.ReadBatchTrainingMetadata(ctx, shas)
	}

	items := make([]contract.LoraProjectItemView, 0, len(rawItems))
	excludedCount := 0
	for _, ri := range rawItems {
		if ri.excluded {
			excludedCount++
		}
		var masks []contract.WatermarkRect
		_ = json.Unmarshal([]byte(ri.maskRectsJSON), &masks)
		if len(masks) == 0 && len(batchWatermarks[ri.sha256]) > 0 {
			masks = batchWatermarks[ri.sha256]
		}
		effTags := []string{}
		if tags, ok := batchTags[ri.sha256]; ok && tags != nil {
			effTags = tags
		}
		safety := contract.SafetyView{
			Level:   contract.SafetyUnknown,
			Blurred: true,
			Source:  contract.SafetySourceNone,
		}
		if sv, ok := batchSafety[ri.sha256]; ok {
			safety = sv
		}
		d := dimsBySHA[ri.sha256]
		if d.w <= 0 || d.h <= 0 {
			if imgPath, pErr := s.resolveImagePath(ctx, ri.sha256); pErr == nil {
				d.w, d.h = readImageDimensions(imgPath)
			}
		}
		items = append(items, contract.LoraProjectItemView{
			SHA256:          ri.sha256,
			GroupFolder:     ri.groupFolder,
			Width:           d.w,
			Height:          d.h,
			CaptionOverride: ri.captionOverride,
			EffectiveTags:   effTags,
			Excluded:        ri.excluded,
			MaskRects:       masks,
			Safety:          safety,
		})
	}
	detail.Summary.ItemCount = len(items)
	detail.Summary.ExcludedCount = excludedCount
	detail.Items = items
	return detail, nil
}

func (s *Service) validateProjectFields(preset, predictionType, baseModel string, cfg contract.LoraProjectConfig) error {
	if preset != "lora" && preset != "locon" {
		return diag.NewFault(contract.ErrValidation, "preset must be 'lora' or 'locon'", map[string]any{"preset": preset})
	}
	if predictionType != "eps" && predictionType != "vpred" {
		return diag.NewFault(contract.ErrValidation, "predictionType must be 'eps' or 'vpred'", map[string]any{"predictionType": predictionType})
	}
	if strings.TrimSpace(baseModel) == "" {
		return diag.NewFault(contract.ErrValidation, "baseModel is required", nil)
	}
	qt := s.cfg.Tuning().Lora.QuickTags
	if len(cfg.QuickTagGroups) > qt.MaxGroups {
		return diag.NewFault(contract.ErrValidation, "quickTagGroups exceeds configured limit", map[string]any{"max": qt.MaxGroups})
	}
	for _, g := range cfg.QuickTagGroups {
		if len(g.Name) > qt.MaxGroupNameLen || len(g.Tags) > qt.MaxTagsPerGroup {
			return diag.NewFault(contract.ErrValidation, "quickTagGroup exceeds name or tag limit", nil)
		}
	}
	return nil
}

func touchProjectTx(ctx context.Context, c *work.Change, name, rev, now string) error {
	if _, err := c.Tx().ExecContext(ctx, `UPDATE lora_projects SET revision = ?, updated_at = ? WHERE name = ?`, rev, now, name); err != nil {
		return err
	}
	resRef := &contract.ResourceRef{Kind: contract.ResLoraProject, ID: name}
	c.Emit(contract.EventResourceChanged{Resource: *resRef, Action: "updated"}, []string{"lora"}, resRef, contract.SensMetadata)
	return nil
}

func (s *Service) CreateProject(ctx context.Context, access auth.Access, in contract.LoraCreateProjectInput) (contract.LoraProjectDetail, error) {
	name := strings.TrimSpace(in.Name)
	if name == "" || name == "." || name == ".." || strings.Contains(name, "..") || strings.ContainsAny(name, `/\:`) {
		return contract.LoraProjectDetail{}, diag.NewFault(contract.ErrValidation, "valid project name without path separators or traversal tokens is required", nil)
	}
	preset := strings.ToLower(strings.TrimSpace(in.Preset))
	if preset == "" {
		preset = "lora"
	}
	predType := strings.ToLower(strings.TrimSpace(in.PredictionType))
	if predType == "" {
		predType = "eps"
		if strings.Contains(strings.ToLower(in.BaseModel), "vpred") {
			predType = "vpred"
		}
	}
	cfg := contract.LoraProjectConfig{TargetSteps: 0x4b0, EffectiveBatch: 1 << 2}
	if in.Config != nil {
		cfg = *in.Config
		if cfg.TargetSteps <= 0 {
			cfg.TargetSteps = 0x4b0
		}
		if cfg.EffectiveBatch <= 0 {
			cfg.EffectiveBatch = 1 << 2
		}
	}
	if err := s.validateProjectFields(preset, predType, in.BaseModel, cfg); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	cfgBytes, err := json.Marshal(cfg)
	if err != nil {
		return contract.LoraProjectDetail{}, err
	}
	now := formatTS(time.Now().UTC())
	rev := nextRevision(name + now)
	resRef := &contract.ResourceRef{Kind: contract.ResLoraProject, ID: name}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		var exists int
		if err := c.Tx().QueryRowContext(ctx, `SELECT COUNT(*) FROM lora_projects WHERE name = ?`, name).Scan(&exists); err != nil {
			return err
		}
		if exists > 0 {
			return diag.NewFault(contract.ErrConflict, "lora project already exists", map[string]any{"projectName": name})
		}
		if _, err := c.Tx().ExecContext(ctx, `INSERT INTO lora_projects (name, preset, base_model, prediction_type, trigger_word, revision, config_json, calibration_override_json, remote_state_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, '{}', '{}', ?, ?)`,
			name, preset, strings.TrimSpace(in.BaseModel), predType, strings.TrimSpace(in.TriggerWord), rev, string(cfgBytes), now, now); err != nil {
			return err
		}
		c.Emit(contract.EventResourceChanged{Resource: *resRef, Action: "created"}, []string{"lora"}, resRef, contract.SensMetadata)
		return nil
	}); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	return s.GetProject(ctx, access, name)
}

func (s *Service) UpdateProjectConfig(ctx context.Context, access auth.Access, in contract.LoraUpdateConfigInput) (contract.LoraProjectDetail, error) {
	cur, err := s.GetProject(ctx, access, in.ProjectName)
	if err != nil {
		return contract.LoraProjectDetail{}, err
	}
	preset := cur.Summary.Preset
	baseModel := cur.Summary.BaseModel
	predType := cur.Summary.PredictionType
	trigger := cur.Summary.TriggerWord
	if strings.TrimSpace(in.Preset) != "" {
		preset = strings.ToLower(strings.TrimSpace(in.Preset))
	}
	if strings.TrimSpace(in.BaseModel) != "" {
		baseModel = strings.TrimSpace(in.BaseModel)
	}
	if strings.TrimSpace(in.PredictionType) != "" {
		predType = strings.ToLower(strings.TrimSpace(in.PredictionType))
	}
	if in.TriggerWord != nil {
		trigger = strings.TrimSpace(*in.TriggerWord)
	}
	cfg := in.Config
	if cfg.TargetSteps <= 0 {
		cfg.TargetSteps = max(1, cur.Config.TargetSteps)
	}
	if cfg.EffectiveBatch <= 0 {
		cfg.EffectiveBatch = max(1, cur.Config.EffectiveBatch)
	}
	if err := s.validateProjectFields(preset, predType, baseModel, cfg); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	cfgBytes, err := json.Marshal(cfg)
	if err != nil {
		return contract.LoraProjectDetail{}, err
	}
	now := formatTS(time.Now().UTC())
	rev := nextRevision(cur.Summary.Name + now)
	resRef := &contract.ResourceRef{Kind: contract.ResLoraProject, ID: cur.Summary.Name}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(ctx, `UPDATE lora_projects SET preset = ?, base_model = ?, prediction_type = ?, trigger_word = ?, config_json = ?, revision = ?, updated_at = ? WHERE name = ?`,
			preset, baseModel, predType, trigger, string(cfgBytes), rev, now, cur.Summary.Name); err != nil {
			return err
		}
		c.Emit(contract.EventResourceChanged{Resource: *resRef, Action: "updated"}, []string{"lora"}, resRef, contract.SensMetadata)
		return nil
	}); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	return s.GetProject(ctx, access, cur.Summary.Name)
}

func (s *Service) DeleteProject(ctx context.Context, _ auth.Access, projectName string) (map[string]bool, error) {
	name := strings.TrimSpace(projectName)
	if name == "" {
		return nil, diag.NewFault(contract.ErrValidation, "projectName is required", nil)
	}
	resRef := &contract.ResourceRef{Kind: contract.ResLoraProject, ID: name}
	if err := s.work.Change(ctx, func(c *work.Change) error {
		res, err := c.Tx().ExecContext(ctx, `DELETE FROM lora_projects WHERE name = ?`, name)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return diag.NewFault(contract.ErrNotFound, "lora project not found", map[string]any{"projectName": name})
		}
		c.Emit(contract.EventResourceDeleted{Resource: *resRef}, []string{"lora"}, resRef, contract.SensMetadata)
		return nil
	}); err != nil {
		return nil, err
	}
	return map[string]bool{"deleted": true}, nil
}

func (s *Service) SetCalibrationOverride(ctx context.Context, access auth.Access, in contract.LoraCalibrationOverrideInput) (contract.ColorCalibrationReport, error) {
	name := strings.TrimSpace(in.ProjectName)
	if _, err := s.GetProject(ctx, access, name); err != nil {
		return contract.ColorCalibrationReport{}, err
	}
	overrideMap := in.Override
	if overrideMap == nil {
		overrideMap = map[string]any{}
	}
	rawBytes, err := json.Marshal(overrideMap)
	if err != nil {
		return contract.ColorCalibrationReport{}, err
	}
	now := formatTS(time.Now().UTC())
	rev := nextRevision(name + now)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(ctx, `UPDATE lora_projects SET calibration_override_json = ? WHERE name = ?`, string(rawBytes), name); err != nil {
			return err
		}
		return touchProjectTx(ctx, c, name, rev, now)
	}); err != nil {
		return contract.ColorCalibrationReport{}, err
	}
	return s.Calibrate(ctx, access, name)
}

func (s *Service) ListBaseModels(ctx context.Context, _ auth.Access) ([]contract.ModelSpec, error) {
	if s.deps.Models != nil {
		if list, err := s.deps.Models.ListBaseModels(ctx); err == nil && len(list) > 0 {
			return list, nil
		}
	}
	return []contract.ModelSpec{
		{
			ID:     "wai",
			Dest:   "models/checkpoints",
			SaveAs: "waiIllustriousSDXL_v170.safetensors",
			Source: "hf",
			Group:  "core",
			Tier:   contract.TierRequired,
		},
		{
			ID:     "noobai_vpred_10",
			Dest:   "models/checkpoints",
			SaveAs: "noobai-xl-vpred-v1.0.safetensors",
			Source: "hf",
			Group:  "extra",
			Tier:   contract.TierOptionalExtra,
		},
	}, nil
}
