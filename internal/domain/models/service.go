// repo-kit: allow length reason="cohesive models domain service"
package models

import (
	"cmp"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	toml "github.com/pelletier/go-toml/v2"
	"hash"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const modelsDDL = `
CREATE TABLE model_entries (
    id TEXT PRIMARY KEY, dest TEXT NOT NULL, save_as TEXT NOT NULL, source TEXT NOT NULL,
    group_name TEXT NOT NULL, tier TEXT NOT NULL, url TEXT NOT NULL, release_asset TEXT NOT NULL,
    bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, installed INTEGER NOT NULL, verified INTEGER NOT NULL,
    local_path TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_model_entries_group_tier ON model_entries (group_name, tier);`

const (
	resKindModel    contract.ResourceKind = "model"
	selectModelCols string                = `id, dest, save_as, source, group_name, tier, url, release_asset, bytes, sha256, installed, verified, local_path, updated_at`
)

var (
	modelFileExts = []string{".safetensors", ".ckpt", ".pt", ".pth", ".onnx", ".bin"}
	tierByAlias   = map[string]contract.StageTier{
		"required": contract.TierRequired, "style_lora": contract.TierStyleLora, "stylelora": contract.TierStyleLora,
		"character_lora": contract.TierCharacterLora, "characterlora": contract.TierCharacterLora,
		"optional_extra": contract.TierOptionalExtra, "optionalextra": contract.TierOptionalExtra,
	}
	tierRankOrder = []contract.StageTier{"", contract.TierOptionalExtra, contract.TierCharacterLora, contract.TierStyleLora, contract.TierRequired}
)

// Schema returns the relational DDL fragment owned by the models domain.
func Schema() store.Fragment {
	return store.Fragment{Owner: "models", DDL: modelsDDL, Tables: map[string]store.DataClass{"model_entries": store.ClassUser}}
}

// SecretReader provides narrow read-only secret lookup for authenticated model downloads.
type SecretReader interface {
	GetSecret(key string) (string, error)
}

// SecretReaderFunc adapts a plain function to SecretReader.
type SecretReaderFunc func(key string) (string, error)

// GetSecret invokes f(key).
func (f SecretReaderFunc) GetSecret(key string) (string, error) {
	if f == nil {
		return "", nil
	}
	return f(key)
}

// Options configures filesystem directories for the models domain service.
type Options struct{ DataDir, RepoRoot, ComfyRoot, VisionDir string }

// Service manages model inventory, stage profiles, vision ONNX model specs, and background downloads.
type Service struct {
	db                                      *store.DB
	work                                    *work.Engine
	cfg                                     *config.Handle
	httpClient                              *http.Client
	secrets                                 SecretReader
	dataDir, repoRoot, comfyRoot, visionDir string
	manifest                                *manifestCatalog
}

// New constructs the models domain service, seeds manifest entries into SQLite, and registers JobModelDownload.
func New(db *store.DB, w *work.Engine, cfg *config.Handle, httpClient *http.Client, secrets SecretReader, opts Options) (*Service, error) {
	repoRoot := resolveManifestRoot(opts.RepoRoot)
	comfyRoot, visionDir := opts.ComfyRoot, opts.VisionDir
	if opts.DataDir != "" {
		comfyRoot = cmp.Or(comfyRoot, filepath.Join(opts.DataDir, "comfyui"))
		visionDir = cmp.Or(visionDir, filepath.Join(opts.DataDir, "models", "vision"))
	}
	svc := &Service{
		db: db, work: w, cfg: cfg, httpClient: httpClient, secrets: secrets,
		dataDir: opts.DataDir, repoRoot: repoRoot, comfyRoot: comfyRoot, visionDir: visionDir,
		manifest: loadManifestCatalog(repoRoot),
	}
	if w != nil {
		w.RegisterJob(work.JobKind{Name: contract.JobModelDownload, Domain: contract.DomainNetwork, Run: svc.runDownloadJob})
	}
	if db != nil && w != nil {
		if err := svc.seedManifestEntries(context.Background()); err != nil {
			return nil, err
		}
	}
	return svc, nil
}

// Schema returns the relational DDL fragment owned by this service.
func (s *Service) Schema() store.Fragment { return Schema() }

func hasParentTraversal(raw string) bool {
	for _, seg := range strings.FieldsFunc(filepath.ToSlash(raw), func(r rune) bool { return r == '/' }) {
		if seg == ".." {
			return true
		}
	}
	return false
}

func evalExistingAncestor(absTarget string) (string, error) {
	cur := absTarget
	var tail []string
	for {
		if _, err := os.Lstat(cur); err == nil {
			resolved, rErr := filepath.EvalSymlinks(cur)
			if rErr != nil {
				return "", rErr
			}
			for i := len(tail) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, tail[i])
			}
			return resolved, nil
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return absTarget, nil
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func isWithinManagedRoot(root, candidate string) bool {
	if strings.TrimSpace(root) == "" {
		return false
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return false
	}
	if realR, rErr := evalExistingAncestor(absRoot); rErr == nil {
		absRoot = realR
	}
	absCand, err := filepath.Abs(candidate)
	if err != nil {
		return false
	}
	realCand, err := evalExistingAncestor(absCand)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(absRoot, realCand)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func (s *Service) validateManagedModelPath(candidate string) (string, error) {
	clean := strings.TrimSpace(candidate)
	if clean == "" || hasParentTraversal(clean) {
		return "", diag.NewFault(contract.ErrValidation, "invalid model filesystem path", map[string]any{"path": candidate})
	}
	absCand, err := filepath.Abs(clean)
	if err != nil {
		return "", diag.Wrap(err, contract.ErrValidation, "invalid model filesystem path", map[string]any{"path": candidate})
	}
	if !isWithinManagedRoot(s.comfyRoot, absCand) && !isWithinManagedRoot(s.visionDir, absCand) {
		return "", diag.NewFault(contract.ErrValidation, "model path escapes managed model directories", map[string]any{"path": candidate})
	}
	return absCand, nil
}

func (s *Service) resolveSafeModelDestPath(dest, saveAs string) (string, error) {
	cleanSave := strings.TrimSpace(saveAs)
	if cleanSave == "" || cleanSave == "." || cleanSave == ".." || strings.ContainsAny(cleanSave, `/\:`) || filepath.Base(cleanSave) != cleanSave {
		return "", diag.NewFault(contract.ErrValidation, "model saveAs must be a single safe filename", map[string]any{"saveAs": saveAs})
	}
	cleanDest := strings.TrimPrefix(strings.TrimSpace(filepath.ToSlash(dest)), "/")
	if cleanDest == "" || cleanDest == "." || hasParentTraversal(cleanDest) || strings.ContainsRune(cleanDest, ':') || filepath.IsAbs(dest) {
		return "", diag.NewFault(contract.ErrValidation, "model dest must be a clean relative directory path", map[string]any{"dest": dest})
	}
	joined := filepath.Join(s.comfyRoot, filepath.FromSlash(cleanDest), cleanSave)
	return s.validateManagedModelPath(joined)
}

func resolveManifestRoot(explicit string) string {
	if explicit != "" {
		return explicit
	}
	cur, _ := os.Getwd()
	for range 0x06 {
		if st, err := os.Stat(filepath.Join(cur, "manifest.toml")); cur != "" && err == nil && !st.IsDir() {
			return cur
		}
		if parent := filepath.Dir(cur); parent != cur {
			cur = parent
		} else {
			break
		}
	}
	return "."
}

type rawManifest struct {
	Repo         struct{ Github, ReleaseTag string } `toml:"repo"`
	VisionModels map[string]rawVisionModel           `toml:"vision_models"`
	Profiles     map[string]rawProfile               `toml:"profiles"`
	Models       []rawModel                          `toml:"models"`
}
type rawVisionModel struct {
	Name, Path, URL, SHA256 string
	SizeBytes               int64 `toml:"size_bytes"`
	InputSide               int   `toml:"input_side"`
	NumClasses              int   `toml:"num_classes"`
	FullSide                int   `toml:"full_side"`
	CropSide                int   `toml:"crop_side"`
}
type rawProfile struct{ Groups, Include, Exclude []string }

type rawModel struct {
	ID, Dest, Source, Group, URL, SHA256 string
	SaveAs                               string `toml:"save_as"`
	StageTier                            string `toml:"stage_tier"`
	ReleaseAsset                         string `toml:"release_asset"`
	Bytes                                int64  `toml:"bytes"`
}
type manifestCatalog struct {
	githubRepo, releaseTag string
	models                 []contract.ModelSpec
	visionSpecs            []contract.VisionModelSpec
	profiles               map[string]rawProfile
	profileOrder           []string
}

func loadManifestCatalog(repoRoot string) *manifestCatalog {
	cat := &manifestCatalog{
		githubRepo: "ArsvineZhu/Comfy-Workbench", releaseTag: "models-v1",
		models: []contract.ModelSpec{
			{ID: "wai", Dest: "models/checkpoints", SaveAs: "waiIllustriousSDXL_v170.safetensors", Source: "hf", Group: "core", Tier: contract.TierRequired, URL: "https://huggingface.co/LyliaEngine/waiIllustriousSDXL_v170/resolve/main/waiIllustriousSDXL_v170.safetensors"},
			{ID: "noobai_vpred_10", Dest: "models/checkpoints", SaveAs: "noobai-xl-vpred-v1.0.safetensors", Source: "hf", Group: "extra", Tier: contract.TierOptionalExtra, URL: "https://huggingface.co/Laxhar/noobai-XL-Vpred-1.0/resolve/main/NoobAI-XL-Vpred-v1.0.safetensors"},
			{ID: "noob_tile_fp16", Dest: "models/controlnet", SaveAs: "noob_tile_fp16.safetensors", Source: "hf", Group: "extra", Tier: contract.TierOptionalExtra, URL: "https://huggingface.co/Eugeoter/noob-sdxl-controlnet-tile/resolve/main/diffusion_pytorch_model.fp16.safetensors"},
			{ID: "taesdxl_decoder", Dest: "models/vae_approx", SaveAs: "taesdxl_decoder.safetensors", Source: "github_release", Group: "core", Tier: contract.TierRequired, ReleaseAsset: "vae_approx_taesdxl_decoder.safetensors"},
		},
		visionSpecs: mergeVisionSpecs(nil),
		profiles: map[string]rawProfile{
			"minimal":      {Include: []string{"wai", "taesdxl_decoder", "taesdxl_encoder"}},
			"standard":     {Groups: []string{"core"}},
			"full":         {Groups: []string{"core", "extra_loras", "extra"}},
			"noobai-vpred": {Groups: []string{"core"}, Include: []string{"noobai_vpred_10", "noob_tile_fp16"}, Exclude: []string{"wai"}},
		},
		profileOrder: []string{"minimal", "standard", "full", "noobai-vpred"},
	}
	rawBytes, err := os.ReadFile(filepath.Join(repoRoot, "manifest.toml"))
	if repoRoot == "" || err != nil {
		return cat
	}
	var parsed rawManifest
	if toml.Unmarshal(rawBytes, &parsed) != nil {
		return cat
	}
	cat.githubRepo, cat.releaseTag = cmp.Or(strings.TrimSpace(parsed.Repo.Github), cat.githubRepo), cmp.Or(strings.TrimSpace(parsed.Repo.ReleaseTag), cat.releaseTag)
	if len(parsed.Models) > 0 {
		list := make([]contract.ModelSpec, 0, len(parsed.Models))
		for _, rm := range parsed.Models {
			u := strings.TrimSpace(rm.URL)
			if u == "" && rm.Source == "github_release" && rm.ReleaseAsset != "" && cat.githubRepo != "" && cat.releaseTag != "" {
				u = fmt.Sprintf("https://github.com/%s/releases/download/%s/%s", cat.githubRepo, cat.releaseTag, rm.ReleaseAsset)
			}
			list = append(list, contract.ModelSpec{
				ID: strings.TrimSpace(rm.ID), Dest: filepath.ToSlash(strings.TrimSpace(rm.Dest)), SaveAs: strings.TrimSpace(rm.SaveAs),
				Source: strings.TrimSpace(rm.Source), Group: strings.TrimSpace(rm.Group), Tier: normalizeStageTier(rm.StageTier, rm.Group),
				URL: u, ReleaseAsset: strings.TrimSpace(rm.ReleaseAsset), Bytes: rm.Bytes, SHA256: strings.ToLower(strings.TrimSpace(rm.SHA256)),
			})
		}
		cat.models = list
	}
	for k, p := range parsed.Profiles {
		cat.profiles[k] = p
		if !slices.Contains(cat.profileOrder, k) {
			cat.profileOrder = append(cat.profileOrder, k)
		}
	}
	if len(parsed.VisionModels) > 0 {
		cat.visionSpecs = mergeVisionSpecs(parsed.VisionModels)
	}
	return cat
}
func mergeVisionSpecs(rawMap map[string]rawVisionModel) []contract.VisionModelSpec {
	base := []struct {
		rawKey string
		spec   contract.VisionModelSpec
	}{
		{"pixai_onnx", contract.VisionModelSpec{Key: "pixai-tagger", Name: "PixAI Tagger", RelPath: "pixai-tagger-v1.0/model_fp16.onnx", URL: "https://huggingface.co/Mexes/pixai-tagger-v1.0-onnx-fp32-fp16-int8/resolve/0800778563144a0e6fdf41ddadd84aae3cb0dbcf/model_fp16.onnx?download=true", SHA256: "cd668e6760bb58ec400ce1b0286e5c9133f83b543caac6a378406b7d56f8c303", InputSide: 0x3f0, NumClasses: 0x789d}},
		{"u2net", contract.VisionModelSpec{Key: "u2net", Name: "U2Net", RelPath: "u2net/u2net.onnx", URL: "https://huggingface.co/skillsafe-ai/u2net/resolve/main/u2net.onnx", SHA256: "8d10d2f3bb75ae3b6d527c77944fc5e7dcd94b29809d47a739a7a728a912b491", InputSide: 0x140}},
		{"watermark_detector", contract.VisionModelSpec{Key: "yolo11-watermark", Name: "Watermark Detector", RelPath: "watermark/yolo11.onnx", URL: "https://huggingface.co/ayan4m1/Watermark-Detection-YOLO11-ONNX/resolve/7ff5f79c5d6c2b72b5be446eff47c7e2c4eede13/onnx/model.onnx", SHA256: "f3638870eedb2ac4ea202d25da35ac2ae520ba33d572479d1d9cfc671aaa253e", FullSide: 0x3c0, CropSide: 0x280}},
		{"pixai_config", contract.VisionModelSpec{Key: "pixai-config", Name: "PixAI Tagger Configuration", RelPath: "pixai-tagger-v1.0/config.json", URL: "https://huggingface.co/pixai-labs/pixai-tagger-v1.0/resolve/main/config.json"}},
	}
	var out []contract.VisionModelSpec
	for _, item := range base {
		sp := item.spec
		if rm, ok := rawMap[item.rawKey]; ok {
			sp.Name, sp.URL = cmp.Or(rm.Name, sp.Name), cmp.Or(rm.URL, sp.URL)
			if rm.Path != "" {
				sp.RelPath = filepath.ToSlash(rm.Path)
			}
			sp.SizeBytes, sp.SHA256 = cmp.Or(rm.SizeBytes, sp.SizeBytes), cmp.Or(strings.ToLower(strings.TrimSpace(rm.SHA256)), sp.SHA256)
			sp.InputSide, sp.NumClasses, sp.FullSide, sp.CropSide = cmp.Or(rm.InputSide, sp.InputSide), cmp.Or(rm.NumClasses, sp.NumClasses), cmp.Or(rm.FullSide, sp.FullSide), cmp.Or(rm.CropSide, sp.CropSide)
		}
		if sp.RelPath != "" {
			out = append(out, sp)
		}
	}
	return out
}
func normalizeStageTier(rawTier, group string) contract.StageTier {
	if t, ok := tierByAlias[strings.ToLower(strings.TrimSpace(rawTier))]; ok {
		return t
	}
	if strings.EqualFold(strings.TrimSpace(group), "core") {
		return contract.TierRequired
	}
	return contract.TierOptionalExtra
}
func stageTierPriority(t contract.StageTier) int { return max(0, slices.Index(tierRankOrder, t)) }

func emitModelEvent(c *work.Change, id string, ev contract.DomainEvent) {
	ref := contract.ResourceRef{Kind: resKindModel, ID: id}
	c.Emit(ev, []string{string(contract.AreaModels)}, &ref, contract.SensMetadata)
}
func (s *Service) seedManifestEntries(ctx context.Context) error {
	if s.work == nil || len(s.manifest.models) == 0 {
		return nil
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	return s.work.Change(ctx, func(c *work.Change) error {
		for _, sp := range s.manifest.models {
			localPath, installed := s.resolveModelDestPath(sp.Dest, sp.SaveAs), 0
			if st, err := os.Stat(localPath); err == nil && !st.IsDir() && (sp.Bytes <= 0 || st.Size() == sp.Bytes) {
				installed = 1
			} else {
				localPath = ""
			}
			if _, err := c.Tx().ExecContext(ctx, `INSERT INTO model_entries (`+selectModelCols+`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?) ON CONFLICT(id) DO NOTHING`,
				sp.ID, sp.Dest, sp.SaveAs, sp.Source, sp.Group, string(sp.Tier), sp.URL, sp.ReleaseAsset, sp.Bytes, sp.SHA256, installed, localPath, now); err != nil {
				return err
			}
		}
		return nil
	})
}
func (s *Service) resolveModelDestPath(dest, saveAs string) string {
	return filepath.Join(s.comfyRoot, filepath.FromSlash(strings.TrimPrefix(filepath.ToSlash(dest), "/")), saveAs)
}
func scanModelRow(scanner interface{ Scan(dest ...any) error }) (contract.ModelEntry, error) {
	var entry contract.ModelEntry
	var tierStr, updatedRaw string
	var installed, verified int
	if err := scanner.Scan(&entry.Spec.ID, &entry.Spec.Dest, &entry.Spec.SaveAs, &entry.Spec.Source, &entry.Spec.Group, &tierStr,
		&entry.Spec.URL, &entry.Spec.ReleaseAsset, &entry.Spec.Bytes, &entry.Spec.SHA256, &installed, &verified, &entry.LocalPath, &updatedRaw); err != nil {
		return contract.ModelEntry{}, err
	}
	entry.Spec.Tier, entry.Spec.Installed, entry.Spec.Verified = contract.StageTier(tierStr), installed != 0, verified != 0
	entry.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedRaw)
	return entry, nil
}

// GetModel retrieves a single model entry by ID.
func (s *Service) GetModel(ctx context.Context, id string) (contract.ModelEntry, error) {
	var out contract.ModelEntry
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		m, sErr := scanModelRow(q.QueryRowContext(ctx, `SELECT `+selectModelCols+` FROM model_entries WHERE id = ?`, strings.TrimSpace(id)))
		if errors.Is(sErr, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, "model entry not found", map[string]any{"id": id})
		}
		out = m
		return sErr
	})
	return out, err
}

