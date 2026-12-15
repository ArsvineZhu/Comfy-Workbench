package compute

import (
	"comfy-workbench/internal/adapter/colab"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/work"
	"context"
	"encoding/json"
)

func (s *Service) LoraReadiness(ctx context.Context, sessionName, projectName, baseModel, driveRoot, loraRoot string) (colab.LoraReadinessResult, error) {
	if s.client == nil {
		return colab.LoraReadinessResult{}, diag.NewFault(contract.ErrWorkerUnavailable, "colab worker unavailable", nil)
	}
	sessName, err := s.resolveSessionName(ctx, sessionName)
	if err != nil {
		return colab.LoraReadinessResult{}, err
	}
	return s.client.LoraReadiness(ctx, colab.LoraReadinessRequest{
		Session:      sessName,
		ProjectName:  projectName,
		BaseModel:    baseModel,
		DriveRoot:    driveRoot,
		LoraRoot:     loraRoot,
		QueryTimeout: s.cfg.Tuning().Compute.Colab.QueryTimeout.Seconds(),
	})
}

func (s *Service) LoraFetchModels(ctx context.Context, sessionName, projectName, driveRoot string, models []any, job *work.Job) (contract.RemoteExecOutput, error) {
	if s.client == nil {
		return contract.RemoteExecOutput{}, diag.NewFault(contract.ErrWorkerUnavailable, "colab worker unavailable", nil)
	}
	sessName, err := s.resolveSessionName(ctx, sessionName)
	if err != nil {
		return contract.RemoteExecOutput{}, err
	}
	var jb colab.JobBridge
	if job != nil {
		jb = job
	}
	res, err := s.client.LoraFetchModels(ctx, colab.LoraFetchModelsRequest{
		Session:      sessName,
		ProjectName:  projectName,
		DriveRoot:    driveRoot,
		Models:       models,
		QueryTimeout: s.cfg.Tuning().Compute.Colab.QueryTimeout.Seconds(),
		Stream:       true,
	}, colab.HooksForJob(jb))
	if err != nil {
		return contract.RemoteExecOutput{}, err
	}
	return contract.RemoteExecOutput{ExitCode: res.ExitCode, Output: res.Output}, nil
}

func (s *Service) LoraTrainStart(ctx context.Context, req colab.LoraTrainStartRequest, job *work.Job) (colab.LoraTrainStartResult, error) {
	if s.client == nil {
		return colab.LoraTrainStartResult{}, diag.NewFault(contract.ErrWorkerUnavailable, "colab worker unavailable", nil)
	}
	sessName, err := s.resolveSessionName(ctx, req.Session)
	if err != nil {
		return colab.LoraTrainStartResult{}, err
	}
	req.Session = sessName
	if req.MinFreeVramMiB <= 0 {
		req.MinFreeVramMiB = s.cfg.Tuning().Compute.Colab.MinFreeVramMib
	}
	if req.QueryTimeout <= 0 {
		req.QueryTimeout = s.cfg.Tuning().Compute.Colab.QueryTimeout.Seconds()
	}
	var jb colab.JobBridge
	if job != nil {
		jb = job
	}
	return s.client.LoraTrainStart(ctx, req, colab.HooksForJob(jb))
}

func (s *Service) LoraTrainSync(ctx context.Context, req colab.LoraTrainSyncRequest) (colab.LoraTrainSyncResult, error) {
	if s.client == nil {
		return colab.LoraTrainSyncResult{}, diag.NewFault(contract.ErrWorkerUnavailable, "colab worker unavailable", nil)
	}
	sessName, err := s.resolveSessionName(ctx, req.Session)
	if err != nil {
		return colab.LoraTrainSyncResult{}, err
	}
	req.Session = sessName
	if req.QueryTimeout <= 0 {
		req.QueryTimeout = s.cfg.Tuning().Compute.Colab.QueryTimeout.Seconds()
	}
	return s.client.LoraTrainSync(ctx, req)
}

