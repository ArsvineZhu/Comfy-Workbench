// repo-kit: allow length reason="cohesive training domain service"
package training

import (
	"bytes"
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
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const jobKindColabTrain = "lora.colab.train"

type remoteProjectState struct {
	SessionName       string   `json:"sessionName,omitempty"`
	TrainPID          *int     `json:"trainPid,omitempty"`
	RemoteCheckpoints []string `json:"remoteCheckpoints,omitempty"`
}
type readinessScriptPayload struct {
	ProjectName string `json:"projectName"`
	BaseModel   string `json:"baseModel"`
	DriveRoot   string `json:"driveRoot"`
}
type trainStartScriptPayload struct {
	ProjectName string `json:"projectName"`
	ArchivePath string `json:"archivePath"`
	DriveRoot   string `json:"driveRoot"`
	LoraRoot    string `json:"loraRoot"`
	Resume      bool   `json:"resume"`
}
type trainSyncScriptPayload struct {
	ProjectName string `json:"projectName"`
	LoraRoot    string `json:"loraRoot"`
	TailLines   int    `json:"tailLines"`
}
type fetchModelsScriptPayload struct {
	ProjectName string   `json:"projectName"`
	Models      []string `json:"models"`
	DriveRoot   string   `json:"driveRoot"`
}
type rawProjectItem struct {
	sha256, groupFolder, captionOverride, maskRectsJSON string
	excluded                                            bool
}

// Service implements LoRA/LoCon project management, dHash/bucket dataset auditing,
// CIE Lab color calibration, RGBA masked dataset preparation, VRAM-aware planning,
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
	svc := &Service{dataDir: dataDir, repoRoot: repoRoot, db: db, blobs: blobs, work: workEngine, cfg: cfg, deps: deps}
	if workEngine != nil {
		workEngine.RegisterJob(work.JobKind{Name: jobKindColabTrain, Domain: contract.DomainRemoteSession, Run: svc.runColabTrainJob})
	}
	return svc
}
func (s *Service) Snapshotter() auth.Snapshotter { return &projectSnapshotter{svc: s} }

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

func hasParentTraversal(p string) bool {
	return slices.Contains(strings.FieldsFunc(p, func(r rune) bool { return r == '/' || r == '\\' }), "..")
}

func evalExistingAncestor(absTarget string) (string, error) {
	cur := filepath.Clean(absTarget)
	var suffix []string
	for {
		resolved, err := filepath.EvalSymlinks(cur)
		if err == nil {
			for i := len(suffix) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, suffix[i])
			}
			return filepath.Clean(resolved), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return filepath.Clean(absTarget), nil
		}
		suffix = append(suffix, filepath.Base(cur))
		cur = parent
	}
}