// ListModels lists tracked model entries filtered by optional group, tier, and installed flag.
func (s *Service) ListModels(ctx context.Context, group, tier string, installedOnly bool) ([]contract.ModelEntry, error) {
	out := []contract.ModelEntry{}
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		rows, qErr := q.QueryContext(ctx, `SELECT `+selectModelCols+` FROM model_entries ORDER BY id ASC`)
		if qErr != nil {
			return qErr
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			m, sErr := scanModelRow(rows)
			if sErr != nil {
				return sErr
			}
			if (group == "" || strings.EqualFold(m.Spec.Group, group)) && (tier == "" || strings.EqualFold(string(m.Spec.Tier), tier)) && (!installedOnly || m.Spec.Installed) {
				out = append(out, m)
			}
		}
		return rows.Err()
	})
	return out, err
}

// VisionSpecs returns all vision ONNX model specifications with live local installation status.
func (s *Service) VisionSpecs(_ context.Context) ([]contract.VisionModelSpec, error) {
	out := make([]contract.VisionModelSpec, len(s.manifest.visionSpecs))
	for i, sp := range s.manifest.visionSpecs {
		if st, err := os.Stat(filepath.Join(s.visionDir, filepath.FromSlash(sp.RelPath))); err == nil && !st.IsDir() {
			sp.Installed = sp.SizeBytes <= 0 || st.Size() == sp.SizeBytes
		}
		out[i] = sp
	}
	return out, nil
}