func (s *Service) UploadChunked(ctx context.Context, req contract.RemoteChunkUploadRequest, job *work.Job) (contract.RemoteChunkUploadOutput, error) {
	if s.client == nil {
		return contract.RemoteChunkUploadOutput{}, diag.NewFault(contract.ErrWorkerUnavailable, "colab worker unavailable", nil)
	}
	sessName, err := s.resolveSessionName(ctx, req.SessionName)
	if err != nil {
		return contract.RemoteChunkUploadOutput{}, err
	}
	var jb colab.JobBridge
	if job != nil {
		jb = job
	}
	res, err := s.client.UploadChunked(ctx, colab.UploadChunkedRequest{
		Session:         sessName,
		LocalPath:       req.LocalPath,
		RemoteTmpPath:   req.RemoteTmpPath,
		PartPrefix:      req.PartPrefix,
		UploadPartBytes: s.cfg.Tuning().Compute.Colab.UploadPartBytes,
		ExistingParts:   req.ExistingParts,
		SshKeyPath:      req.SshKeyPath,
	}, colab.HooksForJob(jb))
	if err != nil {
		return contract.RemoteChunkUploadOutput{}, err
	}
	return contract.RemoteChunkUploadOutput{
		PartPaths:       res.PartPaths,
		UsedSshFallback: res.UsedSshFallback,
	}, nil
}

func (s *Service) RunCloudVisionBatch(ctx context.Context, req contract.CloudVisionBatchRequest, job *work.Job) (contract.CloudVisionBatchOutput, error) {
	if s.client == nil {
		return contract.CloudVisionBatchOutput{}, diag.NewFault(contract.ErrWorkerUnavailable, "colab worker unavailable", nil)
	}
	items := make([]colab.VisionBatchItem, 0, len(req.Items))
	for _, it := range req.Items {
		items = append(items, colab.VisionBatchItem{ID: it.ID, ImagePath: it.ImagePath})
	}
	specs := make(map[string][]any, len(req.ModelSpecs))
	for k, triple := range req.ModelSpecs {
		var row []any
		for _, sVal := range triple {
			if sVal == "" {
				row = append(row, nil)
			} else {
				row = append(row, sVal)
			}
		}
		specs[k] = row
	}
	vReq := colab.VisionBatchRequest{
		Session:          req.SessionName,
		Items:            items,
		ModelSpecs:       specs,
		RawThreshold:     req.RawThreshold,
		GeneralThreshold: req.GeneralThreshold,
		QueryTimeout:     s.cfg.Tuning().Compute.Colab.QueryTimeout.Seconds(),
		WithPalette:      req.WithPalette,
		OutputMaskDir:    req.OutputMaskDir,
	}
	if req.InputSide > 0 {
		v := req.InputSide
		vReq.InputSide = &v
	}
	if req.NumClasses > 0 {
		v := req.NumClasses
		vReq.NumClasses = &v
	}
	if req.U2NetInputSide > 0 {
		v := req.U2NetInputSide
		vReq.U2NetInputSide = &v
	}
	if req.WithPalette {
		th := req.MaskThreshold
		cc := req.ColorCount
		vReq.Threshold = &th
		vReq.ColorCount = &cc
	}
	var jb colab.JobBridge
	if job != nil {
		jb = job
	}
	res, err := s.client.VisionBatch(ctx, vReq, colab.HooksForJob(jb))
	if err != nil {
		return contract.CloudVisionBatchOutput{}, err
	}
	out := contract.CloudVisionBatchOutput{
		SessionName: res.Session,
		Results:     map[string]contract.CloudVisionItemResult{},
	}
	for id, rawMap := range res.Results {
		var item contract.CloudVisionItemResult
		if b, mErr := json.Marshal(rawMap); mErr == nil {
			_ = json.Unmarshal(b, &item)
		}
		out.Results[id] = item
	}
	return out, nil
}
