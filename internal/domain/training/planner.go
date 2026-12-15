package training

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"embed"
	"fmt"
	"strconv"
	"strings"

	"github.com/pelletier/go-toml/v2"
)

//go:embed spec/*.toml
var embeddedSpecs embed.FS

type specDocument struct {
	ModelArguments     map[string]any `toml:"model_arguments"`
	DatasetArguments   map[string]any `toml:"dataset_arguments"`
	NetworkArguments   map[string]any `toml:"network_arguments"`
	OptimizerArguments map[string]any `toml:"optimizer_arguments"`
	TrainingArguments  map[string]any `toml:"training_arguments"`
	SavingArguments    map[string]any `toml:"saving_arguments"`
}

func ensureMap(m *map[string]any) {
	if *m == nil {
		*m = map[string]any{}
	}
}

func loadBaselineSpec(preset string) (specDocument, error) {
	file := "spec/sdxl_lora.toml"
	if preset == "locon" {
		file = "spec/sdxl_locon.toml"
	}
	raw, err := embeddedSpecs.ReadFile(file)
	if err != nil {
		return specDocument{}, diag.Wrap(err, contract.ErrInternal, "failed to read embedded training spec", map[string]any{"preset": preset})
	}
	var doc specDocument
	if err := toml.Unmarshal(raw, &doc); err != nil {
		return specDocument{}, diag.Wrap(err, contract.ErrInternal, "failed to parse embedded training spec", map[string]any{"preset": preset})
	}
	ensureMap(&doc.ModelArguments)
	ensureMap(&doc.DatasetArguments)
	ensureMap(&doc.NetworkArguments)
	ensureMap(&doc.OptimizerArguments)
	ensureMap(&doc.TrainingArguments)
	ensureMap(&doc.SavingArguments)
	return doc, nil
}

func (s *Service) Plan(ctx context.Context, access auth.Access, in contract.LoraPlanInput) (contract.TrainingPlanView, error) {
	detail, err := s.GetProject(ctx, access, in.ProjectName)
	if err != nil {
		return contract.TrainingPlanView{}, err
	}
	activeCount := 0
	hasMasks := false
	for _, item := range detail.Items {
		if !item.Excluded {
			activeCount++
			hasMasks = hasMasks || len(item.MaskRects) > 0
		}
	}
	return s.computePlan(detail, activeCount, hasMasks, in.VramMiB)
}

