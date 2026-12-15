package models

import (
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	toml "github.com/pelletier/go-toml/v2"
)

var (
	tierByAlias = map[string]contract.StageTier{
		"required":       contract.TierRequired,
		"style_lora":     contract.TierStyleLora,
		"stylelora":      contract.TierStyleLora,
		"character_lora": contract.TierCharacterLora,
		"characterlora":  contract.TierCharacterLora,
		"optional_extra": contract.TierOptionalExtra,
		"optionalextra":  contract.TierOptionalExtra,
	}
	tierRankOrder = []contract.StageTier{
		"",
		contract.TierOptionalExtra,
		contract.TierCharacterLora,
		contract.TierStyleLora,
		contract.TierRequired,
	}
)

type rawManifest struct {
	Repo struct {
		Github     string
		ReleaseTag string
	} `toml:"repo"`
	VisionModels map[string]rawVisionModel `toml:"vision_models"`
	Profiles     map[string]rawProfile     `toml:"profiles"`
	Models       []rawModel                `toml:"models"`
}

type rawVisionModel struct {
	Name       string
	Path       string
	URL        string
	SHA256     string
	SizeBytes  int64 `toml:"size_bytes"`
	InputSide  int   `toml:"input_side"`
	NumClasses int   `toml:"num_classes"`
	FullSide   int   `toml:"full_side"`
	CropSide   int   `toml:"crop_side"`
}

type rawProfile struct {
	Groups  []string
	Include []string
	Exclude []string
}

type rawModel struct {
	ID           string
	Dest         string
	Source       string
	Group        string
	URL          string
	SHA256       string
	SaveAs       string `toml:"save_as"`
	StageTier    string `toml:"stage_tier"`
	ReleaseAsset string `toml:"release_asset"`
	Bytes        int64  `toml:"bytes"`
}