func isWithinRoot(candidate, root string) bool {
	if strings.TrimSpace(root) == "" {
		return false
	}
	absRoot, rErr := filepath.Abs(root)
	absCand, cErr := filepath.Abs(candidate)
	if rErr != nil || cErr != nil {
		return false
	}
	evalRoot, err := evalExistingAncestor(absRoot)
	if err != nil {
		return false
	}
	evalCand, err := evalExistingAncestor(absCand)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(evalRoot, evalCand)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func (s *Service) readWordFile(relPath string) []byte {
	clean := strings.TrimSpace(relPath)
	if clean == "" || hasParentTraversal(clean) {
		return nil
	}
	var candidates []string
	if filepath.IsAbs(clean) {
		if isWithinRoot(clean, s.dataDir) || isWithinRoot(clean, s.repoRoot) {
			candidates = append(candidates, clean)
		}
	} else {
		if s.dataDir != "" {
			if p := filepath.Join(s.dataDir, clean); isWithinRoot(p, s.dataDir) {
				candidates = append(candidates, p)
			}
		}
		if s.repoRoot != "" {
			if p := filepath.Join(s.repoRoot, clean); isWithinRoot(p, s.repoRoot) {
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
func (s *Service) resolveImagePath(ctx context.Context, sha string) (string, error) {
	sha = strings.ToLower(strings.TrimSpace(sha))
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
		return "", diag.NewFault(contract.ErrNotFound, "dataset asset blob not found", map[string]any{"sha256": sha})
	}
	return "", diag.NewFault(contract.ErrNotFound, "blob store unavailable", map[string]any{"sha256": sha})
}
func readImageDimensions(imgPath string) (int, int) {
	raw, err := os.ReadFile(imgPath)
	if err != nil {
		return 0, 0
	}
	if isPNGHeader(raw) {
		if cfg, err := png.DecodeConfig(bytes.NewReader(raw)); err == nil {
			return cfg.Width, cfg.Height
		}
	}
	if len(raw) >= 2 && raw[0] == 0xff && raw[1] == 0xd8 {
		if cfg, err := jpeg.DecodeConfig(bytes.NewReader(raw)); err == nil {
			return cfg.Width, cfg.Height
		}
	}
	if cfg, _, err := image.DecodeConfig(bytes.NewReader(raw)); err == nil {
		return cfg.Width, cfg.Height
	}
	return 0, 0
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
			var createdAt, updated string
			if err := rows.Scan(&sum.Name, &sum.Preset, &sum.BaseModel, &sum.PredictionType, &sum.TriggerWord, &sum.Revision, &createdAt, &updated, &sum.ItemCount, &sum.ExcludedCount); err != nil {
				return err
			}
			sum.CreatedAt, sum.UpdatedAt = parseTS(createdAt), parseTS(updated)
			list = append(list, sum)
		}
		return rows.Err()
	})
	return list, err
}
func (s *Service) GetProject(ctx context.Context, _ auth.Access, name string) (contract.LoraProjectDetail, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return contract.LoraProjectDetail{}, diag.NewFault(contract.ErrValidation, "projectName is required", nil)
	}
	var detail contract.LoraProjectDetail
	var cfgRaw, calRaw, remoteRaw, createdRaw, updatedRaw string
	var rawItems []rawProjectItem
	err := s.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		err := q.QueryRowContext(rctx, `SELECT name, preset, base_model, prediction_type, trigger_word, revision, config_json, calibration_override_json, remote_state_json, created_at, updated_at FROM lora_projects WHERE name = ?`, name).Scan(
			&detail.Summary.Name, &detail.Summary.Preset, &detail.Summary.BaseModel,
			&detail.Summary.PredictionType, &detail.Summary.TriggerWord, &detail.Summary.Revision,
			&cfgRaw, &calRaw, &remoteRaw, &createdRaw, &updatedRaw,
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
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var it rawProjectItem
			var excl int
			if err := rows.Scan(&it.sha256, &it.groupFolder, &it.captionOverride, &excl, &it.maskRectsJSON); err != nil {
				return err
			}
			it.excluded = excl == 1
			rawItems = append(rawItems, it)
		}
		return rows.Err()
	})
	if err != nil {
		return contract.LoraProjectDetail{}, err
	}
	detail.Summary.CreatedAt, detail.Summary.UpdatedAt = parseTS(createdRaw), parseTS(updatedRaw)
	_ = json.Unmarshal([]byte(cfgRaw), &detail.Config)
	if calRaw != "" && calRaw != "{}" && calRaw != "null" {
		_ = json.Unmarshal([]byte(calRaw), &detail.CalibrationOverride)
	}
	if remoteRaw != "" {
		var rState remoteProjectState
		_ = json.Unmarshal([]byte(remoteRaw), &rState)
		detail.RemoteCheckpoints = rState.RemoteCheckpoints
	}
	items := make([]contract.LoraProjectItemView, 0, len(rawItems))
	excludedCount := 0
	for _, ri := range rawItems {
		if ri.excluded {
			excludedCount++
		}
		var masks []contract.WatermarkRect
		_ = json.Unmarshal([]byte(ri.maskRectsJSON), &masks)
		effTags := []string{}
		safety := contract.SafetyView{Level: contract.SafetyUnknown, Blurred: true, Source: contract.SafetySourceNone}
		if s.deps.Vision != nil {
			if len(masks) == 0 {
				if vMasks, mErr := s.deps.Vision.ReadWatermarkRects(ctx, ri.sha256); mErr == nil && len(vMasks) > 0 {
					masks = vMasks
				}
			}
			if tags, tErr := s.deps.Vision.ReadEffectiveTags(ctx, ri.sha256); tErr == nil && tags != nil {
				effTags = tags
			}
			if sv, sErr := s.deps.Vision.ResolveSafety(ctx, ri.sha256); sErr == nil {
				safety = sv
			}
		}
		var w, h int
		if imgPath, pErr := s.resolveImagePath(ctx, ri.sha256); pErr == nil {
			w, h = readImageDimensions(imgPath)
		}
		items = append(items, contract.LoraProjectItemView{SHA256: ri.sha256, GroupFolder: ri.groupFolder, Width: w, Height: h, CaptionOverride: ri.captionOverride, EffectiveTags: effTags, Excluded: ri.excluded, MaskRects: masks, Safety: safety})
	}
	detail.Summary.ItemCount, detail.Summary.ExcludedCount, detail.Items = len(items), excludedCount, items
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
	qt := s.cfg.Prefs().Lora.QuickTags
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
	rev, resRef := nextRevision(name+now), &contract.ResourceRef{Kind: contract.ResLoraProject, ID: name}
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
	preset, baseModel, predType, trigger := cur.Summary.Preset, cur.Summary.BaseModel, cur.Summary.PredictionType, cur.Summary.TriggerWord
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
	rev, resRef := nextRevision(cur.Summary.Name+now), &contract.ResourceRef{Kind: contract.ResLoraProject, ID: cur.Summary.Name}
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
func (s *Service) BatchUpsertItems(ctx context.Context, access auth.Access, in contract.LoraBatchUpsertItemsInput) (contract.LoraProjectDetail, error) {
	name := strings.TrimSpace(in.ProjectName)
	if _, err := s.GetProject(ctx, access, name); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	now := formatTS(time.Now().UTC())
	rev := nextRevision(name + now)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		for _, seed := range in.Items {
			sha := strings.ToLower(strings.TrimSpace(seed.SHA256))
			if sha == "" {
				return diag.NewFault(contract.ErrValidation, "item sha256 cannot be empty", nil)
			}
			folder := strings.TrimSpace(seed.GroupFolder)
			if folder == "" {
				folder = "default"
			}
			if folder == "." || folder == ".." || strings.Contains(folder, "..") || strings.ContainsAny(folder, `/\:`) {
				return diag.NewFault(contract.ErrValidation, "groupFolder cannot contain path separators or traversal tokens", map[string]any{"groupFolder": folder})
			}
			masks := seed.MaskRects
			if masks == nil {
				masks = []contract.WatermarkRect{}
			}
			maskBytes, err := json.Marshal(masks)
			if err != nil {
				return err
			}
			excl := 0
			if seed.Excluded {
				excl = 1
			}
			if _, err := c.Tx().ExecContext(ctx, `INSERT INTO lora_project_items (project_name, sha256, group_folder, caption_override, excluded, mask_rects_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_name, sha256) DO UPDATE SET group_folder = excluded.group_folder, caption_override = excluded.caption_override, excluded = excluded.excluded, mask_rects_json = excluded.mask_rects_json, updated_at = excluded.updated_at`,
				name, sha, folder, strings.TrimSpace(seed.CaptionOverride), excl, string(maskBytes), now); err != nil {
				return err
			}
		}
		return touchProjectTx(ctx, c, name, rev, now)
	}); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	return s.GetProject(ctx, access, name)
}
func (s *Service) UpdateItem(ctx context.Context, access auth.Access, in contract.LoraUpdateItemInput) (contract.LoraProjectDetail, error) {
	name, sha := strings.TrimSpace(in.ProjectName), strings.ToLower(strings.TrimSpace(in.SHA256))
	if name == "" || sha == "" {
		return contract.LoraProjectDetail{}, diag.NewFault(contract.ErrValidation, "projectName and sha256 are required", nil)
	}
	now := formatTS(time.Now().UTC())
	rev := nextRevision(name + sha + now)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		var folder, caption, masksRaw string
		var exclInt int
		err := c.Tx().QueryRowContext(ctx, `SELECT group_folder, caption_override, excluded, mask_rects_json FROM lora_project_items WHERE project_name = ? AND sha256 = ?`,
			name, sha).Scan(&folder, &caption, &exclInt, &masksRaw)
		if errors.Is(err, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, "project item not found", map[string]any{"projectName": name, "sha256": sha})
		}
		if err != nil {
			return err
		}
		if in.GroupFolder != nil {
			if folder = strings.TrimSpace(*in.GroupFolder); folder == "" {
				folder = "default"
			}
			if folder == "." || folder == ".." || strings.Contains(folder, "..") || strings.ContainsAny(folder, `/\:`) {
				return diag.NewFault(contract.ErrValidation, "groupFolder cannot contain path separators or traversal tokens", map[string]any{"groupFolder": folder})
			}
		}
		if in.CaptionOverride != nil {
			caption = strings.TrimSpace(*in.CaptionOverride)
		}
		if in.Excluded != nil {
			exclInt = 0
			if *in.Excluded {
				exclInt = 1
			}
		}
		if in.ReplaceMasks || in.MaskRects != nil {
			masks := in.MaskRects
			if masks == nil {
				masks = []contract.WatermarkRect{}
			}
			b, mErr := json.Marshal(masks)
			if mErr != nil {
				return mErr
			}
			masksRaw = string(b)
		}
		if _, err := c.Tx().ExecContext(ctx, `UPDATE lora_project_items SET group_folder = ?, caption_override = ?, excluded = ?, mask_rects_json = ?, updated_at = ? WHERE project_name = ? AND sha256 = ?`,
			folder, caption, exclInt, masksRaw, now, name, sha); err != nil {
			return err
		}
		return touchProjectTx(ctx, c, name, rev, now)
	}); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	return s.GetProject(ctx, access, name)
}
func (s *Service) BatchTagItems(ctx context.Context, access auth.Access, in contract.LoraBatchTagInput) (contract.LoraProjectDetail, error) {
	detail, err := s.GetProject(ctx, access, in.ProjectName)
	if err != nil {
		return contract.LoraProjectDetail{}, err
	}
	targetSet, removeSet := map[string]bool{}, map[string]bool{}
	for _, sVal := range in.SHA256s {
		if clean := strings.ToLower(strings.TrimSpace(sVal)); clean != "" {
			targetSet[clean] = true
		}
	}
	for _, rm := range in.RemoveTags {
		if norm := normalizeTagToken(rm); norm != "" {
			removeSet[norm] = true
		}
	}
	repFrom, repTo := normalizeTagToken(in.ReplaceFrom), strings.TrimSpace(in.ReplaceTo)
	now := formatTS(time.Now().UTC())
	rev := nextRevision(detail.Summary.Name + now)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		for _, item := range detail.Items {
			if len(targetSet) > 0 && !targetSet[item.SHA256] {
				continue
			}
			seen := map[string]bool{}
			var next []string
			for _, tok := range itemCaptionTokens(item) {
				norm := normalizeTagToken(tok)
				if norm == "" || removeSet[norm] {
					continue
				}
				if repFrom != "" && norm == repFrom {
					if repTo == "" {
						continue
					}
					tok, norm = repTo, normalizeTagToken(repTo)
				}
				if !seen[norm] {
					seen[norm], next = true, append(next, strings.TrimSpace(tok))
				}
			}
			for _, add := range in.AddTags {
				if norm := normalizeTagToken(add); norm != "" && !seen[norm] {
					seen[norm], next = true, append(next, strings.TrimSpace(add))
				}
			}
			if _, err := c.Tx().ExecContext(ctx, `UPDATE lora_project_items SET caption_override = ?, updated_at = ? WHERE project_name = ? AND sha256 = ?`,
				strings.Join(next, ", "), now, detail.Summary.Name, item.SHA256); err != nil {
				return err
			}
		}
		return touchProjectTx(ctx, c, detail.Summary.Name, rev, now)
	}); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	return s.GetProject(ctx, access, detail.Summary.Name)
}
func (s *Service) DeleteItems(ctx context.Context, access auth.Access, in contract.LoraDeleteItemsInput) (contract.LoraProjectDetail, error) {
	name := strings.TrimSpace(in.ProjectName)
	if _, err := s.GetProject(ctx, access, name); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	now := formatTS(time.Now().UTC())
	rev := nextRevision(name + now)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		for _, rawSHA := range in.SHA256s {
			if sha := strings.ToLower(strings.TrimSpace(rawSHA)); sha != "" {
				if _, err := c.Tx().ExecContext(ctx, `DELETE FROM lora_project_items WHERE project_name = ? AND sha256 = ?`, name, sha); err != nil {
					return err
				}
			}
		}
		return touchProjectTx(ctx, c, name, rev, now)
	}); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	return s.GetProject(ctx, access, name)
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
		{ID: "wai", Dest: "models/checkpoints", SaveAs: "waiIllustriousSDXL_v170.safetensors", Source: "hf", Group: "core", Tier: contract.TierRequired},
		{ID: "noobai_vpred_10", Dest: "models/checkpoints", SaveAs: "noobai-xl-vpred-v1.0.safetensors", Source: "hf", Group: "extra", Tier: contract.TierOptionalExtra},
	}, nil
}
func (s *Service) activeProjectSHAs(ctx context.Context, access auth.Access, projectName string) ([]string, error) {
	detail, err := s.GetProject(ctx, access, projectName)
	if err != nil {
		return nil, err
	}
	if s.deps.Vision == nil {
		return nil, diag.NewFault(contract.ErrWorkerUnavailable, "vision port unavailable", nil)
	}
	var shas []string
	for _, it := range detail.Items {
		if !it.Excluded {
			shas = append(shas, it.SHA256)
		}
	}
	return shas, nil
}
func (s *Service) AutoTagProject(ctx context.Context, access auth.Access, projectName string) (contract.LoraProjectDetail, error) {
	shas, err := s.activeProjectSHAs(ctx, access, projectName)
	if err != nil {
		return contract.LoraProjectDetail{}, err
	}
	if err := s.deps.Vision.AnalyzeBatch(ctx, shas, true); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	return s.GetProject(ctx, access, projectName)
}
func (s *Service) ScanProjectWatermarks(ctx context.Context, access auth.Access, projectName string) (contract.LoraProjectDetail, error) {
	shas, err := s.activeProjectSHAs(ctx, access, projectName)
	if err != nil {
		return contract.LoraProjectDetail{}, err
	}
	if err := s.deps.Vision.DetectWatermarksBatch(ctx, shas, true); err != nil {
		return contract.LoraProjectDetail{}, err
	}
	return s.GetProject(ctx, access, projectName)
}
func (s *Service) ColabReadiness(ctx context.Context, access auth.Access, projectName string) (contract.ColabReadinessView, error) {
	detail, err := s.GetProject(ctx, access, projectName)
	if err != nil {
		return contract.ColabReadinessView{}, err
	}
	out := contract.ColabReadinessView{ProjectName: detail.Summary.Name, RemoteCheckpoints: []string{}}
	if detail.RemoteCheckpoints != nil {
		out.RemoteCheckpoints = detail.RemoteCheckpoints
	}
	if s.deps.Colab == nil {
		return out, nil
	}
	st, err := s.deps.Colab.ColabSessionState(ctx, "")
	if err != nil {
		return out, err
	}
	out.Authenticated, out.SessionAvailable, out.SessionName = st.Authenticated, st.SessionAvailable, st.SessionName
	out.DriveMounted, out.GpuName = st.DriveMounted, st.Hardware
	if !st.SessionAvailable || st.SessionName == "" {
		return out, nil
	}
	probePayload, err := json.Marshal(readinessScriptPayload{ProjectName: detail.Summary.Name, BaseModel: detail.Summary.BaseModel, DriveRoot: s.cfg.Prefs().Lora.Cloud.DriveRoot})
	if err != nil {
		return out, err
	}
	execRes, execErr := s.deps.Colab.ExecRemote(ctx, contract.RemoteExecRequest{SessionName: st.SessionName, Script: "LORA_READINESS_JSON=" + string(probePayload)}, nil)
	if execErr == nil && execRes.ExitCode == 0 {
		var parsed struct {
			VenvReady         bool     `json:"venvReady"`
			SdScriptsReady    bool     `json:"sdScriptsReady"`
			BaseModelReady    bool     `json:"baseModelReady"`
			GpuName           string   `json:"gpuName"`
			VramFreeMiB       int      `json:"vramFreeMib"`
			VramTotalMiB      int      `json:"vramTotalMib"`
			TrainRunning      bool     `json:"trainRunning"`
			TrainPID          *int     `json:"trainPid"`
			RemoteCheckpoints []string `json:"remoteCheckpoints"`
		}
		for _, line := range strings.Split(strings.TrimSpace(execRes.Output), "\n") {
			if json.Unmarshal([]byte(strings.TrimSpace(line)), &parsed) == nil {
				out.VenvReady, out.SdScriptsReady, out.BaseModelReady = parsed.VenvReady, parsed.SdScriptsReady, parsed.BaseModelReady
				if parsed.GpuName != "" {
					out.GpuName = parsed.GpuName
				}
				out.VramFreeMiB, out.VramTotalMiB = parsed.VramFreeMiB, parsed.VramTotalMiB
				out.TrainRunning, out.TrainPID = parsed.TrainRunning, parsed.TrainPID
				if parsed.RemoteCheckpoints != nil {
					out.RemoteCheckpoints = parsed.RemoteCheckpoints
				}
			}
		}
	}
	return out, nil
}
func (s *Service) StartColabTrain(ctx context.Context, access auth.Access, in contract.LoraColabTrainInput) (contract.JobView, error) {
	if _, err := s.GetProject(ctx, access, in.ProjectName); err != nil {
		return contract.JobView{}, err
	}
	resRef := &contract.ResourceRef{Kind: contract.ResLoraProject, ID: strings.TrimSpace(in.ProjectName)}
	jobID, err := s.work.Enqueue(ctx, nil, work.EnqueueReq{Kind: jobKindColabTrain, Label: "lora.colab.train", CallerID: access.CallerID(), Payload: in, Resource: resRef})
	if err != nil {
		return contract.JobView{}, err
	}
	return s.work.View(ctx, jobID)
}
func (s *Service) runColabTrainJob(ctx context.Context, job *work.Job) (any, error) {
	if s.deps.Colab == nil {
		return nil, diag.NewFault(contract.ErrWorkerUnavailable, "colab runner unavailable", nil)
	}
	var in contract.LoraColabTrainInput
	if err := job.Payload(&in); err != nil {
		return nil, diag.Wrap(err, contract.ErrValidation, "invalid lora.colab.train payload", nil)
	}
	prep, err := s.Prepare(ctx, auth.Access{}, contract.LoraPrepareInput{ProjectName: in.ProjectName, VramMiB: in.VramMiB})
	if err != nil {
		return nil, err
	}
	tarPath := filepath.Join(prep.OutputDir, "dataset_bundle.tar.gz")
	if err := archiveDirectoryTarGz(prep.OutputDir, tarPath); err != nil {
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "failed to archive prepared dataset", nil)
	}
	remoteTmp := "/content/lora_work/" + prep.ProjectName + "_bundle.tar.gz"
	if _, err := s.deps.Colab.UploadChunked(ctx, contract.RemoteChunkUploadRequest{SessionName: in.SessionName, LocalPath: tarPath, RemoteTmpPath: remoteTmp, PartPrefix: "_ds_" + prep.ProjectName}, job); err != nil {
		return nil, err
	}
	cloudPrefs := s.cfg.Prefs().Lora.Cloud
	trainPayload, err := json.Marshal(trainStartScriptPayload{ProjectName: prep.ProjectName, ArchivePath: remoteTmp, DriveRoot: cloudPrefs.DriveRoot, LoraRoot: cloudPrefs.LoraRoot, Resume: in.Resume})
	if err != nil {
		return nil, err
	}
	execRes, err := s.deps.Colab.ExecRemote(ctx, contract.RemoteExecRequest{SessionName: in.SessionName, Script: "LORA_TRAIN_START_JSON=" + string(trainPayload), Stream: true}, job)
	if err != nil {
		return nil, err
	}
	if execRes.ExitCode != 0 {
		return nil, diag.NewFault(contract.ErrUpstream, "detached colab training failed", map[string]any{"exitCode": execRes.ExitCode, "output": execRes.Output})
	}
	syncOut, _ := s.SyncColabOutputs(ctx, auth.Access{}, contract.LoraColabSyncInput{ProjectName: prep.ProjectName, SessionName: in.SessionName})
	return syncOut, nil
}
func (s *Service) SyncColabOutputs(ctx context.Context, access auth.Access, in contract.LoraColabSyncInput) (contract.LoraColabSyncOutput, error) {
	detail, err := s.GetProject(ctx, access, in.ProjectName)
	if err != nil {
		return contract.LoraColabSyncOutput{}, err
	}
	if s.deps.Colab == nil {
		return contract.LoraColabSyncOutput{}, diag.NewFault(contract.ErrWorkerUnavailable, "colab runner unavailable", nil)
	}
	syncPayload, err := json.Marshal(trainSyncScriptPayload{ProjectName: detail.Summary.Name, LoraRoot: s.cfg.Prefs().Lora.Cloud.LoraRoot, TailLines: s.cfg.Prefs().Lora.Progress.TailLines})
	if err != nil {
		return contract.LoraColabSyncOutput{}, err
	}
	execRes, err := s.deps.Colab.ExecRemote(ctx, contract.RemoteExecRequest{SessionName: in.SessionName, Script: "LORA_TRAIN_SYNC_JSON=" + string(syncPayload)}, nil)
	if err != nil {
		return contract.LoraColabSyncOutput{}, err
	}
	out := contract.LoraColabSyncOutput{ProjectName: detail.Summary.Name, RemoteCheckpoints: []string{}, TailLog: execRes.Output}
	for _, line := range strings.Split(strings.TrimSpace(execRes.Output), "\n") {
		var parsed contract.LoraColabSyncOutput
		if json.Unmarshal([]byte(strings.TrimSpace(line)), &parsed) == nil && (len(parsed.RemoteCheckpoints) > 0 || parsed.TrainRunning || parsed.ExitCode != nil) {
			out.TrainRunning, out.ExitCode = parsed.TrainRunning, parsed.ExitCode
			if parsed.RemoteCheckpoints != nil {
				out.RemoteCheckpoints = parsed.RemoteCheckpoints
			}
			if parsed.TailLog != "" {
				out.TailLog = parsed.TailLog
			}
		}
	}
	slices.Sort(out.RemoteCheckpoints)
	rBytes, err := json.Marshal(remoteProjectState{SessionName: in.SessionName, RemoteCheckpoints: out.RemoteCheckpoints})
	if err != nil {
		return contract.LoraColabSyncOutput{}, err
	}
	now := formatTS(time.Now().UTC())
	_ = s.work.Change(ctx, func(c *work.Change) error {
		_, err := c.Tx().ExecContext(ctx, `UPDATE lora_projects SET remote_state_json = ?, updated_at = ? WHERE name = ?`, string(rBytes), now, detail.Summary.Name)
		return err
	})
	return out, nil
}
func (s *Service) FetchColabModels(ctx context.Context, access auth.Access, in contract.LoraColabFetchModelsInput) (contract.RemoteExecOutput, error) {
	detail, err := s.GetProject(ctx, access, in.ProjectName)
	if err != nil {
		return contract.RemoteExecOutput{}, err
	}
	if s.deps.Colab == nil {
		return contract.RemoteExecOutput{}, diag.NewFault(contract.ErrWorkerUnavailable, "colab runner unavailable", nil)
	}
	models := in.ModelNames
	if len(models) == 0 {
		models = []string{detail.Summary.BaseModel}
	}
	payload, err := json.Marshal(fetchModelsScriptPayload{ProjectName: detail.Summary.Name, Models: models, DriveRoot: s.cfg.Prefs().Lora.Cloud.DriveRoot})
	if err != nil {
		return contract.RemoteExecOutput{}, err
	}
	return s.deps.Colab.ExecRemote(ctx, contract.RemoteExecRequest{SessionName: in.SessionName, Script: "LORA_FETCH_MODELS_JSON=" + string(payload), Stream: true}, nil)
}