func (s *Service) computePlan(detail contract.LoraProjectDetail, activeCount int, hasMasks bool, vramMiB int) (contract.TrainingPlanView, error) {
	specDoc, err := loadBaselineSpec(detail.Summary.Preset)
	if err != nil {
		return contract.TrainingPlanView{}, err
	}
	trainPrefs := s.cfg.Prefs().Lora.Train
	trainTuning := s.cfg.Tuning().Lora.Train
	effectiveVram := vramMiB
	if effectiveVram <= 0 {
		effectiveVram = s.cfg.Tuning().Compute.Colab.MinFreeVramMib
	}
	tier := "ultra"
	batchSize := 1 << 3
	gradCkpt := false
	switch {
	case effectiveVram < trainTuning.VramLowMib:
		tier, batchSize, gradCkpt = "low", 1, true
	case effectiveVram < trainTuning.VramHighMib:
		tier, batchSize, gradCkpt = "medium", 2, true
	case effectiveVram < trainTuning.VramUltraMib:
		tier, batchSize, gradCkpt = "high", 1<<2, true
	}
	effBatch := detail.Config.EffectiveBatch
	if effBatch < 1 {
		effBatch = 1 << 2
	}
	batchSize = min(batchSize, effBatch)
	gradAccum := max(1, (effBatch+batchSize-1)/batchSize)
	stepDenom := batchSize * gradAccum
	stepsPerEpoch := max(1, (max(1, activeCount)+stepDenom-1)/stepDenom)
	targetSteps := detail.Config.TargetSteps
	if targetSteps < 1 {
		targetSteps = 0x4b0
	}
	if detail.Config.MaxTrainStepsOverride != nil && *detail.Config.MaxTrainStepsOverride > 0 {
		targetSteps = *detail.Config.MaxTrainStepsOverride
	}
	epochs := max(1, (targetSteps+stepsPerEpoch-1)/stepsPerEpoch)
	netDim := asSpecInt(specDoc.NetworkArguments["network_dim"], 1<<5)
	if detail.Config.NetworkDim != nil && *detail.Config.NetworkDim > 0 {
		netDim = *detail.Config.NetworkDim
	}
	netAlpha := asSpecInt(specDoc.NetworkArguments["network_alpha"], 1<<4)
	if detail.Config.NetworkAlpha != nil && *detail.Config.NetworkAlpha > 0 {
		netAlpha = *detail.Config.NetworkAlpha
	}
	var convDimPtr, convAlphaPtr *int
	if detail.Summary.Preset == "locon" {
		cd, ca := parseLoconArgs(specDoc.NetworkArguments["network_args"])
		if detail.Config.ConvDim != nil && *detail.Config.ConvDim > 0 {
			cd = *detail.Config.ConvDim
		}
		if detail.Config.ConvAlpha != nil && *detail.Config.ConvAlpha > 0 {
			ca = *detail.Config.ConvAlpha
		}
		convDimPtr = &cd
		convAlphaPtr = &ca
	}
	unetLR := asSpecFloat(specDoc.OptimizerArguments["unet_lr"], asSpecFloat(specDoc.OptimizerArguments["learning_rate"], 0.0))
	if detail.Config.UnetLR != nil && *detail.Config.UnetLR > 0 {
		unetLR = *detail.Config.UnetLR
	}
	isVPred := detail.Summary.PredictionType == "vpred"
	return contract.TrainingPlanView{
		ProjectName: detail.Summary.Name, Preset: detail.Summary.Preset, BaseModel: detail.Summary.BaseModel,
		PredictionType: detail.Summary.PredictionType, VramTier: tier, ImageCount: activeCount,
		BatchSize: batchSize, GradAccum: gradAccum, StepsPerEpoch: stepsPerEpoch,
		Epochs: epochs, TotalSteps: targetSteps, LrWarmupSteps: targetSteps / 0x0a,
		SaveEveryNEpochs: max(1, epochs/(1<<2)), NetworkDim: netDim, NetworkAlpha: netAlpha,
		ConvDim: convDimPtr, ConvAlpha: convAlphaPtr, UnetLR: unetLR, TextEncoderLR: trainPrefs.TextEncoderLr,
		Optimizer:             asSpecString(specDoc.OptimizerArguments["optimizer_type"], "AdamW8bit"),
		GradientCheckpointing: gradCkpt, MaskedLoss: hasMasks,
		VParameterization: isVPred, ZeroTerminalSNR: isVPred, ScaleVPredLossLikeNoisePred: isVPred,
	}, nil
}

func (s *Service) RenderTrainConfigTOML(plan contract.TrainingPlanView, datasetConfigPath, outputDir string) ([]byte, error) {
	specDoc, err := loadBaselineSpec(plan.Preset)
	if err != nil {
		return nil, err
	}
	trainPrefs := s.cfg.Prefs().Lora.Train
	bucketPrefs := s.cfg.Tuning().Lora.Bucket
	specDoc.ModelArguments["pretrained_model_name_or_path"] = plan.BaseModel
	specDoc.ModelArguments["v_parameterization"] = plan.VParameterization
	specDoc.ModelArguments["zero_terminal_snr"] = plan.ZeroTerminalSNR
	specDoc.DatasetArguments["dataset_config"] = datasetConfigPath
	specDoc.DatasetArguments["resolution"] = fmt.Sprintf("%d,%d", trainPrefs.Resolution, trainPrefs.Resolution)
	specDoc.DatasetArguments["min_bucket_reso"] = bucketPrefs.MinSide
	specDoc.DatasetArguments["max_bucket_reso"] = bucketPrefs.MaxSide
	specDoc.DatasetArguments["bucket_reso_steps"] = bucketPrefs.Step
	specDoc.NetworkArguments["network_dim"] = plan.NetworkDim
	specDoc.NetworkArguments["network_alpha"] = plan.NetworkAlpha
	if plan.Preset == "locon" && plan.ConvDim != nil && plan.ConvAlpha != nil {
		specDoc.NetworkArguments["network_module"] = "lycoris.kohya"
		specDoc.NetworkArguments["network_args"] = []string{"algo=locon", fmt.Sprintf("conv_dim=%d", *plan.ConvDim), fmt.Sprintf("conv_alpha=%d", *plan.ConvAlpha)}
	}
	specDoc.NetworkArguments["network_train_unet_only"] = plan.TextEncoderLR <= 0.0
	specDoc.OptimizerArguments["optimizer_type"] = plan.Optimizer
	specDoc.OptimizerArguments["learning_rate"] = plan.UnetLR
	specDoc.OptimizerArguments["unet_lr"] = plan.UnetLR
	if plan.TextEncoderLR > 0.0 {
		specDoc.OptimizerArguments["text_encoder_lr"] = plan.TextEncoderLR
	}
	specDoc.OptimizerArguments["lr_warmup_steps"] = plan.LrWarmupSteps
	specDoc.TrainingArguments["train_batch_size"] = plan.BatchSize
	specDoc.TrainingArguments["gradient_accumulation_steps"] = plan.GradAccum
	specDoc.TrainingArguments["max_train_steps"] = plan.TotalSteps
	specDoc.TrainingArguments["max_train_epochs"] = plan.Epochs
	specDoc.TrainingArguments["gradient_checkpointing"] = plan.GradientCheckpointing
	specDoc.TrainingArguments["seed"] = trainPrefs.Seed
	specDoc.TrainingArguments["masked_loss"] = plan.MaskedLoss
	specDoc.TrainingArguments["scale_v_pred_loss_like_noise_pred"] = plan.PredictionType == "vpred"
	if plan.PredictionType == "vpred" {
		specDoc.TrainingArguments["noise_offset"] = 0.0
	}
	specDoc.SavingArguments["output_dir"] = outputDir
	specDoc.SavingArguments["output_name"] = plan.ProjectName
	specDoc.SavingArguments["save_every_n_epochs"] = plan.SaveEveryNEpochs
	return toml.Marshal(specDoc)
}