type manifestCatalog struct {
	githubRepo   string
	releaseTag   string
	models       []contract.ModelSpec
	visionSpecs  []contract.VisionModelSpec
	profiles     map[string]rawProfile
	profileOrder []string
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

func loadManifestCatalog(repoRoot string) *manifestCatalog {
	cat := &manifestCatalog{
		githubRepo: "ArsvineZhu/Comfy-Workbench",
		releaseTag: "models-v1",
		models: []contract.ModelSpec{
			{
				ID:     "wai",
				Dest:   "models/checkpoints",
				SaveAs: "waiIllustriousSDXL_v170.safetensors",
				Source: "hf",
				Group:  "core",
				Tier:   contract.TierRequired,
				URL:    "https://huggingface.co/LyliaEngine/waiIllustriousSDXL_v170/resolve/main/waiIllustriousSDXL_v170.safetensors",
			},
			{
				ID:     "noobai_vpred_10",
				Dest:   "models/checkpoints",
				SaveAs: "noobai-xl-vpred-v1.0.safetensors",
				Source: "hf",
				Group:  "extra",
				Tier:   contract.TierOptionalExtra,
				URL:    "https://huggingface.co/Laxhar/noobai-XL-Vpred-1.0/resolve/main/NoobAI-XL-Vpred-v1.0.safetensors",
			},
			{
				ID:     "noob_tile_fp16",
				Dest:   "models/controlnet",
				SaveAs: "noob_tile_fp16.safetensors",
				Source: "hf",
				Group:  "extra",
				Tier:   contract.TierOptionalExtra,
				URL:    "https://huggingface.co/Eugeoter/noob-sdxl-controlnet-tile/resolve/main/diffusion_pytorch_model.fp16.safetensors",
			},
			{
				ID:           "taesdxl_decoder",
				Dest:         "models/vae_approx",
				SaveAs:       "taesdxl_decoder.safetensors",
				Source:       "github_release",
				Group:        "core",
				Tier:         contract.TierRequired,
				ReleaseAsset: "vae_approx_taesdxl_decoder.safetensors",
			},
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
	cat.githubRepo = cmp.Or(strings.TrimSpace(parsed.Repo.Github), cat.githubRepo)
	cat.releaseTag = cmp.Or(strings.TrimSpace(parsed.Repo.ReleaseTag), cat.releaseTag)
	if len(parsed.Models) > 0 {
		list := make([]contract.ModelSpec, 0, len(parsed.Models))
		for _, rm := range parsed.Models {
			u := strings.TrimSpace(rm.URL)
			if u == "" && rm.Source == "github_release" && rm.ReleaseAsset != "" && cat.githubRepo != "" && cat.releaseTag != "" {
				u = fmt.Sprintf("https://github.com/%s/releases/download/%s/%s", cat.githubRepo, cat.releaseTag, rm.ReleaseAsset)
			}
			list = append(list, contract.ModelSpec{
				ID:           strings.TrimSpace(rm.ID),
				Dest:         filepath.ToSlash(strings.TrimSpace(rm.Dest)),
				SaveAs:       strings.TrimSpace(rm.SaveAs),
				Source:       strings.TrimSpace(rm.Source),
				Group:        strings.TrimSpace(rm.Group),
				Tier:         normalizeStageTier(rm.StageTier, rm.Group),
				URL:          u,
				ReleaseAsset: strings.TrimSpace(rm.ReleaseAsset),
				Bytes:        rm.Bytes,
				SHA256:       strings.ToLower(strings.TrimSpace(rm.SHA256)),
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
		{
			"pixai_onnx",
			contract.VisionModelSpec{
				Key:        "pixai-tagger",
				Name:       "PixAI Tagger",
				RelPath:    "pixai-tagger-v1.0/model_fp16.onnx",
				URL:        "https://huggingface.co/Mexes/pixai-tagger-v1.0-onnx-fp32-fp16-int8/resolve/0800778563144a0e6fdf41ddadd84aae3cb0dbcf/model_fp16.onnx?download=true",
				SHA256:     "cd668e6760bb58ec400ce1b0286e5c9133f83b543caac6a378406b7d56f8c303",
				InputSide:  0x3f0,
				NumClasses: 0x789d,
			},
		},
		{
			"u2net",
			contract.VisionModelSpec{
				Key:       "u2net",
				Name:      "U2Net",
				RelPath:   "u2net/u2net.onnx",
				URL:       "https://huggingface.co/skillsafe-ai/u2net/resolve/main/u2net.onnx",
				SHA256:    "8d10d2f3bb75ae3b6d527c77944fc5e7dcd94b29809d47a739a7a728a912b491",
				InputSide: 0x140,
			},
		},
		{
			"watermark_detector",
			contract.VisionModelSpec{
				Key:      "yolo11-watermark",
				Name:     "Watermark Detector",
				RelPath:  "watermark/yolo11.onnx",
				URL:      "https://huggingface.co/ayan4m1/Watermark-Detection-YOLO11-ONNX/resolve/7ff5f79c5d6c2b72b5be446eff47c7e2c4eede13/onnx/model.onnx",
				SHA256:   "f3638870eedb2ac4ea202d25da35ac2ae520ba33d572479d1d9cfc671aaa253e",
				FullSide: 0x3c0,
				CropSide: 0x280,
			},
		},
		{
			"pixai_config",
			contract.VisionModelSpec{
				Key:     "pixai-config",
				Name:    "PixAI Tagger Configuration",
				RelPath: "pixai-tagger-v1.0/config.json",
				URL:     "https://huggingface.co/pixai-labs/pixai-tagger-v1.0/resolve/main/config.json",
			},
		},
	}
	var out []contract.VisionModelSpec
	for _, item := range base {
		sp := item.spec
		if rm, ok := rawMap[item.rawKey]; ok {
			sp.Name = cmp.Or(rm.Name, sp.Name)
			sp.URL = cmp.Or(rm.URL, sp.URL)
			if rm.Path != "" {
				sp.RelPath = filepath.ToSlash(rm.Path)
			}
			sp.SizeBytes = cmp.Or(rm.SizeBytes, sp.SizeBytes)
			sp.SHA256 = cmp.Or(strings.ToLower(strings.TrimSpace(rm.SHA256)), sp.SHA256)
			sp.InputSide = cmp.Or(rm.InputSide, sp.InputSide)
			sp.NumClasses = cmp.Or(rm.NumClasses, sp.NumClasses)
			sp.FullSide = cmp.Or(rm.FullSide, sp.FullSide)
			sp.CropSide = cmp.Or(rm.CropSide, sp.CropSide)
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

func normalizeTierFilter(rawTiers []string) []contract.StageTier {
	if len(rawTiers) == 0 {
		return nil
	}
	var out []contract.StageTier
	for _, raw := range rawTiers {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		t, ok := tierByAlias[strings.ToLower(trimmed)]
		if !ok {
			t = contract.StageTier(trimmed)
		}
		if !slices.Contains(out, t) {
			out = append(out, t)
		}
	}
	return out
}

func stageTierPriority(t contract.StageTier) int {
	return max(0, slices.Index(tierRankOrder, t))
}

// VisionSpecs returns all vision ONNX model specifications with live local installation status.
func (s *Service) VisionSpecs(_ context.Context) ([]contract.VisionModelSpec, error) {
	out := make([]contract.VisionModelSpec, len(s.manifest.visionSpecs))
	for i, sp := range s.manifest.visionSpecs {
		if st, err := os.Stat(filepath.Join(s.visionDir, filepath.FromSlash(sp.RelPath))); err == nil && !st.IsDir() {
			if sp.SizeBytes <= 0 && st.Size() > 0 {
				sp.SizeBytes = st.Size()
			}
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
		if _, ok := s.manifest.profiles[name]; !ok {
			continue
		}
		view, err := s.ResolveStageProfile(ctx, name, nil, nil)
		if err != nil {
			return nil, err
		}
		out = append(out, view)
	}
	return out, nil
}

// ResolveStageProfile resolves and deduplicates models for a named stage profile by highest StageTier priority,
// filtering group members by includeTiers while retaining explicitly requested extraIDs.
func (s *Service) ResolveStageProfile(ctx context.Context, profile string, includeTiers, extraIDs []string) (contract.StageProfileView, error) {
	canonicalName := strings.TrimSpace(profile)
	prof, ok := s.manifest.profiles[canonicalName]
	if !ok {
		for k, p := range s.manifest.profiles {
			if strings.EqualFold(k, canonicalName) {
				canonicalName = k
				prof = p
				ok = true
				break
			}
		}
	}
	if !ok {
		return contract.StageProfileView{}, diag.NewFault(contract.ErrNotFound, "stage profile not found", map[string]any{"profile": profile})
	}
	entries, err := s.ListModels(ctx, "", "", false)
	if err != nil {
		return contract.StageProfileView{}, err
	}
	byID := make(map[string]contract.ModelSpec, len(entries))
	selected := make(map[string]contract.ModelSpec)
	for _, e := range entries {
		byID[e.Spec.ID] = e.Spec
	}
	mergeSpec := func(sp contract.ModelSpec, overrideTier contract.StageTier, ignoreExclude bool) {
		if !ignoreExclude && slices.Contains(prof.Exclude, sp.ID) {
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
			mergeSpec(e.Spec, "", false)
		}
	}
	for _, incID := range prof.Include {
		if sp, found := byID[incID]; found {
			mergeSpec(sp, contract.TierRequired, false)
		}
	}
	explicitExtras := make(map[string]bool, len(extraIDs))
	for _, rawExt := range extraIDs {
		extID := strings.TrimSpace(rawExt)
		if extID == "" {
			continue
		}
		if sp, found := byID[extID]; found {
			explicitExtras[sp.ID] = true
			mergeSpec(sp, contract.TierOptionalExtra, true)
		}
	}
	tierFilter := normalizeTierFilter(includeTiers)
	out := make([]contract.ModelSpec, 0, len(selected))
	var totalBytes int64
	for _, sp := range selected {
		if len(tierFilter) == 0 || slices.Contains(tierFilter, sp.Tier) || explicitExtras[sp.ID] {
			out = append(out, sp)
			totalBytes += sp.Bytes
		}
	}
	slices.SortFunc(out, func(a, b contract.ModelSpec) int {
		return cmp.Or(stageTierPriority(b.Tier)-stageTierPriority(a.Tier), strings.Compare(a.ID, b.ID))
	})
	return contract.StageProfileView{
		Name:        canonicalName,
		Groups:      slices.Clone(prof.Groups),
		Include:     slices.Clone(prof.Include),
		Exclude:     slices.Clone(prof.Exclude),
		TotalBytes:  totalBytes,
		ModelsCount: len(out),
		Models:      out,
	}, nil
}
