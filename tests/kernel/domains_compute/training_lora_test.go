package domains_compute_test

import (
	"comfy-workbench/internal/adapter/visionworker"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/work"
	"context"
	"encoding/json"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pelletier/go-toml/v2"
)

func DefaultVWOpts() visionworker.Options {
	return visionworker.Options{PythonPath: "python3"}
}

func TestLoraVPredInvariantsAlphaMaskPrepareAuditCalibrateProposalsAndColabTrain(t *testing.T) {
	st := newIntegratedStack(t, DefaultVWOpts(), "127.0.0.1:9")
	defer st.cleanup()
	ctx := context.Background()
	proj, err := st.trainSvc.CreateProject(ctx, auth.Access{}, contract.LoraCreateProjectInput{Name: "noobai_char_vpred", Preset: "locon", BaseModel: "noobai-xl-vpred-v1.0.safetensors", PredictionType: "vpred", TriggerWord: "arsvine_char"})
	failIf(t, err != nil || proj.Summary.PredictionType != "vpred" || proj.Summary.Preset != "locon", "CreateProject vpred failed: %+v err=%v", proj, err)
	_, err = st.trainSvc.CreateProject(ctx, auth.Access{}, contract.LoraCreateProjectInput{Name: "wai_eps", Preset: "lora", BaseModel: "waiIllustriousSDXL_v170.safetensors", PredictionType: "eps"})
	mustOKf(t, err, "CreateProject eps: %v", err)
	nightA := putPNGBlob(t, st.blobs, makeSyntheticPNG(t, 1024, 1024, color.NRGBA{R: 12, G: 18, B: 42, A: 255}, color.NRGBA{R: 20, G: 28, B: 58, A: 255}, ""))
	nightB := putPNGBlob(t, st.blobs, makeSyntheticPNG(t, 1024, 1024, color.NRGBA{R: 13, G: 19, B: 43, A: 255}, color.NRGBA{R: 21, G: 29, B: 59, A: 255}, ""))
	sunsetLow := putPNGBlob(t, st.blobs, makeSyntheticPNG(t, 384, 384, color.NRGBA{R: 235, G: 120, B: 40, A: 255}, color.NRGBA{R: 245, G: 145, B: 50, A: 255}, ""))
	maskBox := []contract.WatermarkRect{{X: 0.75, Y: 0.75, W: 0.25, H: 0.25, Confidence: 1.0}}
	_, err = st.trainSvc.BatchUpsertItems(ctx, auth.Access{}, contract.LoraBatchUpsertItemsInput{ProjectName: "noobai_char_vpred", Items: []contract.LoraItemSeed{{SHA256: nightA, GroupFolder: "outfit_a", CaptionOverride: "1girl, night, starry_sky, watermark, blue_eyes, solo", MaskRects: maskBox}, {SHA256: nightB, GroupFolder: "outfit_a", CaptionOverride: "arsvine_char, 1girl, night, starry_sky, blue_eyes, solo"}, {SHA256: sunsetLow, GroupFolder: "outfit_b", CaptionOverride: "arsvine_char, 1girl, sunset, golden_hour, warm_lighting, outdoors"}}})
	mustOKf(t, err, "BatchUpsertItems: %v", err)
	_, _ = st.trainSvc.BatchUpsertItems(ctx, auth.Access{}, contract.LoraBatchUpsertItemsInput{ProjectName: "wai_eps", Items: []contract.LoraItemSeed{{SHA256: nightB, CaptionOverride: "1girl, solo"}, {SHA256: nightA}}})
	auditRep, err := st.trainSvc.Audit(ctx, auth.Access{}, "noobai_char_vpred")
	mustOKf(t, err, "Audit: %v", err)
	codes := map[string]bool{}
	for _, f := range auditRep.Findings {
		codes[f.Code] = true
	}
	for _, want := range []string{"NEAR_DUPLICATE", "LOW_RESOLUTION", "BLACKLISTED_TAGS_PRESENT", "MISSING_TRIGGER_WORD"} {
		failIf(t, !codes[want], "expected audit finding %s in %+v", want, auditRep.Findings)
	}
	failIf(t, auditRep.MaskedItems != 1 || auditRep.BucketCounts["1024x1024"] < 2, "unexpected audit counts: %+v", auditRep)

	// Verify live lora.audit.{maxLongSide, tagScoreStrong, tagScoreWeak} preference consumption.
	mustDoFmt(t, st.eng.Change(ctx, func(c *work.Change) error {
		_, e := c.Tx().ExecContext(ctx, `INSERT INTO vision_tags (sha256, category, tag, score) VALUES (?, 'general', 'weak_tag', 0.40)`, nightA)
		return e
	}), "seed vision_tags: %v")
	_, _ = st.cfg.Set(ctx, true, "lora.audit.maxLongSide", 900)
	_, _ = st.cfg.Set(ctx, true, "lora.audit.tagScoreStrong", 0.70)
	_, _ = st.cfg.Set(ctx, true, "lora.audit.tagScoreWeak", 0.50)
	prefAudit, err := st.trainSvc.Audit(ctx, auth.Access{}, "wai_eps")
	mustOKf(t, err, "Audit wai_eps: %v", err)
	prefCodes := map[string]bool{}
	for _, f := range prefAudit.Findings {
		prefCodes[f.Code] = true
	}
	for _, want := range []string{"RESOLUTION_TOO_LARGE", "NO_STRONG_CONFIDENCE_TAGS", "WEAK_CONFIDENCE_TAGS"} {
		failIf(t, !prefCodes[want], "expected preference-driven audit finding %s in %+v", want, prefAudit.Findings)
	}
	_, _ = st.cfg.Reset(ctx, true, "lora.audit.maxLongSide")

	calRep, err := st.trainSvc.SetCalibrationOverride(ctx, auth.Access{}, contract.LoraCalibrationOverrideInput{ProjectName: "noobai_char_vpred", Override: map[string]any{"lockWhiteBalance": true}})
	failIf(t, err != nil || calRep.RegimeCounts["night"] < 2 || calRep.RegimeCounts["sunset"] < 1 || calRep.Override["lockWhiteBalance"] != true, "unexpected Calibrate report: %+v err=%v", calRep, err)
	lowPlan, err := st.trainSvc.Plan(ctx, auth.Access{}, contract.LoraPlanInput{ProjectName: "noobai_char_vpred", VramMiB: 12000})
	failIf(t, err != nil || lowPlan.VramTier != "low" || lowPlan.BatchSize != 1 || !lowPlan.GradientCheckpointing, "unexpected low VRAM plan: %+v err=%v", lowPlan, err)
	ultraPlan, err := st.trainSvc.Plan(ctx, auth.Access{}, contract.LoraPlanInput{ProjectName: "noobai_char_vpred", VramMiB: 80000})
	failIf(t, err != nil || ultraPlan.VramTier != "ultra" || ultraPlan.GradientCheckpointing, "unexpected ultra VRAM plan: %+v err=%v", ultraPlan, err)
	failIf(t, !ultraPlan.VParameterization || !ultraPlan.ZeroTerminalSNR || !ultraPlan.ScaleVPredLossLikeNoisePred || !ultraPlan.MaskedLoss || ultraPlan.ConvDim == nil, "missing NoobAI-XL V-Pred 1.0 or LoCon flags on plan: %+v", ultraPlan)
	epsPlan, err := st.trainSvc.Plan(ctx, auth.Access{}, contract.LoraPlanInput{ProjectName: "wai_eps", VramMiB: 24000})
	failIf(t, err != nil || epsPlan.VParameterization || epsPlan.ZeroTerminalSNR || epsPlan.ScaleVPredLossLikeNoisePred || epsPlan.MaskedLoss, "expected false vpred/mask flags on eps project: %+v err=%v", epsPlan, err)
	prepOut, err := st.trainSvc.Prepare(ctx, auth.Access{}, contract.LoraPrepareInput{ProjectName: "noobai_char_vpred", VramMiB: 24000})
	failIf(t, err != nil || !prepOut.AlphaMaskEnabled || !prepOut.MaskedLossEnabled || prepOut.MaskedImages != 1, "Prepare failed: %+v err=%v", prepOut, err)
	entries, err := os.ReadDir(prepOut.SubsetDir)
	mustOK(t, err, err)
	var maskedPNGPath, maskedTXTPath string
	for _, e := range entries {
		if strings.Contains(e.Name(), nightA[:12]) && strings.HasSuffix(e.Name(), ".png") {
			maskedPNGPath = filepath.Join(prepOut.SubsetDir, e.Name())
			maskedTXTPath = strings.TrimSuffix(maskedPNGPath, ".png") + ".txt"
		}
	}
	failIfMsg(t, maskedPNGPath == "", "prepared masked PNG not found")
	f, err := os.Open(maskedPNGPath)
	mustOK(t, err, err)
	decImg, err := png.Decode(f)
	_ = f.Close()
	mustOKf(t, err, "png.Decode prepared image: %v", err)
	_, _, _, unmaskedA := decImg.At(100, 100).RGBA()
	_, _, _, maskedA := decImg.At(900, 900).RGBA()
	failIf(t, unmaskedA != 0xffff || maskedA != 0, "expected unmasked alpha=0xffff and watermark masked alpha=0, got unmasked=%#x masked=%#x", unmaskedA, maskedA)
	captionBytes, err := os.ReadFile(maskedTXTPath)
	mustOK(t, err, err)
	caption := string(captionBytes)
	failIf(t, !strings.HasPrefix(caption, "arsvine_char, ") || strings.Contains(caption, "watermark"), "expected trigger prepended and blacklisted 'watermark' stripped, got %q", caption)
	var dsTOML map[string]any
	dsRaw, _ := os.ReadFile(prepOut.DatasetConfigPath)
	mustDoFmt(t, toml.Unmarshal(dsRaw, &dsTOML), "unmarshal dataset.toml: %v")
	dsBlock := dsTOML["datasets"].([]any)[0].(map[string]any)
	dsSubset := dsBlock["subsets"].([]any)[0].(map[string]any)
	failIf(t, dsBlock["alpha_mask"] != nil || dsSubset["alpha_mask"] != true, "expected dataset.toml alpha_mask=true on subset only, got %+v", dsTOML)
	var trTOML map[string]map[string]any
	trRaw, _ := os.ReadFile(prepOut.TrainConfigPath)
	mustDoFmt(t, toml.Unmarshal(trRaw, &trTOML), "unmarshal train_config.toml: %v")
	if trTOML["model_arguments"]["v_parameterization"] != true ||
		trTOML["model_arguments"]["zero_terminal_snr"] != true ||
		trTOML["training_arguments"]["scale_v_pred_loss_like_noise_pred"] != true ||
		trTOML["training_arguments"]["noise_offset"] != 0.0 ||
		trTOML["training_arguments"]["masked_loss"] != true ||
		trTOML["network_arguments"]["network_module"] != "lycoris.kohya" {
		t.Fatalf("NoobAI-XL V-Pred 1.0 or LoCon TOML invariant violated: %+v", trTOML)
	}
	minted, err := st.authSvc.CreateToken(ctx, auth.CreateTokenReq{Name: "curation-agent", Grant: contract.GrantSpec{Scope: contract.ScopeAll, Permissions: map[contract.PermissionArea]contract.PermissionLevel{contract.AreaLora: contract.PermWrite}, Images: contract.ImgSafeImages}})
	mustOKf(t, err, "CreateToken: %v", err)
	agentCaller, err := st.authSvc.AuthenticateToken(ctx, minted.Plaintext)
	mustOKf(t, err, "AuthenticateToken: %v", err)
	newCap := "arsvine_char, 1girl, agent_curated_tag"
	updPayload, _ := json.Marshal(contract.LoraUpdateItemInput{ProjectName: "noobai_char_vpred", SHA256: nightB, CaptionOverride: &newCap})
	propRespRaw, err := st.cat.Dispatch(ctx, agentCaller, "cli", "lora.items.update", updPayload)
	mustOKf(t, err, "agent Dispatch lora.items.update: %v", err)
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
	failIf(t, !sawMerged, "expected merged proposal caption %q", newCap)
	if _, err := st.authSvc.RevertProposal(ctx, intercept.Proposal.ID); err != nil {
		t.Fatalf("RevertProposal: %v", err)
	}
	afterRevert, _ := st.trainSvc.GetProject(ctx, auth.Access{}, "noobai_char_vpred")
	for _, it := range afterRevert.Items {
		failIfMsg(t, it.SHA256 == nightB && it.CaptionOverride == newCap, "expected RevertProposal to restore pre-merge item caption")
	}
	upJob, err := st.computeSvc.ColabUp(ctx, auth.Access{}, contract.ComputeColabUpInput{SessionName: "train-a100", GPU: "A100", StageProfile: "none"})
	mustOKf(t, err, "ColabUp for training: %v", err)
	waitJobStatus(t, st.eng, upJob.ID, contract.JobSucceeded)
	readyView, err := st.trainSvc.ColabReadiness(ctx, auth.Access{}, "noobai_char_vpred")
	failIf(t, err != nil || !readyView.SessionAvailable || !readyView.VenvReady || !readyView.SdScriptsReady, "ColabReadiness failed: %+v err=%v", readyView, err)
	trainJob, err := st.trainSvc.StartColabTrain(ctx, auth.Access{}, contract.LoraColabTrainInput{ProjectName: "noobai_char_vpred", SessionName: "train-a100", VramMiB: 40000})
	mustOKf(t, err, "StartColabTrain: %v", err)
	waitJobStatus(t, st.eng, trainJob.ID, contract.JobSucceeded)
	syncView, err := st.trainSvc.SyncColabOutputs(ctx, auth.Access{}, contract.LoraColabSyncInput{ProjectName: "noobai_char_vpred", SessionName: "train-a100", Checkpoint: "noobai_char_vpred-000002.safetensors"})
	failIf(t, err != nil || len(syncView.RemoteCheckpoints) != 2 || syncView.SyncedCheckpoint != "noobai_char_vpred-000002.safetensors", "SyncColabOutputs expected 2 checkpoints and syncedCheckpoint echoed, got %+v err=%v", syncView, err)
}