// StageProfiles returns all built-in and manifest stage profiles resolved against the current model inventory.
func (s *Service) StageProfiles(ctx context.Context) ([]contract.StageProfileView, error) {
	out := make([]contract.StageProfileView, 0, len(s.manifest.profileOrder))
	for _, name := range s.manifest.profileOrder {
		prof, ok := s.manifest.profiles[name]
		if !ok {
			continue
		}
		resolved, err := s.ResolveStageProfile(ctx, name, nil, nil)
		if err != nil {
			return nil, err
		}
		var totalBytes int64
		for _, m := range resolved {
			totalBytes += m.Bytes
		}
		out = append(out, contract.StageProfileView{
			Name: name, Groups: slices.Clone(prof.Groups), Include: slices.Clone(prof.Include),
			Exclude: slices.Clone(prof.Exclude), TotalBytes: totalBytes, ModelsCount: len(resolved), Models: resolved,
		})
	}
	return out, nil
}

// ResolveStageProfile resolves and deduplicates models for a named stage profile by highest StageTier priority.
func (s *Service) ResolveStageProfile(ctx context.Context, profile string, includeTiers []contract.StageTier, extraIDs []string) ([]contract.ModelSpec, error) {
	prof, ok := s.manifest.profiles[profile]
	if !ok {
		return nil, diag.NewFault(contract.ErrNotFound, "stage profile not found", map[string]any{"profile": profile})
	}
	entries, err := s.ListModels(ctx, "", "", false)
	if err != nil {
		return nil, err
	}
	byID, selected := make(map[string]contract.ModelSpec, len(entries)), make(map[string]contract.ModelSpec)
	for _, e := range entries {
		byID[e.Spec.ID] = e.Spec
	}
	mergeSpec := func(sp contract.ModelSpec, overrideTier contract.StageTier) {
		if slices.Contains(prof.Exclude, sp.ID) {
			return
		}
		if overrideTier != "" && stageTierPriority(overrideTier) > stageTierPriority(sp.Tier) {
			sp.Tier = overrideTier
		}
		if cur, exists := selected[sp.ID]; !exists || stageTierPriority(sp.Tier) > stageTierPriority(cur.Tier) {
			selected[sp.ID] = sp
		}
	}
	for _, e := range entries {
		if slices.Contains(prof.Groups, e.Spec.Group) {
			mergeSpec(e.Spec, "")
		}
	}
	for _, incID := range prof.Include {
		if sp, found := byID[incID]; found {
			mergeSpec(sp, contract.TierRequired)
		}
	}
	for _, extID := range extraIDs {
		if sp, found := byID[extID]; found {
			mergeSpec(sp, contract.TierOptionalExtra)
		}
	}
	out := make([]contract.ModelSpec, 0, len(selected))
	for _, sp := range selected {
		if len(includeTiers) == 0 || slices.Contains(includeTiers, sp.Tier) {
			out = append(out, sp)
		}
	}
	slices.SortFunc(out, func(a, b contract.ModelSpec) int {
		return cmp.Or(stageTierPriority(b.Tier)-stageTierPriority(a.Tier), strings.Compare(a.ID, b.ID))
	})
	return out, nil
}

