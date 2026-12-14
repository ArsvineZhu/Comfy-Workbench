package e2e_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/pelletier/go-toml/v2"
	"go.uber.org/goleak"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/domain/assets"
	"comfy-workbench/internal/domain/workflows"
	"comfy-workbench/internal/host"
	"comfy-workbench/internal/store"
)

func buildE2EPNG(t *testing.T, w, h int, primary, accent color.NRGBA, textComment string) []byte {
	t.Helper()
	bg := color.NRGBA{R: 242, G: 244, B: 248, A: 255}
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			c := bg
			if x >= w/5 && x < (4*w)/5 && y >= h/6 && y < (5*h)/6 {
				if y < h/2 {
					c = primary
				} else {
					c = accent
				}
			}
			img.SetNRGBA(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png.Encode: %v", err)
	}
	raw := buf.Bytes()
	if textComment == "" {
		return raw
	}
	iendPos := len(raw) - 12
	payload := append([]byte("parameters\x00"), []byte(textComment)...)
	var chunk bytes.Buffer
	_ = binary.Write(&chunk, binary.BigEndian, uint32(len(payload)))
	chunk.WriteString("tEXt")
	chunk.Write(payload)
	crc := crc32.ChecksumIEEE(append([]byte("tEXt"), payload...))
	_ = binary.Write(&chunk, binary.BigEndian, crc)
	out := append([]byte(nil), raw[:iendPos]...)
	out = append(out, chunk.Bytes()...)
	return append(out, raw[iendPos:]...)
}

func dispatchOp[Out any](t *testing.T, h *host.Host, caller auth.Caller, op string, in any) Out {
	t.Helper()
	var payload json.RawMessage
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			t.Fatalf("marshal %s: %v", op, err)
		}
		payload = b
	}
	raw, err := h.Catalog().Dispatch(context.Background(), caller, "ui", op, payload)
	if err != nil {
		t.Fatalf("Dispatch %s failed: %v", op, err)
	}
	var out Out
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("unmarshal %s (%s): %v", op, string(raw), err)
		}
	}
	return out
}

func expectAPIErrorCode(t *testing.T, err error, want contract.ErrorCode) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected error code %s, got nil", want)
	}
	var apiErr contract.APIError
	if !errors.As(err, &apiErr) {
		t.Fatalf("expected contract.APIError (%s), got %T (%v)", want, err, err)
	}
	if apiErr.Code != want {
		t.Fatalf("expected error code %s, got %s (%s)", want, apiErr.Code, apiErr.Message)
	}
}

func installVisionONNXShim(t *testing.T) {
	t.Helper()
	shimDir := t.TempDir()
	siteCustomize := strings.Join([]string{
		"import numpy as np",
		"import workbench_worker.vision.pixai as _pixai",
		"import workbench_worker.vision.u2net as _u2net",
		"import workbench_worker.vision.watermark as _wm",
		"",
		"class _StubTagger:",
		"    def __init__(self, *args, **kwargs):",
		"        self.providers_used = ('CPUExecutionProvider',)",
		"    def tag(self, image, *, raw_threshold=0.3, general_threshold=0.35):",
		"        return {",
		"            'general': {'1girl': 0.96, 'silver_hair': 0.91, 'blue_eyes': 0.89, 'watermark': 0.82},",
		"            'rating': {'rating:safe': 0.98},",
		"        }",
		"",
		"class _StubU2Net:",
		"    def __init__(self, *args, **kwargs):",
		"        pass",
		"    def extract(self, image, *, input_side=None):",
		"        w, h = image.size",
		"        vals = np.zeros((h, w), dtype=np.float32)",
		"        vals[h // 8 : (7 * h) // 8, w // 8 : (7 * w) // 8] = 1.0",
		"        return _u2net.SubjectMask(width=w, height=h, values=vals.reshape(-1))",
		"",
		"class _StubWatermark:",
		"    def __init__(self, *args, **kwargs):",
		"        self.providers = ('CPUExecutionProvider',)",
		"    def detect(self, image, **kwargs):",
		"        return [{'x': 0.72, 'y': 0.74, 'w': 0.22, 'h': 0.18, 'confidence': 0.93}]",
		"",
		"_pixai.PixaiOnnxTagger = _StubTagger",
		"_u2net.U2NetExtractor = _StubU2Net",
		"_wm.WatermarkDetector = _StubWatermark",
	}, "\n")
	if err := os.WriteFile(filepath.Join(shimDir, "sitecustomize.py"), []byte(siteCustomize), 0o600); err != nil {
		t.Fatalf("write sitecustomize.py: %v", err)
	}
	prev := os.Getenv("PYTHONPATH")
	if prev != "" {
		t.Setenv("PYTHONPATH", shimDir+string(os.PathListSeparator)+prev)
	} else {
		t.Setenv("PYTHONPATH", shimDir)
	}
}