type datasetTOMLGeneral struct {
	EnableBucket   bool `toml:"enable_bucket"`
	MinBucketReso  int  `toml:"min_bucket_reso"`
	MaxBucketReso  int  `toml:"max_bucket_reso"`
	BucketResoStep int  `toml:"bucket_reso_steps"`
}

type datasetTOMLSubset struct {
	ImageDir         string `toml:"image_dir"`
	NumRepeats       int    `toml:"num_repeats"`
	CaptionExtension string `toml:"caption_extension"`
	AlphaMask        bool   `toml:"alpha_mask"`
}

type datasetTOMLBlock struct {
	Resolution int                 `toml:"resolution"`
	BatchSize  int                 `toml:"batch_size"`
	AlphaMask  bool                `toml:"alpha_mask"`
	Subsets    []datasetTOMLSubset `toml:"subsets"`
}

type datasetTOMLDoc struct {
	General  datasetTOMLGeneral `toml:"general"`
	Datasets []datasetTOMLBlock `toml:"datasets"`
}

func (s *Service) RenderDatasetTOML(plan contract.TrainingPlanView, subsetDir string, alphaMask bool) ([]byte, error) {
	trainPrefs := s.cfg.Prefs().Lora.Train
	bucketPrefs := s.cfg.Tuning().Lora.Bucket
	return toml.Marshal(datasetTOMLDoc{
		General: datasetTOMLGeneral{EnableBucket: true, MinBucketReso: bucketPrefs.MinSide, MaxBucketReso: bucketPrefs.MaxSide, BucketResoStep: bucketPrefs.Step},
		Datasets: []datasetTOMLBlock{{
			Resolution: trainPrefs.Resolution, BatchSize: plan.BatchSize, AlphaMask: alphaMask,
			Subsets: []datasetTOMLSubset{{ImageDir: subsetDir, NumRepeats: 1, CaptionExtension: ".txt", AlphaMask: alphaMask}},
		}},
	})
}

func parseLoconArgs(raw any) (int, int) {
	convDim := 1 << 4
	convAlpha := 1 << 3
	var items []string
	switch xs := raw.(type) {
	case []string:
		items = xs
	case []any:
		for _, el := range xs {
			if s, ok := el.(string); ok {
				items = append(items, s)
			}
		}
	}
	for _, entry := range items {
		kv := strings.SplitN(strings.TrimSpace(entry), "=", 2)
		if len(kv) != 2 {
			continue
		}
		if val, err := strconv.Atoi(strings.TrimSpace(kv[1])); err == nil && val > 0 {
			switch strings.TrimSpace(kv[0]) {
			case "conv_dim":
				convDim = val
			case "conv_alpha":
				convAlpha = val
			}
		}
	}
	return convDim, convAlpha
}

func asSpecInt(v any, fallback int) int {
	switch x := v.(type) {
	case int:
		return x
	case int64:
		return int(x)
	case float64:
		return int(x)
	default:
		return fallback
	}
}

func asSpecFloat(v any, fallback float64) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case int64:
		return float64(x)
	case int:
		return float64(x)
	default:
		return fallback
	}
}

func asSpecString(v any, fallback string) string {
	if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
		return strings.TrimSpace(s)
	}
	return fallback
}