// ScanInventory scans local ComfyUI and vision model directories and reconciles model_entries.
func (s *Service) ScanInventory(ctx context.Context) ([]contract.ModelEntry, error) {
	entries, err := s.ListModels(ctx, "", "", false)
	if err != nil {
		return nil, err
	}
	knownPaths := make(map[string]bool, len(entries))
	type statusPatch struct {
		id, localPath       string
		installed, verified int
		size                int64
	}
	var patches []statusPatch
	for _, e := range entries {
		cand := cmp.Or(e.LocalPath, s.resolveModelDestPath(e.Spec.Dest, e.Spec.SaveAs))
		knownPaths[filepath.Clean(cand)] = true
		if st, statErr := os.Stat(cand); statErr == nil && !st.IsDir() && isWithinManagedRoot(s.comfyRoot, cand) {
			patches = append(patches, statusPatch{
				id: e.Spec.ID, installed: 1, verified: boolToInt(e.Spec.Verified && (e.Spec.Bytes <= 0 || st.Size() == e.Spec.Bytes)),
				localPath: cand, size: st.Size(),
			})
		} else if e.Spec.Installed || e.Spec.Verified {
			patches = append(patches, statusPatch{id: e.Spec.ID, size: e.Spec.Bytes})
		}
	}
	var discovered []contract.ModelEntry
	modelsRoot := filepath.Join(s.comfyRoot, "models")
	if st, statErr := os.Stat(modelsRoot); statErr == nil && st.IsDir() {
		_ = filepath.WalkDir(modelsRoot, func(path string, d fs.DirEntry, walkErr error) error {
			if dm, ok := s.discoverLocalModelEntry(modelsRoot, path, d, walkErr, knownPaths); ok {
				discovered = append(discovered, dm)
			}
			return nil
		})
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		for _, p := range patches {
			if _, uErr := c.Tx().ExecContext(ctx, `UPDATE model_entries SET installed = ?, verified = ?, local_path = ?, bytes = CASE WHEN bytes = 0 THEN ? ELSE bytes END, updated_at = ? WHERE id = ?`,
				p.installed, p.verified, p.localPath, p.size, now, p.id); uErr != nil {
				return uErr
			}
		}
		for _, dm := range discovered {
			if _, iErr := c.Tx().ExecContext(ctx, `INSERT INTO model_entries (`+selectModelCols+`) VALUES (?, ?, ?, ?, ?, ?, '', '', ?, '', 1, 0, ?, ?) ON CONFLICT(id) DO UPDATE SET installed = 1, bytes = excluded.bytes, local_path = excluded.local_path, updated_at = excluded.updated_at`,
				dm.Spec.ID, dm.Spec.Dest, dm.Spec.SaveAs, dm.Spec.Source, dm.Spec.Group, string(dm.Spec.Tier), dm.Spec.Bytes, dm.LocalPath, now); iErr != nil {
				return iErr
			}
		}
		emitModelEvent(c, "inventory", contract.EventResourceChanged{Resource: contract.ResourceRef{Kind: resKindModel, ID: "inventory"}, Action: "updated"})
		return nil
	}); err != nil {
		return nil, err
	}
	return s.ListModels(ctx, "", "", false)
}
func (s *Service) discoverLocalModelEntry(modelsRoot, path string, d fs.DirEntry, walkErr error, knownPaths map[string]bool) (contract.ModelEntry, bool) {
	cleanP := filepath.Clean(path)
	if walkErr != nil || d.IsDir() || knownPaths[cleanP] || !slices.Contains(modelFileExts, strings.ToLower(filepath.Ext(d.Name()))) || !isWithinManagedRoot(modelsRoot, cleanP) {
		return contract.ModelEntry{}, false
	}
	info, iErr := os.Stat(cleanP)
	relFromComfy, rErr := filepath.Rel(s.comfyRoot, filepath.Dir(cleanP))
	if iErr != nil || info.IsDir() || rErr != nil {
		return contract.ModelEntry{}, false
	}
	destSlash := filepath.ToSlash(relFromComfy)
	return contract.ModelEntry{
		Spec: contract.ModelSpec{
			ID: "local:" + strings.TrimPrefix(destSlash, "models/") + "/" + d.Name(), Dest: destSlash,
			SaveAs: d.Name(), Source: "local", Group: "local", Tier: contract.TierOptionalExtra, Bytes: info.Size(), Installed: true,
		},
		LocalPath: cleanP,
	}, true
}