func TestWave2DomainsIntegrationSeamFailClosedNSFWAndPromptPipeline(t *testing.T) {
	defer goleak.VerifyNone(t)

	installVisionONNXShim(t)
	modRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	dataDir := t.TempDir()
	ctx := context.Background()

	h, err := host.Start(ctx, host.Options{
		DataDir:          dataDir,
		RepoRoot:         modRoot,
		EphemeralSecrets: true,
	})
	if err != nil {
		t.Fatalf("host.Start: %v", err)
	}
	defer func() {
		if sErr := h.Shutdown(ctx); sErr != nil {
			t.Fatalf("h.Shutdown: %v", sErr)
		}
	}()

	owner := auth.OwnerCaller()

	// 1. Import asset via assets.import (vibrant centered subject inside uniform border for real OpenCV/SciPy cv_worker).
	srcDir := t.TempDir()
	safeImgPath := filepath.Join(srcDir, "char_sheet.png")
	safeBytes := buildE2EPNG(t, 512, 512, color.NRGBA{R: 36, G: 84, B: 196, A: 255}, color.NRGBA{R: 200, G: 42, B: 76, A: 255}, "1girl, solo, blue dress")
	if err := os.WriteFile(safeImgPath, safeBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	imported := dispatchOp[assets.ImportAssetsOutput](t, h, owner, "assets.import", assets.ImportAssetsInput{Path: safeImgPath})
	if len(imported.Items) != 1 {
		t.Fatalf("expected 1 imported asset, got %d", len(imported.Items))
	}
	safeSHA := imported.Items[0].Summary.SHA256

	// Before vision model weights exist on disk, hostVisionModelsBridge must fail closed with MODEL_NOT_READY.
	_, missingErr := h.Catalog().Dispatch(ctx, owner, "ui", "vision.analyze", json.RawMessage(`{"sha256":"`+safeSHA+`","preferGpu":false}`))
	expectAPIErrorCode(t, missingErr, contract.ErrModelNotReady)

	// Materialize vision model files under <dataDir>/models/vision matching models.VisionSpecs RelPaths.
	for _, rel := range []string{
		"pixai-tagger-v1.0/model_fp16.onnx",
		"pixai-tagger-v1.0/config.json",
		"u2net/u2net.onnx",
		"watermark/yolo11.onnx",
	} {
		if err := store.CommitBytes(filepath.Join(dataDir, "models", "vision", filepath.FromSlash(rel)), []byte("stub")); err != nil {
			t.Fatal(err)
		}
	}

	// 2. Run vision.analyze, vision.watermarks.detect, vision.watermarks.update, and real cv_worker vision.characterColors.extract.
	anOut := dispatchOp[contract.VisionAnalyzeOutput](t, h, owner, "vision.analyze", contract.VisionAnalyzeInput{SHA256: safeSHA, PreferGPU: false})
	if !anOut.HasMask || len(anOut.AutoTags) < 3 || len(anOut.Palettes) < 2 {
		t.Fatalf("unexpected vision.analyze output: %+v", anOut)
	}
	wmDet := dispatchOp[contract.VisionWatermarkView](t, h, owner, "vision.watermarks.detect", contract.VisionWatermarkDetectInput{SHA256: safeSHA})
	if len(wmDet.Candidates) != 1 {
		t.Fatalf("expected 1 watermark candidate, got %+v", wmDet)
	}
	confirmedBox := []contract.WatermarkRect{{X: 0.75, Y: 0.75, W: 0.20, H: 0.20, Confidence: 0.99}}
	_ = dispatchOp[contract.VisionWatermarkView](t, h, owner, "vision.watermarks.update", contract.VisionWatermarkUpdateInput{
		SHA256: safeSHA, Confirmed: confirmedBox,
	})
	ccOut := dispatchOp[contract.VisionCharacterColorsOutput](t, h, owner, "vision.characterColors.extract", contract.VisionCharacterColorsInput{SHA256: safeSHA})
	if len(ccOut.Colors) == 0 {
		t.Fatalf("expected extracted character colors, got %+v", ccOut)
	}

	// 3. Verify assets.get returns unified AutoTags, EffectiveTags, Palettes, CharacterColors, Watermarks, Candidates, and HasMask!
	gotAsset := dispatchOp[contract.AssetDetail](t, h, owner, "assets.get", assets.AssetSHAInput{SHA256: safeSHA})
	if !gotAsset.HasMask {
		t.Fatal("expected AssetDetail.HasMask=true after vision.analyze")
	}
	if len(gotAsset.AutoTags) == 0 || !slices.Contains(gotAsset.EffectiveTags, "silver_hair") || !slices.Contains(gotAsset.EffectiveTags, "blue_eyes") {
		t.Fatalf("expected vision auto-tags synced to AssetDetail, got auto=%+v effective=%+v", gotAsset.AutoTags, gotAsset.EffectiveTags)
	}
	if len(gotAsset.Palettes) < 2 || len(gotAsset.Palettes[0].Swatches) == 0 {
		t.Fatalf("expected Oklab palettes synced to AssetDetail, got %+v", gotAsset.Palettes)
	}
	if len(gotAsset.CharacterColors) == 0 {
		t.Fatalf("expected CharacterColors enriched on AssetDetail, got %+v", gotAsset.CharacterColors)
	}
	if len(gotAsset.Watermarks) != 1 || gotAsset.Watermarks[0].X != 0.75 || len(gotAsset.Candidates) != 1 {
		t.Fatalf("expected Watermarks & Candidates enriched on AssetDetail, got wm=%+v cand=%+v", gotAsset.Watermarks, gotAsset.Candidates)
	}
	maskRC, maskMime, err := h.Catalog().ReadMedia(ctx, owner, "ui", contract.MediaMask, safeSHA)
	if err != nil || maskMime != "image/png" {
		t.Fatalf("ReadMedia MediaMask failed: mime=%q err=%v", maskMime, err)
	}
	maskBytes, _ := io.ReadAll(maskRC)
	_ = maskRC.Close()
	if _, err := png.DecodeConfig(bytes.NewReader(maskBytes)); err != nil {
		t.Fatalf("invalid MediaMask PNG stream: %v", err)
	}

	// 4. Update user tag overrides via assets.tags.update (removing "silver hair" with space to verify canonical matching against "silver_hair", and adding "custom_ribbon").
	updatedTags := dispatchOp[contract.AssetTagsView](t, h, owner, "assets.tags.update", assets.UpdateTagsInput{
		SHA256: safeSHA,
		Add:    []string{"custom_ribbon"},
		Remove: []string{"silver hair"},
	})
	if slices.Contains(updatedTags.EffectiveTags, "silver_hair") || !slices.Contains(updatedTags.EffectiveTags, "custom_ribbon") {
		t.Fatalf("unexpected effective tags after assets.tags.update: %+v", updatedTags.EffectiveTags)
	}

	// 5. Create NoobAI-XL V-Pred 1.0 LoCon project -> upsert item -> verify training sees merged EffectiveTags & Watermarks -> plan & prepare!
	createdProj := dispatchOp[contract.LoraProjectDetail](t, h, owner, "lora.projects.create", contract.LoraCreateProjectInput{
		Name:           "e2e_noobai_locon",
		Preset:         "locon",
		BaseModel:      "noobai-xl-vpred-v1.0.safetensors",
		PredictionType: "vpred",
		TriggerWord:    "e2e_heroine",
	})
	if createdProj.Summary.PredictionType != "vpred" || createdProj.Summary.Preset != "locon" {
		t.Fatalf("unexpected project summary: %+v", createdProj.Summary)
	}
	projWithItem := dispatchOp[contract.LoraProjectDetail](t, h, owner, "lora.items.batchUpsert", contract.LoraBatchUpsertItemsInput{
		ProjectName: "e2e_noobai_locon",
		Items:       []contract.LoraItemSeed{{SHA256: safeSHA, GroupFolder: "main_outfit"}},
	})
	if len(projWithItem.Items) != 1 {
		t.Fatalf("expected 1 project item, got %d", len(projWithItem.Items))
	}
	pItem := projWithItem.Items[0]
	if !slices.Contains(pItem.EffectiveTags, "1girl") || !slices.Contains(pItem.EffectiveTags, "custom_ribbon") || slices.Contains(pItem.EffectiveTags, "silver_hair") {
		t.Fatalf("training DatasetVision.ReadEffectiveTags failed to merge vision auto-tags + assets user overrides: %+v", pItem.EffectiveTags)
	}
	if len(pItem.MaskRects) != 1 || pItem.MaskRects[0].X != 0.75 {
		t.Fatalf("training DatasetVision.ReadWatermarkRects failed to pull confirmed vision watermarks: %+v", pItem.MaskRects)
	}

	loraPlan := dispatchOp[contract.TrainingPlanView](t, h, owner, "lora.plan", contract.LoraPlanInput{
		ProjectName: "e2e_noobai_locon",
		VramMiB:     24000,
	})
	if !loraPlan.VParameterization || !loraPlan.ZeroTerminalSNR || !loraPlan.ScaleVPredLossLikeNoisePred || !loraPlan.MaskedLoss || loraPlan.ConvDim == nil {
		t.Fatalf("NoobAI-XL V-Pred 1.0 LoCon plan invariants failed: %+v", loraPlan)
	}
	prepView := dispatchOp[contract.LoraPreparedDatasetView](t, h, owner, "lora.prepare", contract.LoraPrepareInput{
		ProjectName: "e2e_noobai_locon",
		VramMiB:     24000,
	})
	if !prepView.AlphaMaskEnabled || !prepView.MaskedLossEnabled || prepView.MaskedImages != 1 {
		t.Fatalf("lora.prepare alpha-mask invariants failed: %+v", prepView)
	}
	var trTOML map[string]map[string]any
	trRaw, err := os.ReadFile(prepView.TrainConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := toml.Unmarshal(trRaw, &trTOML); err != nil {
		t.Fatal(err)
	}
	if trTOML["model_arguments"]["v_parameterization"] != true ||
		trTOML["model_arguments"]["zero_terminal_snr"] != true ||
		trTOML["training_arguments"]["scale_v_pred_loss_like_noise_pred"] != true ||
		trTOML["training_arguments"]["noise_offset"] != 0.0 ||
		trTOML["training_arguments"]["masked_loss"] != true {
		t.Fatalf("train_config.toml V-Pred / masked_loss invariants failed: %+v", trTOML)
	}
	subEntries, err := os.ReadDir(prepView.SubsetDir)
	if err != nil {
		t.Fatal(err)
	}
	var checkedPNG, checkedTXT bool
	for _, entry := range subEntries {
		full := filepath.Join(prepView.SubsetDir, entry.Name())
		if strings.HasSuffix(entry.Name(), ".png") {
			f, oErr := os.Open(full)
			if oErr != nil {
				t.Fatal(oErr)
			}
			img, dErr := png.Decode(f)
			_ = f.Close()
			if dErr != nil {
				t.Fatal(dErr)
			}
			_, _, _, aOut := img.At(64, 64).RGBA()
			_, _, _, aMask := img.At(420, 420).RGBA()
			if aOut != 0xffff || aMask != 0 {
				t.Fatalf("expected RGBA alpha=0xffff outside mask and alpha=0 inside watermark rect, got out=%#x mask=%#x", aOut, aMask)
			}
			checkedPNG = true
		} else if strings.HasSuffix(entry.Name(), ".txt") {
			rawTxt, _ := os.ReadFile(full)
			txt := string(rawTxt)
			if !strings.HasPrefix(txt, "e2e_heroine, ") || !strings.Contains(txt, "custom_ribbon") || strings.Contains(txt, "silver_hair") || strings.Contains(txt, "watermark") {
				t.Fatalf("unexpected prepared caption text: %q", txt)
			}
			checkedTXT = true
		}
	}
	if !checkedPNG || !checkedTXT {
		t.Fatal("prepared dataset missing .png or .txt files")
	}

	// 6. 3-layer prompt inheritance (Preset -> Collection -> Scene), WardrobeMode, token suppression, NSFW redaction, and optimistic concurrency ErrConflict.
	presetSaved := dispatchOp[contract.StoredPreset](t, h, owner, "presets.save", map[string]any{
		"preset": contract.PromptBasePreset{
			ID:    "e2e-preset",
			Title: "NoobAI Base",
			StyleTokens: []contract.TagToken{
				{ID: "pr-qual", Raw: "masterpiece", Enabled: true},
				{ID: "pr-drop", Raw: "old_framing", Enabled: true},
			},
			NegativeTokens: []contract.TagToken{
				{ID: "pr-neg-1", Raw: "lowres", Enabled: true},
				{ID: "pr-neg-nsfw", Raw: "nude", Enabled: true},
			},
		},
	})
	_, stalePresetErr := h.Catalog().Dispatch(ctx, owner, "ui", "presets.save", json.RawMessage(`{"preset":{"id":"e2e-preset","title":"Stale"},"expectedRevision":"stale-rev"}`))
	expectAPIErrorCode(t, stalePresetErr, contract.ErrConflict)

	colSaved := dispatchOp[contract.StoredCollection](t, h, owner, "collections.save", map[string]any{
		"collection": contract.PromptCollection{
			ID:           "e2e-col",
			Title:        "Heroine Pack",
			WorkflowName: "NoobAI-VPred-V1",
			BasePresetID: presetSaved.Preset.ID,
			Shared: contract.CollectionShared{
				Character: []contract.TagToken{
					{ID: "col-char", Raw: "e2e_heroine", Enabled: true},
				},
				Wardrobe: []contract.TagToken{
					{ID: "w-dress", Raw: "blue_dress", Enabled: true},
					{ID: "w-hat", Raw: "beret", Enabled: true},
				},
			},
			Scenes: []contract.PromptScene{
				{
					ID:    "scn-1",
					Title: "Moonlit Roof",
					Override: contract.SceneOverride{
						WardrobeMode:       contract.WardrobePatch,
						WardrobeTokens:     []contract.TagToken{{ID: "w-cape", Raw: "white_cape", Enabled: true}},
						SuppressedTokenIDs: []string{"pr-drop", "w-hat"},
					},
					Sections: []contract.TagSection{
						{
							ID:    "sec-scene",
							Title: "Scene",
							Tokens: []contract.TagToken{
								{ID: "sc-moon", Raw: "moonlight", Enabled: true},
								{ID: "sc-nsfw", Raw: "nipples", Enabled: true},
							},
						},
					},
				},
			},
		},
	})
	_, staleColErr := h.Catalog().Dispatch(ctx, owner, "ui", "collections.save", json.RawMessage(`{"collection":{"id":"e2e-col","title":"Stale"},"expectedRevision":"stale-rev"}`))
	expectAPIErrorCode(t, staleColErr, contract.ErrConflict)
	if colSaved.Revision == "" {
		t.Fatal("expected non-empty collection revision")
	}

	compiled := dispatchOp[contract.PreviewCompileOutput](t, h, owner, "scene.previewCompile", workflows.PreviewCompileInput{
		CollectionID: "e2e-col",
		SceneID:      "scn-1",
		RedactNSFW:   true,
	})
	for _, want := range []string{"masterpiece", "e2e_heroine", "blue_dress", "white_cape", "moonlight", "nipples"} {
		if !strings.Contains(compiled.Positive, want) {
			t.Fatalf("expected compiled Positive to contain %q, got %q", want, compiled.Positive)
		}
	}
	for _, unwanted := range []string{"old_framing", "beret"} {
		if strings.Contains(compiled.Positive, unwanted) {
			t.Fatalf("expected compiled Positive to suppress %q, got %q", unwanted, compiled.Positive)
		}
	}
	if strings.Contains(compiled.DisplayPositive, "nipples") || !strings.Contains(compiled.DisplayPositive, "•••") {
		t.Fatalf("expected DisplayPositive NSFW redaction, got %q", compiled.DisplayPositive)
	}
	if !strings.Contains(compiled.Negative, "nude") || strings.Contains(compiled.DisplayNegative, "nude") || !strings.Contains(compiled.DisplayNegative, "•••") {
		t.Fatalf("expected DisplayNegative NSFW redaction while preserving execution Negative, got raw=%q display=%q", compiled.Negative, compiled.DisplayNegative)
	}

	// 7. Fail-closed NSFW gate across restricted Agent tokens (metadataOnly vs safeImages), threshold_sig rotation, and ClassUser overrides.
	expImgPath := filepath.Join(srcDir, "explicit_sample.png")
	expBytes := buildE2EPNG(t, 256, 256, color.NRGBA{R: 90, G: 50, B: 60, A: 255}, color.NRGBA{R: 120, G: 70, B: 80, A: 255}, "1girl, nude, nipples, uncensored")
	if err := os.WriteFile(expImgPath, expBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	expImported := dispatchOp[assets.ImportAssetsOutput](t, h, owner, "assets.import", assets.ImportAssetsInput{Path: expImgPath})
	expSHA := expImported.Items[0].Summary.SHA256
	_ = dispatchOp[contract.AssetTagsView](t, h, owner, "assets.tags.update", assets.UpdateTagsInput{
		SHA256: expSHA,
		Add:    []string{"1girl", "nude"},
	})
	scanOut := dispatchOp[contract.VisionNsfwScanOutput](t, h, owner, "vision.nsfw.scan", contract.VisionNsfwScanInput{
		SHA256s: []string{safeSHA, expSHA},
	})
	if scanOut.Results[safeSHA].Level != contract.SafetySafe || scanOut.Results[expSHA].Level != contract.SafetyExplicit {
		t.Fatalf("unexpected scan verdicts: %+v", scanOut.Results)
	}

	metaTok, err := h.Auth().CreateToken(ctx, auth.CreateTokenReq{
		Name: "meta-only-agent",
		Grant: contract.GrantSpec{
			Scope:       contract.ScopeAll,
			Permissions: map[contract.PermissionArea]contract.PermissionLevel{contract.AreaAssets: contract.PermRead, contract.AreaStudio: contract.PermRead},
			Images:      contract.ImgMetadataOnly,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	metaCaller, err := h.Auth().AuthenticateToken(ctx, metaTok.Plaintext)
	if err != nil {
		t.Fatal(err)
	}

	safeTok, err := h.Auth().CreateToken(ctx, auth.CreateTokenReq{
		Name: "safe-images-agent",
		Grant: contract.GrantSpec{
			Scope:       contract.ScopeAll,
			Permissions: map[contract.PermissionArea]contract.PermissionLevel{contract.AreaAssets: contract.PermRead, contract.AreaStudio: contract.PermRead},
			Images:      contract.ImgSafeImages,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	safeCaller, err := h.Auth().AuthenticateToken(ctx, safeTok.Plaintext)
	if err != nil {
		t.Fatal(err)
	}

	// metadataOnly agent: can read non-sensitive metadata, NSFW tags & PromptMeta stripped, ReadMedia denied on ALL assets.
	metaExpDetail := dispatchOp[contract.AssetDetail](t, h, metaCaller, "assets.get", assets.AssetSHAInput{SHA256: expSHA})
	if slices.Contains(metaExpDetail.EffectiveTags, "nude") || len(metaExpDetail.PromptMeta) != 0 {
		t.Fatalf("metadataOnly agent leaked NSFW tags or PromptMeta: tags=%+v meta=%+v", metaExpDetail.EffectiveTags, metaExpDetail.PromptMeta)
	}
	if _, _, mErr := h.Catalog().ReadMedia(ctx, metaCaller, "cli", contract.MediaBlob, safeSHA); mErr == nil {
		t.Fatal("expected metadataOnly agent ReadMedia to be rejected even on safe asset")
	} else {
		expectAPIErrorCode(t, mErr, contract.ErrGrantRequired)
	}

	// safeImages agent: ReadMedia allowed on safeSHA, denied on expSHA; assets.get on expSHA strips PromptMeta & NSFW tags.
	safeRC, _, err := h.Catalog().ReadMedia(ctx, safeCaller, "cli", contract.MediaBlob, safeSHA)
	if err != nil {
		t.Fatalf("expected safeImages agent ReadMedia on safeSHA to succeed, got %v", err)
	}
	_ = safeRC.Close()
	if _, _, eErr := h.Catalog().ReadMedia(ctx, safeCaller, "cli", contract.MediaBlob, expSHA); eErr == nil {
		t.Fatal("expected safeImages agent ReadMedia on expSHA to fail with GRANT_REQUIRED")
	} else {
		expectAPIErrorCode(t, eErr, contract.ErrGrantRequired)
	}
	safeExpDetail := dispatchOp[contract.AssetDetail](t, h, safeCaller, "assets.get", assets.AssetSHAInput{SHA256: expSHA})
	if slices.Contains(safeExpDetail.EffectiveTags, "nude") || len(safeExpDetail.PromptMeta) != 0 {
		t.Fatalf("safeImages agent leaked NSFW tags or PromptMeta on explicit asset: tags=%+v meta=%+v", safeExpDetail.EffectiveTags, safeExpDetail.PromptMeta)
	}

	// Rotate a secondary NSFW threshold (explicitCooccurMin) -> invalidates threshold_sig -> unscanned/invalidated asset fails closed immediately!
	if _, err := h.Config().Set(ctx, true, "vision.nsfw.explicitCooccurMin", 0.41); err != nil {
		t.Fatalf("cfg.Set explicitCooccurMin: %v", err)
	}
	freshImgPath := filepath.Join(srcDir, "unscanned.png")
	if err := os.WriteFile(freshImgPath, buildE2EPNG(t, 128, 128, color.NRGBA{R: 10, G: 90, B: 40, A: 255}, color.NRGBA{R: 20, G: 110, B: 60, A: 255}, ""), 0o600); err != nil {
		t.Fatal(err)
	}
	freshSHA := dispatchOp[assets.ImportAssetsOutput](t, h, owner, "assets.import", assets.ImportAssetsInput{Path: freshImgPath}).Items[0].Summary.SHA256
	if _, _, uErr := h.Catalog().ReadMedia(ctx, safeCaller, "cli", contract.MediaBlob, freshSHA); uErr == nil {
		t.Fatal("expected fail-closed GRANT_REQUIRED for safeImages agent when threshold_sig / cache is unscanned")
	} else {
		expectAPIErrorCode(t, uErr, contract.ErrGrantRequired)
	}

	// Set ClassUser manual override (media_nsfw_overrides) -> survives threshold_sig rotation -> clearing override fails closed again!
	_ = dispatchOp[contract.SafetyView](t, h, owner, "vision.nsfw.setOverride", contract.VisionNsfwOverrideInput{
		SHA256: expSHA, Level: contract.SafetySafe, Note: "false positive",
	})
	if _, err := h.Config().Set(ctx, true, "vision.nsfw.fast.skinRatioMin", 0.49); err != nil {
		t.Fatalf("cfg.Set fast.skinRatioMin: %v", err)
	}
	ovRC, _, err := h.Catalog().ReadMedia(ctx, safeCaller, "cli", contract.MediaBlob, expSHA)
	if err != nil {
		t.Fatalf("expected ClassUser safe override to survive threshold_sig change for safeImages ReadMedia, got %v", err)
	}
	_ = ovRC.Close()

	// Clear override (Level: "") -> reverts to unscanned/explicit -> fails closed immediately!
	_ = dispatchOp[contract.SafetyView](t, h, owner, "vision.nsfw.setOverride", contract.VisionNsfwOverrideInput{
		SHA256: expSHA, Level: "",
	})
	if _, _, cErr := h.Catalog().ReadMedia(ctx, safeCaller, "cli", contract.MediaBlob, expSHA); cErr == nil {
		t.Fatal("expected clearing manual NSFW override to fail closed for safeImages agent")
	} else {
		expectAPIErrorCode(t, cErr, contract.ErrGrantRequired)
	}

	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if !h.Work().HasActiveJobs() {
			break
		}
	}
}