type projectSnapshot struct {
	Preset          string         `json:"preset"`
	BaseModel       string         `json:"baseModel"`
	PredictionType  string         `json:"predictionType"`
	TriggerWord     string         `json:"triggerWord"`
	Revision        string         `json:"revision"`
	ConfigJSON      string         `json:"configJson"`
	CalibrationJSON string         `json:"calibrationJson"`
	RemoteStateJSON string         `json:"remoteStateJson"`
	CreatedAt       string         `json:"createdAt"`
	UpdatedAt       string         `json:"updatedAt"`
	Items           []snapshotItem `json:"items"`
}
type snapshotItem struct {
	SHA256          string `json:"sha256"`
	GroupFolder     string `json:"groupFolder"`
	CaptionOverride string `json:"captionOverride"`
	Excluded        int    `json:"excluded"`
	MaskRectsJSON   string `json:"maskRectsJson"`
	UpdatedAt       string `json:"updatedAt"`
}
type projectSnapshotter struct{ svc *Service }

func (p *projectSnapshotter) Revision(ctx context.Context, id string) (string, error) {
	var rev string
	err := p.svc.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		err := q.QueryRowContext(rctx, `SELECT revision FROM lora_projects WHERE name = ?`, id).Scan(&rev)
		if errors.Is(err, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, fmt.Sprintf("lora project %s not found", id), map[string]any{"projectName": id})
		}
		return err
	})
	return rev, err
}
func (p *projectSnapshotter) Snapshot(ctx context.Context, id string) (json.RawMessage, error) {
	var snap projectSnapshot
	err := p.svc.db.Read(ctx, func(rctx context.Context, q store.Querier) error {
		if err := q.QueryRowContext(rctx, `SELECT preset, base_model, prediction_type, trigger_word, revision, config_json, calibration_override_json, remote_state_json, created_at, updated_at FROM lora_projects WHERE name = ?`, id).Scan(
			&snap.Preset, &snap.BaseModel, &snap.PredictionType, &snap.TriggerWord, &snap.Revision,
			&snap.ConfigJSON, &snap.CalibrationJSON, &snap.RemoteStateJSON, &snap.CreatedAt, &snap.UpdatedAt,
		); err != nil {
			return err
		}
		rows, err := q.QueryContext(rctx, `SELECT sha256, group_folder, caption_override, excluded, mask_rects_json, updated_at FROM lora_project_items WHERE project_name = ? ORDER BY sha256 ASC`, id)
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var it snapshotItem
			if err := rows.Scan(&it.SHA256, &it.GroupFolder, &it.CaptionOverride, &it.Excluded, &it.MaskRectsJSON, &it.UpdatedAt); err != nil {
				return err
			}
			snap.Items = append(snap.Items, it)
		}
		return rows.Err()
	})
	if err != nil {
		return nil, err
	}
	return json.Marshal(snap)
}
func (p *projectSnapshotter) Restore(ctx context.Context, id string, raw json.RawMessage) error {
	var snap projectSnapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		return err
	}
	now := formatTS(time.Now().UTC())
	rev := nextRevision(id + now)
	return p.svc.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(ctx, `UPDATE lora_projects SET preset = ?, base_model = ?, prediction_type = ?, trigger_word = ?, revision = ?, config_json = ?, calibration_override_json = ?, remote_state_json = ?, updated_at = ? WHERE name = ?`,
			snap.Preset, snap.BaseModel, snap.PredictionType, snap.TriggerWord, rev, snap.ConfigJSON, snap.CalibrationJSON, snap.RemoteStateJSON, now, id); err != nil {
			return err
		}
		if _, err := c.Tx().ExecContext(ctx, `DELETE FROM lora_project_items WHERE project_name = ?`, id); err != nil {
			return err
		}
		for _, it := range snap.Items {
			if _, err := c.Tx().ExecContext(ctx, `INSERT INTO lora_project_items (project_name, sha256, group_folder, caption_override, excluded, mask_rects_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
				id, it.SHA256, it.GroupFolder, it.CaptionOverride, it.Excluded, it.MaskRectsJSON, it.UpdatedAt); err != nil {
				return err
			}
		}
		return touchProjectTx(ctx, c, id, rev, now)
	})
}