// VerifyModel computes the SHA-256 digest of a model's local file and updates its verified state.
func (s *Service) VerifyModel(ctx context.Context, id string) (contract.ModelEntry, error) {
	entry, err := s.GetModel(ctx, id)
	if err != nil {
		return contract.ModelEntry{}, err
	}
	rawPath := entry.LocalPath
	if rawPath == "" {
		if rawPath, err = s.resolveSafeModelDestPath(entry.Spec.Dest, entry.Spec.SaveAs); err != nil {
			return contract.ModelEntry{}, err
		}
	}
	localPath, err := s.validateManagedModelPath(rawPath)
	if err != nil {
		return contract.ModelEntry{}, err
	}
	f, err := os.Open(localPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return contract.ModelEntry{}, diag.Wrap(err, contract.ErrNotFound, "local model file not found", map[string]any{"id": id, "path": localPath})
		}
		return contract.ModelEntry{}, err
	}
	hasher := sha256.New()
	size, copyErr := io.Copy(hasher, f)
	_ = f.Close()
	if copyErr != nil {
		return contract.ModelEntry{}, copyErr
	}
	actualSHA, expectedSHA := hex.EncodeToString(hasher.Sum(nil)), strings.ToLower(strings.TrimSpace(entry.Spec.SHA256))
	verified, now := expectedSHA == "" || actualSHA == expectedSHA, time.Now().UTC().Format(time.RFC3339Nano)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if _, uErr := c.Tx().ExecContext(ctx, `UPDATE model_entries SET installed = 1, verified = ?, bytes = ?, sha256 = ?, local_path = ?, updated_at = ? WHERE id = ?`,
			boolToInt(verified), size, cmp.Or(expectedSHA, actualSHA), localPath, now, entry.Spec.ID); uErr != nil {
			return uErr
		}
		emitModelEvent(c, entry.Spec.ID, contract.EventResourceChanged{Resource: contract.ResourceRef{Kind: resKindModel, ID: entry.Spec.ID}, Action: "updated"})
		return nil
	}); err != nil {
		return contract.ModelEntry{}, err
	}
	if !verified {
		return contract.ModelEntry{}, diag.NewFault(contract.ErrValidation, "model sha256 verification failed", map[string]any{"id": id, "expected": expectedSHA, "actual": actualSHA})
	}
	return s.GetModel(ctx, entry.Spec.ID)
}

