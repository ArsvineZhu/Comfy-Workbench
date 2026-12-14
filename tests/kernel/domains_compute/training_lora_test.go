package domains_compute_test

import (
	"context"
	"encoding/json"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pelletier/go-toml/v2"

	"comfy-workbench/internal/adapter/visionworker"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
)

func DefaultVWOpts() visionworker.Options {
	return visionworker.Options{PythonPath: "python3"}
}

func TestLoraVPredInvariantsAlphaMaskPrepareAuditCalibrateProposalsAndColabTrain(t *testing.T) {
	st := newIntegratedStack(t, DefaultVWOpts(), "127.0.0.1:9")
	defer st.cleanup()
	ctx := context.Background()

	// 1. Create NoobAI-XL V-Pred 1.0 LoCon project and EPS control project.
	proj, err := st.trainSvc.CreateProject(ctx, auth.Access{}, contract.LoraCreateProjectInput{
		Name:           "noobai_char_vpred",
		Preset:         "locon",
		BaseModel:      "noobai-xl-vpred-v1.0.safetensors",
		PredictionType: "vpred",
		TriggerWord:    "arsvine_char",
	})
	if err != nil || proj.Summary.PredictionType != "vpred" || proj.Summary.Preset != "locon" {
		t.Fatalf("CreateProject vpred failed: %+v err=%v", proj, err)
	}
	_, err = st.trainSvc.CreateProject(ctx, auth.Access{}, contract.LoraCreateProjectInput{
		Name: "wai_eps", Preset: "lora", BaseModel: "waiIllustriousSDXL_v170.safetensors", PredictionType: "eps",
	})
	if err != nil {
		t.Fatalf("CreateProject eps: %v", err)
	}

	// 2. Ingest 3 dataset images: two near-duplicate 1024x1024 night images (one with watermark rect) + one 384x384 warm sunset image.
	nightA := putPNGBlob(t, st.blobs, makeSyntheticPNG(t, 1024, 1024, color.NRGBA{R: 12, G: 18, B: 42, A: 255}, color.NRGBA{R: 20, G: 28, B: 58, A: 255}, ""))
	nightB := putPNGBlob(t, st.blobs, makeSyntheticPNG(t, 1024, 1024, color.NRGBA{R: 13, G: 19, B: 43, A: 255}, color.NRGBA{R: 21, G: 29, B: 59, A: 255}, ""))
	sunsetLow := putPNGBlob(t, st.blobs, makeSyntheticPNG(t, 384, 384, color.NRGBA{R: 235, G: 120, B: 40, A: 255}, color.NRGBA{R: 245, G: 145, B: 50, A: 255}, ""))

	maskBox := []contract.WatermarkRect{{X: 0.75, Y: 0.75, W: 0.25, H: 0.25, Confidence: 1.0}}
	_, err = st.trainSvc.BatchUpsertItems(ctx, auth.Access{}, contract.LoraBatchUpsertItemsInput{
		ProjectName: "noobai_char_vpred",
		Items: []contract.LoraItemSeed{
			{SHA256: nightA, GroupFolder: "outfit_a", CaptionOverride: "1girl, night, starry_sky, watermark, blue_eyes, solo", MaskRects: maskBox},
			{SHA256: nightB, GroupFolder: "outfit_a", CaptionOverride: "arsvine_char, 1girl, night, starry_sky, blue_eyes, solo"},
			{SHA256: sunsetLow, GroupFolder: "outfit_b", CaptionOverride: "arsvine_char, 1girl, sunset, golden_hour, warm_lighting, outdoors"},
		},
	})
	if err != nil {
		t.Fatalf("BatchUpsertItems: %v", err)
	}
	_, _ = st.trainSvc.BatchUpsertItems(ctx, auth.Access{}, contract.LoraBatchUpsertItemsInput{
		ProjectName: "wai_eps", Items: []contract.LoraItemSeed{{SHA256: nightB, CaptionOverride: "1girl, solo"}},
	})

	// 3. Audit: dHash NEAR_DUPLICATE, LOW_RESOLUTION, BLACKLISTED_TAGS_PRESENT, MISSING_TRIGGER_WORD, and SDXL buckets.
	auditRep, err := st.trainSvc.Audit(ctx, auth.Access{}, "noobai_char_vpred")
	if err != nil {
		t.Fatalf("Audit: %v", err)
	}
	codes := map[string]bool{}
	for _, f := range auditRep.Findings {
		codes[f.Code] = true
	}
	for _, want := range []string{"NEAR_DUPLICATE", "LOW_RESOLUTION", "BLACKLISTED_TAGS_PRESENT", "MISSING_TRIGGER_WORD"} {
		if !codes[want] {
			t.Fatalf("expected audit finding %s in %+v", want, auditRep.Findings)
		}
	}
	if auditRep.MaskedItems != 1 || auditRep.BucketCounts["1024x1024"] < 2 {
		t.Fatalf("unexpected audit counts: %+v", auditRep)
	}

	// 4. CIE Lab Calibration & lighting regime classification (night + sunset) + override persistence.
	calRep, err := st.trainSvc.SetCalibrationOverride(ctx, auth.Access{}, contract.LoraCalibrationOverrideInput{
		ProjectName: "noobai_char_vpred", Override: map[string]any{"lockWhiteBalance": true},
	})
	if err != nil || calRep.RegimeCounts["night"] < 2 || calRep.RegimeCounts["sunset"] < 1 || calRep.Override["lockWhiteBalance"] != true {
		t.Fatalf("unexpected Calibrate report: %+v err=%v", calRep, err)
	}

	// 5. VRAM-tier Planner & V-Pred vs EPS invariants.
	lowPlan, err := st.trainSvc.Plan(ctx, auth.Access{}, contract.LoraPlanInput{ProjectName: "noobai_char_vpred", VramMiB: 12000})
	if err != nil || lowPlan.VramTier != "low" || lowPlan.BatchSize != 1 || !lowPlan.GradientCheckpointing {
		t.Fatalf("unexpected low VRAM plan: %+v err=%v", lowPlan, err)
	}
	ultraPlan, err := st.trainSvc.Plan(ctx, auth.Access{}, contract.LoraPlanInput{ProjectName: "noobai_char_vpred", VramMiB: 80000})
	if err != nil || ultraPlan.VramTier != "ultra" || ultraPlan.GradientCheckpointing {
		t.Fatalf("unexpected ultra VRAM plan: %+v err=%v", ultraPlan, err)
	}
	if !ultraPlan.VParameterization || !ultraPlan.ZeroTerminalSNR || !ultraPlan.ScaleVPredLossLikeNoisePred || !ultraPlan.MaskedLoss || ultraPlan.ConvDim == nil {
		t.Fatalf("missing NoobAI-XL V-Pred 1.0 or LoCon flags on plan: %+v", ultraPlan)
	}
	epsPlan, err := st.trainSvc.Plan(ctx, auth.Access{}, contract.LoraPlanInput{ProjectName: "wai_eps", VramMiB: 24000})
	if err != nil || epsPlan.VParameterization || epsPlan.ZeroTerminalSNR || epsPlan.ScaleVPredLossLikeNoisePred || epsPlan.MaskedLoss {
		t.Fatalf("expected false vpred/mask flags on eps project: %+v err=%v", epsPlan, err)
	}

	// 6. Prepare: verify lossless RGBA PNG alpha mask (Alpha==0 inside watermark box, Alpha==255 outside),
	// blacklist stripping + trigger prepend in .txt, dataset.toml alpha_mask=true, and train_config.toml vpred invariants.
	prepOut, err := st.trainSvc.Prepare(ctx, auth.Access{}, contract.LoraPrepareInput{ProjectName: "noobai_char_vpred", VramMiB: 24000})
	if err != nil || !prepOut.AlphaMaskEnabled || !prepOut.MaskedLossEnabled || prepOut.MaskedImages != 1 {
		t.Fatalf("Prepare failed: %+v err=%v", prepOut, err)
	}
	entries, err := os.ReadDir(prepOut.SubsetDir)
	if err != nil {
		t.Fatal(err)
	}
	var maskedPNGPath, maskedTXTPath string
	for _, e := range entries {
		if strings.Contains(e.Name(), nightA[:12]) && strings.HasSuffix(e.Name(), ".png") {
			maskedPNGPath = filepath.Join(prepOut.SubsetDir, e.Name())
			maskedTXTPath = strings.TrimSuffix(maskedPNGPath, ".png") + ".txt"
		}
	}
	if maskedPNGPath == "" {
		t.Fatal("prepared masked PNG not found")
	}
	f, err := os.Open(maskedPNGPath)
	if err != nil {
		t.Fatal(err)
	}
	decImg, err := png.Decode(f)
	_ = f.Close()
	if err != nil {
		t.Fatalf("png.Decode prepared image: %v", err)
	}
	_, _, _, unmaskedA := decImg.At(100, 100).RGBA()
	_, _, _, maskedA := decImg.At(900, 900).RGBA()
	if unmaskedA != 0xffff || maskedA != 0 {
		t.Fatalf("expected unmasked alpha=0xffff and watermark masked alpha=0, got unmasked=%#x masked=%#x", unmaskedA, maskedA)
	}
	captionBytes, err := os.ReadFile(maskedTXTPath)
	if err != nil {
		t.Fatal(err)
	}
	caption := string(captionBytes)
	if !strings.HasPrefix(caption, "arsvine_char, ") || strings.Contains(caption, "watermark") {
		t.Fatalf("expected trigger prepended and blacklisted 'watermark' stripped, got %q", caption)
	}

	var dsTOML map[string]any
	dsRaw, _ := os.ReadFile(prepOut.DatasetConfigPath)
	if err := toml.Unmarshal(dsRaw, &dsTOML); err != nil {
		t.Fatalf("unmarshal dataset.toml: %v", err)
	}
	dsBlock := dsTOML["datasets"].([]any)[0].(map[string]any)
	if dsBlock["alpha_mask"] != true {
		t.Fatalf("expected dataset.toml alpha_mask=true, got %+v", dsTOML)
	}

	var trTOML map[string]map[string]any
	trRaw, _ := os.ReadFile(prepOut.TrainConfigPath)
	if err := toml.Unmarshal(trRaw, &trTOML); err != nil {
		t.Fatalf("unmarshal train_config.toml: %v", err)
	}
	if trTOML["model_arguments"]["v_parameterization"] != true ||
		trTOML["model_arguments"]["zero_terminal_snr"] != true ||
		trTOML["training_arguments"]["scale_v_pred_loss_like_noise_pred"] != true ||
		trTOML["training_arguments"]["noise_offset"] != 0.0 ||
		trTOML["training_arguments"]["masked_loss"] != true ||
		trTOML["network_arguments"]["network_module"] != "lycoris.kohya" {
		t.Fatalf("NoobAI-XL V-Pred 1.0 or LoCon TOML invariant violated: %+v", trTOML)
	}

	// 7. Proposable agent mutation on lora.items.update + Snapshotter merge and revert.
	minted, err := st.authSvc.CreateToken(ctx, auth.CreateTokenReq{
		Name: "curation-agent",
		Grant: contract.GrantSpec{
			Scope:       contract.ScopeAll,
			Permissions: map[contract.PermissionArea]contract.PermissionLevel{contract.AreaLora: contract.PermWrite},
			Images:      contract.ImgSafeImages,
		},
	})
	if err != nil {
		t.Fatalf("CreateToken: %v", err)
	}
	agentCaller, err := st.authSvc.AuthenticateToken(ctx, minted.Plaintext)
	if err != nil {
		t.Fatalf("AuthenticateToken: %v", err)
	}
	newCap := "arsvine_char, 1girl, agent_curated_tag"
	updPayload, _ := json.Marshal(contract.LoraUpdateItemInput{ProjectName: "noobai_char_vpred", SHA256: nightB, CaptionOverride: &newCap})
	propRespRaw, err := st.cat.Dispatch(ctx, agentCaller, "cli", "lora.items.update", updPayload)
	if err != nil {
		t.Fatalf("agent Dispatch lora.items.update: %v", err)
	}
	var intercept contract.ProposalInterceptResult
	if err := json.Unmarshal(propRespRaw, &intercept); err != nil || intercept.Proposal == nil {
		t.Fatalf("expected proposal intercept, got %s err=%v", string(propRespRaw), err)
	}
	if _, err := st.authSvc.MergeProposal(ctx, intercept.Proposal.ID); err != nil {
		t.Fatalf("MergeProposal: %v", err)
	}
	afterMerge, _ := st.trainSvc.GetProject(ctx, auth.Access{}, "noobai_char_vpred")
	var sawMerged bool
	for _, it := range afterMerge.Items {
		if it.SHA256 == nightB && it.CaptionOverride == newCap {
			sawMerged = true
		}
	}
	if !sawMerged {
		t.Fatalf("expected merged proposal caption %q", newCap)
	}
	if _, err := st.authSvc.RevertProposal(ctx, intercept.Proposal.ID); err != nil {
		t.Fatalf("RevertProposal: %v", err)
	}
	afterRevert, _ := st.trainSvc.GetProject(ctx, auth.Access{}, "noobai_char_vpred")
	for _, it := range afterRevert.Items {
		if it.SHA256 == nightB && it.CaptionOverride == newCap {
			t.Fatal("expected RevertProposal to restore pre-merge item caption")
		}
	}

	// 8. Detached Colab training orchestration (ColabReadiness, StartColabTrain, SyncColabOutputs).
	upJob, err := st.computeSvc.ColabUp(ctx, auth.Access{}, contract.ComputeColabUpInput{SessionName: "train-a100", GPU: "A100", StageProfile: "none"})
	if err != nil {
		t.Fatalf("ColabUp for training: %v", err)
	}
	waitJobStatus(t, st.eng, upJob.ID, contract.JobSucceeded)

	readyView, err := st.trainSvc.ColabReadiness(ctx, auth.Access{}, "noobai_char_vpred")
	if err != nil || !readyView.SessionAvailable || !readyView.VenvReady || !readyView.SdScriptsReady {
		t.Fatalf("ColabReadiness failed: %+v err=%v", readyView, err)
	}
	trainJob, err := st.trainSvc.StartColabTrain(ctx, auth.Access{}, contract.LoraColabTrainInput{ProjectName: "noobai_char_vpred", SessionName: "train-a100", VramMiB: 40000})
	if err != nil {
		t.Fatalf("StartColabTrain: %v", err)
	}
	waitJobStatus(t, st.eng, trainJob.ID, contract.JobSucceeded)

	syncView, err := st.trainSvc.SyncColabOutputs(ctx, auth.Access{}, contract.LoraColabSyncInput{ProjectName: "noobai_char_vpred", SessionName: "train-a100"})
	if err != nil || len(syncView.RemoteCheckpoints) != 2 {
		t.Fatalf("SyncColabOutputs expected 2 checkpoints, got %+v err=%v", syncView, err)
	}
}
