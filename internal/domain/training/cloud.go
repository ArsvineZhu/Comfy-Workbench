package training

import (
	"comfy-workbench/internal/adapter/colab"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/work"
	"context"
	"encoding/json"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

type remoteProjectState struct {
	SessionName       string   `json:"sessionName,omitempty"`
	TrainPID          *int     `json:"trainPid,omitempty"`
	RemoteCheckpoints []string `json:"remoteCheckpoints,omitempty"`
}

func (s *Service) resolveBaseModelSpec(ctx context.Context, baseModel string) (string, string) {
	want := strings.TrimSpace(baseModel)
	if want == "" {
		return "", ""
	}
	models, err := s.ListBaseModels(ctx, auth.Access{})
	if err != nil {
		return "", ""
	}
	for _, m := range models {
		if strings.EqualFold(m.SaveAs, want) || strings.EqualFold(m.ID, want) {
			return m.URL, m.SHA256
		}
	}
	return "", ""
}

func (s *Service) ColabReadiness(ctx context.Context, access auth.Access, projectName string) (contract.ColabReadinessView, error) {
	detail, err := s.GetProject(ctx, access, projectName)
	if err != nil {
		return contract.ColabReadinessView{}, err
	}
	out := contract.ColabReadinessView{
		ProjectName:       detail.Summary.Name,
		RemoteCheckpoints: []string{},
	}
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
	out.Authenticated = st.Authenticated
	out.SessionAvailable = st.SessionAvailable
	out.SessionName = st.SessionName
	out.DriveMounted = st.DriveMounted
	out.GpuName = st.Hardware
	if !st.SessionAvailable || st.SessionName == "" {
		return out, nil
	}
	cloudPrefs := s.cfg.Prefs().Lora.Cloud
	probe, probeErr := s.deps.Colab.LoraReadiness(
		ctx,
		st.SessionName,
		detail.Summary.Name,
		detail.Summary.BaseModel,
		cloudPrefs.DriveRoot,
		cloudPrefs.LoraRoot,
	)
	if probeErr == nil {
		out.VenvReady = probe.VenvReady
		out.SdScriptsReady = probe.SdScriptsReady
		out.BaseModelReady = probe.BaseModelReady
		if probe.GpuName != "" {
			out.GpuName = probe.GpuName
		}
		out.VramFreeMiB = probe.VramFreeMiB
		out.VramTotalMiB = probe.VramTotalMiB
		out.TrainRunning = probe.TrainRunning
		out.TrainPID = probe.TrainPID
		if probe.RemoteCheckpoints != nil {
			out.RemoteCheckpoints = probe.RemoteCheckpoints
		}
	}
	return out, nil
}

func (s *Service) StartColabTrain(ctx context.Context, access auth.Access, in contract.LoraColabTrainInput) (contract.JobView, error) {
	if _, err := s.GetProject(ctx, access, in.ProjectName); err != nil {
		return contract.JobView{}, err
	}
	resRef := &contract.ResourceRef{Kind: contract.ResLoraProject, ID: strings.TrimSpace(in.ProjectName)}
	jobID, err := s.work.Enqueue(ctx, nil, work.EnqueueReq{
		Kind:     jobKindColabTrain,
		Label:    "lora.colab.train",
		CallerID: access.CallerID(),
		Payload:  in,
		Resource: resRef,
	})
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
	st, stErr := s.deps.Colab.ColabSessionState(ctx, in.SessionName)
	if stErr != nil {
		return nil, stErr
	}
	if !st.SessionAvailable || st.Hardware == "" || strings.EqualFold(st.Hardware, "CPU") || strings.EqualFold(st.Hardware, "NONE") {
		return nil, diag.NewFault(contract.ErrGpuUnavailable, "active Colab session has no GPU; provision an L4/A100 runtime first", map[string]any{"session": st.SessionName, "hardware": st.Hardware})
	}
	detail, err := s.GetProject(ctx, auth.Access{}, in.ProjectName)
	if err != nil {
		return nil, err
	}
	prep, plan, err := s.prepareWithPlan(ctx, auth.Access{}, contract.LoraPrepareInput{
		ProjectName: in.ProjectName,
		VramMiB:     in.VramMiB,
	})
	if err != nil {
		return nil, err
	}
	tarPath := filepath.Join(prep.OutputDir, "dataset_bundle.tar.gz")
	if err := archiveDirectoryTarGz(prep.OutputDir, tarPath); err != nil {
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "failed to archive prepared dataset", nil)
	}
	remoteTmp := "/content/lora_work/" + prep.ProjectName + "_bundle.tar.gz"
	upOut, err := s.deps.Colab.UploadChunked(ctx, contract.RemoteChunkUploadRequest{
		SessionName:   in.SessionName,
		LocalPath:     tarPath,
		RemoteTmpPath: remoteTmp,
		PartPrefix:    "_ds_" + prep.ProjectName,
	}, job)
	if err != nil {
		return nil, err
	}
	cloudPrefs := s.cfg.Prefs().Lora.Cloud
	modelURL, modelSHA := s.resolveBaseModelSpec(ctx, detail.Summary.BaseModel)
	job.Progress(contract.JobProgress{Kind: "training", Phase: "launch", Message: "starting remote training..."})
	startRes, err := s.deps.Colab.LoraTrainStart(ctx, colab.LoraTrainStartRequest{
		Session:        in.SessionName,
		ProjectName:    prep.ProjectName,
		BaseModel:      detail.Summary.BaseModel,
		ModelURL:       modelURL,
		ModelSHA256:    modelSHA,
		ArchivePath:    remoteTmp,
		PartPaths:      upOut.PartPaths,
		DriveRoot:      cloudPrefs.DriveRoot,
		LoraRoot:       cloudPrefs.LoraRoot,
		Resume:         in.Resume,
		StepsPerEpoch:  plan.StepsPerEpoch,
		MaxTrainEpochs: plan.Epochs,
		TotalSteps:     plan.TotalSteps,
		MinFreeVramMiB: s.cfg.Tuning().Compute.Colab.MinFreeVramMib,
		Stream:         true,
	}, job)
	if err != nil {
		return nil, err
	}
	if startRes.ExitCode != 0 {
		return nil, diag.NewFault(contract.ErrUpstream, "detached colab training failed", map[string]any{
			"exitCode": startRes.ExitCode,
			"output":   startRes.Output,
		})
	}
	syncOut, _ := s.SyncColabOutputs(ctx, auth.Access{}, contract.LoraColabSyncInput{
		ProjectName: prep.ProjectName,
		SessionName: in.SessionName,
	})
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
	cloudPrefs := s.cfg.Prefs().Lora.Cloud
	syncRes, err := s.deps.Colab.LoraTrainSync(ctx, colab.LoraTrainSyncRequest{
		Session:     in.SessionName,
		ProjectName: detail.Summary.Name,
		DriveRoot:   cloudPrefs.DriveRoot,
		LoraRoot:    cloudPrefs.LoraRoot,
		Checkpoint:  strings.TrimSpace(in.Checkpoint),
		TailLines:   s.cfg.Tuning().Lora.Progress.TailLines,
	})
	if err != nil {
		return contract.LoraColabSyncOutput{}, err
	}
	ckpts := syncRes.RemoteCheckpoints
	if ckpts == nil {
		ckpts = []string{}
	}
	slices.Sort(ckpts)
	out := contract.LoraColabSyncOutput{
		ProjectName:       detail.Summary.Name,
		TrainRunning:      syncRes.TrainRunning,
		ExitCode:          syncRes.ExitCode,
		RemoteCheckpoints: ckpts,
		SyncedCheckpoint:  syncRes.SyncedCheckpoint,
		TailLog:           syncRes.TailLog,
	}
	rBytes, err := json.Marshal(remoteProjectState{
		SessionName:       in.SessionName,
		TrainPID:          syncRes.TrainPID,
		RemoteCheckpoints: out.RemoteCheckpoints,
	})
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
	names := in.ModelNames
	if len(names) == 0 {
		names = []string{detail.Summary.BaseModel}
	}
	catalogSpecs, _ := s.ListBaseModels(ctx, access)
	modelsPayload := make([]any, 0, len(names))
	for _, rawName := range names {
		want := strings.TrimSpace(rawName)
		if want == "" {
			continue
		}
		var matched *contract.ModelSpec
		for i := range catalogSpecs {
			sp := &catalogSpecs[i]
			if strings.EqualFold(sp.SaveAs, want) || strings.EqualFold(sp.ID, want) {
				if sp.URL != "" && sp.SHA256 != "" && sp.Bytes > 0 {
					matched = sp
				}
				break
			}
		}
		if matched != nil {
			modelsPayload = append(modelsPayload, *matched)
		} else {
			modelsPayload = append(modelsPayload, want)
		}
	}
	return s.deps.Colab.LoraFetchModels(
		ctx,
		in.SessionName,
		detail.Summary.Name,
		s.cfg.Prefs().Lora.Cloud.DriveRoot,
		modelsPayload,
		nil,
	)
}