// UpsertModel inserts or updates a model catalog entry in SQLite.
func (s *Service) UpsertModel(ctx context.Context, spec contract.ModelSpec, localPath string) (contract.ModelEntry, error) {
	spec.ID, spec.Dest, spec.SaveAs = strings.TrimSpace(spec.ID), filepath.ToSlash(strings.TrimSpace(spec.Dest)), strings.TrimSpace(spec.SaveAs)
	if spec.ID == "" || spec.Dest == "" || spec.SaveAs == "" {
		return contract.ModelEntry{}, diag.NewFault(contract.ErrValidation, "model id, dest, and saveAs are required", nil)
	}
	resolvedDest, err := s.resolveSafeModelDestPath(spec.Dest, spec.SaveAs)
	if err != nil {
		return contract.ModelEntry{}, err
	}
	spec.Source, spec.Group, spec.Tier = cmp.Or(spec.Source, "custom"), cmp.Or(spec.Group, "extra"), cmp.Or(spec.Tier, contract.TierOptionalExtra)
	spec.SHA256 = strings.ToLower(strings.TrimSpace(spec.SHA256))
	if strings.TrimSpace(localPath) != "" {
		validatedLocal, vErr := s.validateManagedModelPath(localPath)
		if vErr != nil {
			return contract.ModelEntry{}, vErr
		}
		localPath = validatedLocal
	} else {
		if st, statErr := os.Stat(resolvedDest); statErr == nil && !st.IsDir() {
			localPath, spec.Installed, spec.Bytes = resolvedDest, true, cmp.Or(spec.Bytes, st.Size())
		}
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if _, execErr := c.Tx().ExecContext(ctx, `INSERT INTO model_entries (`+selectModelCols+`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET dest = excluded.dest, save_as = excluded.save_as, source = excluded.source, group_name = excluded.group_name, tier = excluded.tier, url = excluded.url, release_asset = excluded.release_asset, bytes = excluded.bytes, sha256 = excluded.sha256, installed = excluded.installed, verified = excluded.verified, local_path = excluded.local_path, updated_at = excluded.updated_at`,
			spec.ID, spec.Dest, spec.SaveAs, spec.Source, spec.Group, string(spec.Tier), spec.URL, spec.ReleaseAsset, spec.Bytes, spec.SHA256,
			boolToInt(spec.Installed), boolToInt(spec.Verified), localPath, now); execErr != nil {
			return execErr
		}
		emitModelEvent(c, spec.ID, contract.EventResourceChanged{Resource: contract.ResourceRef{Kind: resKindModel, ID: spec.ID}, Action: "updated"})
		return nil
	}); err != nil {
		return contract.ModelEntry{}, err
	}
	return s.GetModel(ctx, spec.ID)
}

// DeleteModel removes a model entry from SQLite and optionally deletes its local file.
func (s *Service) DeleteModel(ctx context.Context, id string, removeFile bool) error {
	entry, err := s.GetModel(ctx, id)
	if err != nil {
		return err
	}
	if removeFile && entry.LocalPath != "" {
		safePath, vErr := s.validateManagedModelPath(entry.LocalPath)
		if vErr != nil {
			return vErr
		}
		if rmErr := os.Remove(safePath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			return rmErr
		}
	}
	return s.work.Change(ctx, func(c *work.Change) error {
		if _, dErr := c.Tx().ExecContext(ctx, `DELETE FROM model_entries WHERE id = ?`, entry.Spec.ID); dErr != nil {
			return dErr
		}
		emitModelEvent(c, entry.Spec.ID, contract.EventResourceDeleted{Resource: contract.ResourceRef{Kind: resKindModel, ID: entry.Spec.ID}})
		return nil
	})
}
func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// EnqueueDownload validates and enqueues a background model download job on work.Engine.
func (s *Service) EnqueueDownload(ctx context.Context, callerID string, payload contract.ModelDownloadPayload) (contract.JobView, error) {
	payload.ID = strings.TrimSpace(payload.ID)
	if payload.ID == "" {
		return contract.JobView{}, diag.NewFault(contract.ErrValidation, "model id is required", nil)
	}
	if _, _, err := s.resolveDownloadTarget(ctx, payload); err != nil {
		return contract.JobView{}, err
	}
	if s.work == nil {
		return contract.JobView{}, diag.NewFault(contract.ErrInternal, "work engine unavailable", nil)
	}
	resRef := contract.ResourceRef{Kind: resKindModel, ID: payload.ID}
	jobID, err := s.work.Enqueue(ctx, nil, work.EnqueueReq{
		Kind: contract.JobModelDownload, Label: "models.download:" + payload.ID, CallerID: cmp.Or(callerID, "owner"), Payload: payload, Resource: &resRef,
	})
	if err != nil {
		return contract.JobView{}, err
	}
	return s.work.View(ctx, jobID)
}
func openDownloadPartFile(partPath string, resumed bool) (*os.File, hash.Hash, error) {
	hasher := sha256.New()
	if !resumed {
		f, err := os.OpenFile(partPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
		return f, hasher, err
	}
	f, err := os.OpenFile(partPath, os.O_RDWR, 0o600)
	if err != nil {
		return nil, nil, err
	}
	if _, err := io.Copy(hasher, f); err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	if _, err := f.Seek(0, io.SeekEnd); err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	return f, hasher, nil
}

func (s *Service) streamDownloadBody(ctx context.Context, job *work.Job, dst io.Writer, hasher hash.Hash, body io.Reader, spec contract.ModelSpec, resumeOffset, totalBytes int64) (int64, error) {
	progressBytes, progressInterval := int64(1<<20), time.Duration(1<<0x1c)*time.Nanosecond
	if s.cfg != nil {
		tun := s.cfg.Tuning().External.Transfer
		progressBytes, progressInterval = cmp.Or(tun.ProgressBytes, progressBytes), cmp.Or(tun.ProgressInterval, progressInterval)
	}
	written, lastReportBytes, lastReportTime := resumeOffset, resumeOffset, time.Now()
	reportProgress := func(force bool) {
		now := time.Now()
		if !force && (written-lastReportBytes) < progressBytes && now.Sub(lastReportTime) < progressInterval {
			return
		}
		lastReportBytes, lastReportTime = written, now
		totalStep, curStep := max(int(totalBytes>>0x0a), 0), int(written>>0x0a)
		if totalBytes > 0 && totalBytes < (1<<20) {
			totalStep, curStep = int(totalBytes), int(written)
		}
		job.Progress(contract.JobProgress{Kind: "transfer", Phase: "download", Step: curStep, Total: totalStep, Message: fmt.Sprintf("downloading %s (%d bytes)", spec.SaveAs, written)})
	}
	reportProgress(true)
	buf := make([]byte, 1<<16)
	for {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return written, ctxErr
		}
		n, rErr := body.Read(buf)
		if n > 0 {
			if _, wErr := dst.Write(buf[:n]); wErr != nil {
				return written, wErr
			}
			_, _ = hasher.Write(buf[:n])
			written += int64(n)
			reportProgress(false)
		}
		if errors.Is(rErr, io.EOF) {
			reportProgress(true)
			return written, nil
		}
		if rErr != nil {
			return written, diag.Wrap(rErr, contract.ErrUpstream, "stream interrupted during model download", map[string]any{"id": spec.ID})
		}
	}
}

func (s *Service) runDownloadJob(ctx context.Context, job *work.Job) (any, error) {
	if s.httpClient == nil {
		return nil, diag.NewFault(contract.ErrInternal, "external http client not configured", nil)
	}
	var payload contract.ModelDownloadPayload
	if err := job.Payload(&payload); err != nil {
		return nil, diag.Wrap(err, contract.ErrValidation, "invalid model download payload", nil)
	}
	targetSpec, dstPath, err := s.resolveDownloadTarget(ctx, payload)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(targetSpec.URL) == "" {
		return nil, diag.NewFault(contract.ErrValidation, "model has no download url", map[string]any{"id": targetSpec.ID})
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o700); err != nil {
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create destination directory", map[string]any{"dir": filepath.Dir(dstPath)})
	}
	if dstPath, err = s.validateManagedModelPath(dstPath); err != nil {
		return nil, err
	}
	partPath := dstPath + ".part"
	var resumeOffset int64
	if payload.Force {
		_ = os.Remove(partPath)
	} else if st, statErr := os.Stat(partPath); statErr == nil && !st.IsDir() && st.Size() > 0 {
		resumeOffset = st.Size()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetSpec.URL, nil)
	if err != nil {
		return nil, diag.Wrap(err, contract.ErrValidation, "invalid download url", map[string]any{"url": targetSpec.URL})
	}
	s.attachDownloadAuthHeader(req)
	if resumeOffset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", resumeOffset))
	}
	resp, err := s.httpClient.Do(req)
	if err != nil {
		return nil, diag.Wrap(err, contract.ErrUpstream, "model http download failed", map[string]any{"id": targetSpec.ID})
	}
	defer func() { _ = resp.Body.Close() }()
	resumed := false
	switch resp.StatusCode {
	case http.StatusPartialContent:
		resumed = resumeOffset > 0
	case http.StatusOK:
		resumeOffset = 0
	default:
		return nil, diag.NewFault(contract.ErrUpstream, fmt.Sprintf("unexpected download http status %d", resp.StatusCode), map[string]any{"id": targetSpec.ID, "status": resp.StatusCode})
	}
	partFile, hasher, err := openDownloadPartFile(partPath, resumed)
	if err != nil {
		return nil, err
	}
	totalBytes := targetSpec.Bytes
	if resp.ContentLength > 0 {
		totalBytes = resumeOffset + resp.ContentLength
	}
	written, err := s.streamDownloadBody(ctx, job, partFile, hasher, resp.Body, targetSpec, resumeOffset, totalBytes)
	if err != nil {
		_ = partFile.Close()
		return nil, err
	}
	if err := cmp.Or(partFile.Sync(), partFile.Close()); err != nil {
		return nil, err
	}
	actualSHA, expectedSHA := hex.EncodeToString(hasher.Sum(nil)), strings.ToLower(strings.TrimSpace(targetSpec.SHA256))
	if expectedSHA != "" && actualSHA != expectedSHA {
		_ = os.Remove(partPath)
		return nil, diag.NewFault(contract.ErrValidation, "downloaded model sha256 mismatch", map[string]any{"id": targetSpec.ID, "expected": expectedSHA, "actual": actualSHA})
	}
	if err := os.Rename(partPath, dstPath); err != nil {
		return nil, err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if err := s.work.Change(ctx, func(c *work.Change) error {
		if _, execErr := c.Tx().ExecContext(ctx, `INSERT INTO model_entries (`+selectModelCols+`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?) ON CONFLICT(id) DO UPDATE SET url = CASE WHEN excluded.url != '' THEN excluded.url ELSE model_entries.url END, bytes = excluded.bytes, sha256 = excluded.sha256, installed = 1, verified = 1, local_path = excluded.local_path, updated_at = excluded.updated_at`,
			targetSpec.ID, targetSpec.Dest, targetSpec.SaveAs, targetSpec.Source, targetSpec.Group, string(targetSpec.Tier),
			targetSpec.URL, targetSpec.ReleaseAsset, written, actualSHA, dstPath, now); execErr != nil {
			return execErr
		}
		emitModelEvent(c, targetSpec.ID, contract.EventResourceChanged{Resource: contract.ResourceRef{Kind: resKindModel, ID: targetSpec.ID}, Action: "updated"})
		return nil
	}); err != nil {
		return nil, err
	}
	return contract.ModelDownloadResult{ID: targetSpec.ID, LocalPath: dstPath, SHA256: actualSHA, Bytes: written, Resumed: resumed}, nil
}
func (s *Service) resolveDownloadTarget(ctx context.Context, p contract.ModelDownloadPayload) (contract.ModelSpec, string, error) {
	apply := func(sp contract.ModelSpec) contract.ModelSpec {
		sp.URL, sp.SaveAs, sp.SHA256 = cmp.Or(p.URL, sp.URL), cmp.Or(p.SaveAs, sp.SaveAs), cmp.Or(p.ExpectedSHA, sp.SHA256)
		sp.Bytes = cmp.Or(p.ExpectedSize, sp.Bytes)
		if p.Dest != "" {
			sp.Dest = filepath.ToSlash(p.Dest)
		}
		return sp
	}
	for _, vs := range s.manifest.visionSpecs {
		if vs.Key == p.ID {
			if p.Dest != "" || p.SaveAs != "" {
				return contract.ModelSpec{}, "", diag.NewFault(contract.ErrValidation, "vision model destination cannot be overridden", map[string]any{"id": p.ID})
			}
			sp := apply(contract.ModelSpec{ID: vs.Key, Dest: "vision", SaveAs: filepath.Base(vs.RelPath), Source: "vision", Group: "vision", Tier: contract.TierRequired, URL: vs.URL, Bytes: vs.SizeBytes, SHA256: vs.SHA256})
			dst, vErr := s.validateManagedModelPath(filepath.Join(s.visionDir, filepath.FromSlash(vs.RelPath)))
			return sp, dst, vErr
		}
	}
	entry, err := s.GetModel(ctx, p.ID)
	if err != nil {
		if diag.CodeOf(err) != contract.ErrNotFound || p.URL == "" || p.Dest == "" || p.SaveAs == "" {
			return contract.ModelSpec{}, "", err
		}
		sp := apply(contract.ModelSpec{ID: p.ID, Source: "custom", Group: "extra", Tier: contract.TierOptionalExtra})
		dst, dErr := s.resolveSafeModelDestPath(sp.Dest, sp.SaveAs)
		return sp, dst, dErr
	}
	sp := apply(entry.Spec)
	if entry.LocalPath != "" && p.Dest == "" && p.SaveAs == "" {
		dst, vErr := s.validateManagedModelPath(entry.LocalPath)
		return sp, dst, vErr
	}
	dst, dErr := s.resolveSafeModelDestPath(sp.Dest, sp.SaveAs)
	return sp, dst, dErr
}
func (s *Service) attachDownloadAuthHeader(req *http.Request) {
	if s.secrets == nil || req == nil || req.URL == nil {
		return
	}
	host := strings.ToLower(req.URL.Hostname())
	var keys []string
	if host == "huggingface.co" || strings.HasSuffix(host, ".huggingface.co") || host == "hf.co" || strings.HasSuffix(host, ".hf.co") {
		keys = []string{"huggingface.token", "hf_token", "HF_TOKEN"}
	} else if host == "github.com" || strings.HasSuffix(host, ".github.com") {
		keys = []string{"github.token"}
	}
	for _, key := range keys {
		if tok, err := s.secrets.GetSecret(key); err == nil && strings.TrimSpace(tok) != "" {
			req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(tok))
			return
		}
	}
}

type (
	ListModelsInput struct {
		Group         string `json:"group,omitempty"`
		Tier          string `json:"tier,omitempty"`
		InstalledOnly bool   `json:"installedOnly,omitempty"`
	}
	ListModelsOutput struct {
		Items []contract.ModelEntry `json:"items"`
	}
	StageProfilesOutput struct {
		Profiles []contract.StageProfileView `json:"profiles"`
	}
	VisionSpecsOutput struct {
		Specs []contract.VisionModelSpec `json:"specs"`
	}
	VerifyModelInput struct {
		ID string `json:"id"`
	}
	UpsertModelInput struct {
		Spec      contract.ModelSpec `json:"spec"`
		LocalPath string             `json:"localPath,omitempty"`
	}
	DeleteModelInput struct {
		ID         string `json:"id"`
		RemoveFile bool   `json:"removeFile,omitempty"`
	}
)

// Register binds all models capabilities onto the host Catalog with explicit Access and Risk levels.
func (s *Service) Register(cat *catalog.Catalog) error {
	catalog.Register(cat, catalog.Descriptor{Name: "models.list", Summary: "List tracked and installed models", Req: auth.Area(contract.AreaModels, contract.PermRead), Risk: catalog.RiskRead},
		func(ctx context.Context, _ *catalog.CallCtx, in ListModelsInput) (ListModelsOutput, error) {
			items, err := s.ListModels(ctx, in.Group, in.Tier, in.InstalledOnly)
			return ListModelsOutput{Items: items}, err
		})
	catalog.Register(cat, catalog.Descriptor{Name: "models.stageProfiles", Summary: "List stage profiles and tiered deduplicated model sets", Req: auth.Area(contract.AreaModels, contract.PermRead), Risk: catalog.RiskRead},
		func(ctx context.Context, _ *catalog.CallCtx, _ catalog.EmptyInput) (StageProfilesOutput, error) {
			profiles, err := s.StageProfiles(ctx)
			return StageProfilesOutput{Profiles: profiles}, err
		})
	catalog.Register(cat, catalog.Descriptor{Name: "models.visionSpecs", Summary: "List vision ONNX model specifications and local readiness", Req: auth.Area(contract.AreaModels, contract.PermRead), Risk: catalog.RiskRead},
		func(ctx context.Context, _ *catalog.CallCtx, _ catalog.EmptyInput) (VisionSpecsOutput, error) {
			specs, err := s.VisionSpecs(ctx)
			return VisionSpecsOutput{Specs: specs}, err
		})
	catalog.Register(cat, catalog.Descriptor{Name: "models.scan", Summary: "Scan local ComfyUI and vision model directories", Req: auth.Area(contract.AreaModels, contract.PermWrite), Risk: catalog.RiskNormal},
		func(ctx context.Context, _ *catalog.CallCtx, _ catalog.EmptyInput) (ListModelsOutput, error) {
			items, err := s.ScanInventory(ctx)
			return ListModelsOutput{Items: items}, err
		})
	catalog.Register(cat, catalog.Descriptor{Name: "models.verify", Summary: "Verify local model file integrity via SHA-256", Req: auth.Area(contract.AreaModels, contract.PermWrite), Risk: catalog.RiskNormal, Positional: []string{"id"}},
		func(ctx context.Context, _ *catalog.CallCtx, in VerifyModelInput) (contract.ModelEntry, error) {
			return s.VerifyModel(ctx, in.ID)
		})
	catalog.Register(cat, catalog.Descriptor{Name: "models.upsert", Summary: "Insert or update a model entry in the inventory", Req: auth.Area(contract.AreaModels, contract.PermWrite), Risk: catalog.RiskNormal},
		func(ctx context.Context, _ *catalog.CallCtx, in UpsertModelInput) (contract.ModelEntry, error) {
			return s.UpsertModel(ctx, in.Spec, in.LocalPath)
		})
	catalog.Register(cat, catalog.Descriptor{Name: "models.delete", Summary: "Delete a model entry from inventory", Req: auth.Area(contract.AreaModels, contract.PermWrite), Risk: catalog.RiskNormal, Positional: []string{"id"}},
		func(ctx context.Context, _ *catalog.CallCtx, in DeleteModelInput) (catalog.AckOutput, error) {
			return catalog.AckOutput{OK: true}, s.DeleteModel(ctx, in.ID, in.RemoveFile)
		})
	catalog.Register(cat, catalog.Descriptor{Name: "models.download", Summary: "Enqueue a resumable background model download with SHA-256 verification", Req: auth.Area(contract.AreaModels, contract.PermWrite), Risk: catalog.RiskNormal, Positional: []string{"id"}, JobKind: contract.JobModelDownload},
		func(ctx context.Context, x *catalog.CallCtx, in contract.ModelDownloadPayload) (contract.JobView, error) {
			var callerID string
			if x != nil {
				callerID = x.Access.CallerID()
			}
			return s.EnqueueDownload(ctx, callerID, in)
		})
	return nil
}
