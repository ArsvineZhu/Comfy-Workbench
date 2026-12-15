package generation

import (
	"comfy-workbench/internal/adapter/comfyui"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

type runJobPayload struct {
	SubmissionID string                    `json:"submissionId"`
	BatchID      string                    `json:"batchId,omitempty"`
	Target       contract.ComputeTarget    `json:"target"`
	Request      contract.RunSubmitRequest `json:"request"`
}

func (s *Service) SubmitRun(ctx context.Context, callerID string, req contract.RunSubmitRequest) (contract.RunView, error) {
	return s.submitRunInternal(ctx, callerID, "", req)
}

func (s *Service) submitRunInternal(ctx context.Context, callerID, batchID string, req contract.RunSubmitRequest) (contract.RunView, error) {
	target, err := s.resolveTarget(ctx)
	if err != nil {
		return contract.RunView{}, err
	}
	subID := mintID("run")
	now := formatTS(time.Now().UTC())
	title := firstNonEmpty(req.Title, req.WorkflowName, subID)
	resRef := contract.ResourceRef{Kind: contract.ResRun, ID: subID}
	payload := runJobPayload{SubmissionID: subID, BatchID: batchID, Target: target, Request: req}
	err = s.work.Change(ctx, func(c *work.Change) error {
		jobID, enqErr := s.work.Enqueue(ctx, c, work.EnqueueReq{
			Kind:     jobKindForTarget(target.Kind),
			Label:    "run:" + title,
			CallerID: callerID,
			Payload:  payload,
			Resource: &resRef,
		})
		if enqErr != nil {
			return enqErr
		}
		_, execErr := c.Tx().ExecContext(
			ctx,
			`INSERT INTO runs (submission_id, job_id, batch_id, instance_kind, instance_name, instance_url, prompt_id, workflow_id, state, title, positive, negative, params_json, error_json, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, '', ?, 'queued', ?, ?, ?, '{}', '', ?, ?)`,
			subID, string(jobID), batchID, target.Kind, target.Name, target.BaseURL, req.WorkflowName, title, req.Positive, req.Negative, now, now,
		)
		if execErr == nil {
			c.Emit(contract.EventResourceChanged{Resource: resRef, Action: "created"}, []string{"runs", "generation"}, &resRef, contract.SensMetadata)
		}
		return execErr
	})
	if err != nil {
		return contract.RunView{}, err
	}
	return s.GetRun(ctx, subID)
}

func (s *Service) failRunJob(runCtx context.Context, subID string, err error) (any, error) {
	if errors.Is(err, context.Canceled) || diag.CodeOf(err) == contract.ErrCancelled {
		_ = s.markRunTerminalState(subID, "cancelled", "", []string{"runs", "generation"})
		return nil, err
	}
	proj := diag.Project(runCtx, err)
	if det, ok := comfyui.ExtractNodeError(err); ok {
		if proj.Params == nil {
			proj.Params = map[string]any{}
		}
		proj.Params["nodeError"] = det
	}
	errBytes, mErr := json.Marshal(proj)
	if mErr != nil {
		errBytes = []byte("{}")
	}
	_ = s.markRunTerminalState(subID, "failed", string(errBytes), []string{"runs", "generation"})
	return nil, err
}

func (s *Service) uploadCompiledInputs(runCtx context.Context, j *work.Job, subID, baseURL string, plan *contract.CompiledWorkflowPlan) error {
	if len(plan.Uploads) == 0 {
		return nil
	}
	j.Progress(contract.JobProgress{Kind: "run", Phase: "upload", Step: 0, Total: len(plan.Uploads)})
	for idx, up := range plan.Uploads {
		if err := runCtx.Err(); err != nil {
			return err
		}
		rawBytes, err := s.readAssetBytes(runCtx, up.AssetSHA256)
		if err != nil {
			return err
		}
		upRes, err := s.comfy.UploadImage(runCtx, baseURL, up.Filename, rawBytes)
		if err != nil {
			return err
		}
		remoteName := upRes.Name
		if strings.TrimSpace(upRes.Subfolder) != "" {
			remoteName = strings.TrimRight(upRes.Subfolder, "/") + "/" + upRes.Name
		}
		if nodeMap, ok := plan.PromptGraph[up.NodeID].(map[string]any); ok {
			if inMap, isMap := nodeMap["inputs"].(map[string]any); isMap {
				inMap[up.InputName] = remoteName
			}
		}
		_ = s.work.Change(runCtx, func(c *work.Change) error {
			_, e := c.Tx().ExecContext(runCtx, `UPDATE run_inputs SET uploaded_name = ? WHERE run_id = ? AND position = ?`, remoteName, subID, idx)
			return e
		})
		j.Progress(contract.JobProgress{Kind: "run", Phase: "upload", Step: idx + 1, Total: len(plan.Uploads)})
	}
	return nil
}

func (s *Service) trackAndPreHarvestRun(runCtx context.Context, j *work.Job, subID, baseURL, clientID, promptID string, wsSession *comfyui.Session, skipDial bool, prefs *config.Preferences) (comfyui.ExecutionResult, map[contract.ComfyImageRef]string, []contract.ComfyImageRef, error) {
	preHarvested := map[contract.ComfyImageRef]string{}
	var preOrder []contract.ComfyImageRef
	tuning := config.DefaultTuning()
	if s.cfg != nil {
		tuning = s.cfg.Tuning()
	}
	previewEvery := tuning.Generation.PreviewMetadataEvery
	previewCount := 0
	lastPreviewSHA := ""
	lastStep := 0
	lastTotal := 0

	execRes, trackErr := s.comfy.TrackExecutionWithOptions(
		runCtx,
		baseURL,
		clientID,
		promptID,
		comfyui.TrackOptions{
			Session:            wsSession,
			SkipDial:           skipDial,
			PollInterval:       tuning.Generation.HistoryPollInterval,
			HistoryPollTimeout: tuning.Generation.HistoryPollTimeout,
		},
		func(u comfyui.ProgressUpdate) {
			switch u.Phase {
			case "sampling":
				lastStep = u.Step
				lastTotal = u.Total
				j.Progress(contract.JobProgress{
					Kind:       "run",
					Phase:      "sampling",
					Step:       u.Step,
					Total:      u.Total,
					PreviewSHA: lastPreviewSHA,
				})
			case "preview":
				previewCount++
				if len(u.PreviewBytes) > 0 && (previewEvery <= 1 || previewCount%previewEvery == 1) {
					if token := s.StorePreview(subID, previewCount, u.PreviewMime, u.PreviewBytes); token != "" {
						lastPreviewSHA = "preview:" + token
						j.Progress(contract.JobProgress{
							Kind:       "run",
							Phase:      "sampling",
							Step:       lastStep,
							Total:      lastTotal,
							PreviewSHA: lastPreviewSHA,
						})
					}
				}
			case "executed":
				for _, outRef := range u.Outputs {
					if _, exists := preHarvested[outRef]; !exists && runCtx.Err() == nil {
						if imgBytes, _, fErr := s.comfy.FetchOutput(runCtx, baseURL, outRef.Filename, outRef.Subfolder, outRef.FolderType); fErr == nil {
							if sha, iErr := s.ingestAssetBytes(runCtx, imgBytes, outRef.Filename, "generated"); iErr == nil {
								preHarvested[outRef] = sha
								preOrder = append(preOrder, outRef)
								lastPreviewSHA = sha
							}
						}
					}
				}
				j.Progress(contract.JobProgress{Kind: "run", Phase: "decoding", PreviewSHA: lastPreviewSHA})
			}
		},
	)
	return execRes, preHarvested, preOrder, trackErr
}

func (s *Service) salvagePartialOutputs(runCtx context.Context, subID, baseURL string, outputStages map[string]string, outputs []contract.ComfyImageRef, preHarvested map[contract.ComfyImageRef]string, preOrder []contract.ComfyImageRef) {
	allRefs := append([]contract.ComfyImageRef{}, outputs...)
	for _, r := range preOrder {
		if !slices.Contains(allRefs, r) {
			allRefs = append(allRefs, r)
		}
	}
	var partialRefs []contract.ComfyImageRef
	var partialItems []contract.RunOutputItem
	for _, outRef := range allRefs {
		sha, ok := preHarvested[outRef]
		if !ok && runCtx.Err() == nil {
			if imgBytes, _, fErr := s.comfy.FetchOutput(runCtx, baseURL, outRef.Filename, outRef.Subfolder, outRef.FolderType); fErr == nil {
				if ingSHA, iErr := s.ingestAssetBytes(runCtx, imgBytes, outRef.Filename, "generated"); iErr == nil {
					sha = ingSHA
					ok = true
				}
			}
		}
		if ok {
			partialRefs = append(partialRefs, outRef)
			partialItems = append(partialItems, contract.RunOutputItem{
				Position:    len(partialItems),
				NodeID:      outRef.NodeID,
				Filename:    outRef.Filename,
				Subfolder:   outRef.Subfolder,
				Stage:       firstNonEmpty(outputStages[outRef.NodeID], "final"),
				AssetSHA256: sha,
			})
		}
	}
	if len(partialItems) > 0 {
		_ = s.persistHarvestedOutputs(subID, baseURL, partialRefs, partialItems)
	}
}

func (s *Service) harvestFinalOutputs(runCtx context.Context, j *work.Job, subID, baseURL string, outputStages map[string]string, outputs []contract.ComfyImageRef, preHarvested map[contract.ComfyImageRef]string) error {
	j.Progress(contract.JobProgress{Kind: "run", Phase: "harvest", Step: 0, Total: len(outputs)})
	harvested := make([]contract.RunOutputItem, 0, len(outputs))
	var harvestErr error
	for idx, outRef := range outputs {
		if harvestErr = runCtx.Err(); harvestErr != nil {
			break
		}
		sha, ok := preHarvested[outRef]
		if !ok {
			imgBytes, _, fetchErr := s.comfy.FetchOutput(runCtx, baseURL, outRef.Filename, outRef.Subfolder, outRef.FolderType)
			if fetchErr != nil {
				harvestErr = fetchErr
				break
			}
			ingSHA, ingErr := s.ingestAssetBytes(runCtx, imgBytes, outRef.Filename, "generated")
			if ingErr != nil {
				harvestErr = ingErr
				break
			}
			sha = ingSHA
		}
		harvested = append(harvested, contract.RunOutputItem{
			Position:    idx,
			NodeID:      outRef.NodeID,
			Filename:    outRef.Filename,
			Subfolder:   outRef.Subfolder,
			Stage:       firstNonEmpty(outputStages[outRef.NodeID], "final"),
			AssetSHA256: sha,
		})
		j.Progress(contract.JobProgress{
			Kind:       "run",
			Phase:      "harvest",
			Step:       idx + 1,
			Total:      len(outputs),
			PreviewSHA: sha,
		})
	}
	if len(harvested) > 0 {
		if err := s.persistHarvestedOutputs(subID, baseURL, outputs, harvested); err != nil && harvestErr == nil {
			harvestErr = err
		}
	}
	return harvestErr
}

func (s *Service) executeRunJob(ctx context.Context, j *work.Job) (any, error) {
	var payload runJobPayload
	if err := j.Payload(&payload); err != nil {
		return nil, diag.Wrap(err, contract.ErrValidation, "invalid generation.run job payload", nil)
	}
	subID := payload.SubmissionID
	target := payload.Target
	req := payload.Request
	prefs := config.DefaultPreferences()
	if s.cfg != nil {
		prefs = s.cfg.Prefs()
	}
	runCtx := ctx
	if prefs.Generation.RunWaitTimeout > 0 {
		var cancel context.CancelFunc
		runCtx, cancel = context.WithTimeout(ctx, prefs.Generation.RunWaitTimeout)
		defer cancel()
	}
	s.setActiveRun(subID, activeRunHandle{jobID: j.ID(), baseURL: target.BaseURL})
	defer s.clearActiveRun(subID)
	defer s.ClearPreview(subID)

	j.Progress(contract.JobProgress{Kind: "run", Phase: "compile", Step: 0, Total: 1})
	plan, err := s.compiler.CompileWorkflow(runCtx, contract.WorkflowCompileRequest{
		WorkflowName: req.WorkflowName,
		CollectionID: req.CollectionID,
		SceneID:      req.SceneID,
		Collection:   req.Collection,
		Scene:        req.Scene,
		Preset:       req.Preset,
		Title:        req.Title,
		Positive:     req.Positive,
		Negative:     req.Negative,
		Overrides:    req.Overrides,
		InputAssets:  req.InputAssets,
		Seed:         req.Seed,
	})
	if err != nil {
		return s.failRunJob(runCtx, subID, err)
	}
	if err := runCtx.Err(); err != nil {
		return s.failRunJob(runCtx, subID, err)
	}
	if err := s.recordCompiledSnapshot(runCtx, subID, plan); err != nil {
		return s.failRunJob(runCtx, subID, err)
	}
	if err := s.uploadCompiledInputs(runCtx, j, subID, target.BaseURL, &plan); err != nil {
		return s.failRunJob(runCtx, subID, err)
	}
	if err := runCtx.Err(); err != nil {
		return s.failRunJob(runCtx, subID, err)
	}

	clientID := "wb_" + subID
	wsSession, wsDialErr := s.comfy.OpenSession(runCtx, target.BaseURL, clientID)
	if wsSession != nil {
		defer func() { _ = wsSession.Close() }()
	}
	j.Progress(contract.JobProgress{Kind: "run", Phase: "sampling", Step: 0, Total: 1})
	submitRes, err := s.comfy.SubmitPrompt(runCtx, target.BaseURL, clientID, plan.PromptGraph)
	if err != nil {
		return s.failRunJob(runCtx, subID, err)
	}
	s.setActiveRun(subID, activeRunHandle{jobID: j.ID(), baseURL: target.BaseURL, promptID: submitRes.PromptID})
	if err := runCtx.Err(); err != nil {
		s.interruptBestEffort(target.BaseURL)
		return s.failRunJob(runCtx, subID, err)
	}
	_ = s.updateRunPromptState(runCtx, subID, submitRes.PromptID, "running")

	skipDial := wsSession == nil && wsDialErr != nil
	execRes, preHarvested, preOrder, trackErr := s.trackAndPreHarvestRun(runCtx, j, subID, target.BaseURL, clientID, submitRes.PromptID, wsSession, skipDial, prefs)
	if trackErr != nil {
		if errors.Is(trackErr, context.Canceled) || diag.CodeOf(trackErr) == contract.ErrCancelled {
			s.interruptBestEffort(target.BaseURL)
		}
		s.salvagePartialOutputs(runCtx, subID, target.BaseURL, plan.OutputStages, execRes.Outputs, preHarvested, preOrder)
		return s.failRunJob(runCtx, subID, trackErr)
	}
	if err := s.harvestFinalOutputs(runCtx, j, subID, target.BaseURL, plan.OutputStages, execRes.Outputs, preHarvested); err != nil {
		return s.failRunJob(runCtx, subID, err)
	}
	if err := runCtx.Err(); err != nil {
		return s.failRunJob(runCtx, subID, err)
	}
	if err := s.markRunTerminalState(subID, "succeeded", "", []string{"runs", "generation", "assets"}); err != nil {
		return nil, err
	}
	return s.GetRun(context.Background(), subID)
}

func (s *Service) recordCompiledSnapshot(ctx context.Context, subID string, plan contract.CompiledWorkflowPlan) error {
	paramsBytes, err := json.Marshal(map[string]any{
		"workflowName":      plan.WorkflowName,
		"seed":              plan.Seed,
		"effectiveControls": plan.EffectiveControls,
		"promptGraph":       plan.PromptGraph,
	})
	if err != nil {
		return diag.Wrap(err, contract.ErrInternal, "failed serializing compiled run parameters", nil)
	}
	wfID := firstNonEmpty(plan.WorkflowID, plan.WorkflowName)
	now := formatTS(time.Now().UTC())
	res := contract.ResourceRef{Kind: contract.ResRun, ID: subID}
	return s.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(
			ctx,
			`UPDATE runs SET workflow_id = ?, state = CASE WHEN state = 'cancelled' THEN state ELSE 'compiling' END, title = ?, positive = ?, negative = ?, params_json = ?, updated_at = ? WHERE submission_id = ?`,
			wfID, plan.Title, plan.Positive, plan.Negative, string(paramsBytes), now, subID,
		); err != nil {
			return err
		}
		if _, err := c.Tx().ExecContext(ctx, `DELETE FROM run_inputs WHERE run_id = ?`, subID); err != nil {
			return err
		}
		for pos, up := range plan.Uploads {
			if _, err := c.Tx().ExecContext(
				ctx,
				`INSERT INTO run_inputs (run_id, position, binding_key, node_id, input_name, filename, uploaded_name, asset_sha256) VALUES (?, ?, ?, ?, ?, ?, '', ?)`,
				subID, pos, up.BindingKey, up.NodeID, up.InputName, up.Filename, up.AssetSHA256,
			); err != nil {
				return err
			}
		}
		c.Emit(contract.EventResourceChanged{Resource: res, Action: "updated"}, []string{"runs", "generation"}, &res, contract.SensMetadata)
		return nil
	})
}

func (s *Service) updateRunPromptState(ctx context.Context, subID, promptID, state string) error {
	now := formatTS(time.Now().UTC())
	res := contract.ResourceRef{Kind: contract.ResRun, ID: subID}
	return s.work.Change(ctx, func(c *work.Change) error {
		_, err := c.Tx().ExecContext(
			ctx,
			`UPDATE runs SET prompt_id = ?, state = CASE WHEN state = 'cancelled' THEN state ELSE ? END, updated_at = ? WHERE submission_id = ?`,
			promptID, state, now, subID,
		)
		if err == nil {
			c.Emit(contract.EventResourceChanged{Resource: res, Action: "updated"}, []string{"runs", "generation"}, &res, contract.SensMetadata)
		}
		return err
	})
}

func (s *Service) persistHarvestedOutputs(subID, baseURL string, refs []contract.ComfyImageRef, items []contract.RunOutputItem) error {
	bg := context.Background()
	return s.work.Change(bg, func(c *work.Change) error {
		for _, item := range items {
			imgType := "output"
			if item.Position < len(refs) && refs[item.Position].FolderType != "" {
				imgType = refs[item.Position].FolderType
			}
			if _, err := c.Tx().ExecContext(
				bg,
				`INSERT OR REPLACE INTO run_outputs (run_id, position, node_id, image_type, filename, subfolder, stage, asset_sha256, instance_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				subID, item.Position, item.NodeID, imgType, item.Filename, item.Subfolder, item.Stage, item.AssetSHA256, baseURL,
			); err != nil {
				return err
			}
		}
		return nil
	})
}

func (s *Service) markRunTerminalState(subID, state, errJSON string, topics []string) error {
	bg := context.Background()
	now := formatTS(time.Now().UTC())
	res := contract.ResourceRef{Kind: contract.ResRun, ID: subID}
	return s.work.Change(bg, func(c *work.Change) error {
		execRes, err := c.Tx().ExecContext(
			bg,
			`UPDATE runs SET state = ?, error_json = CASE WHEN ? != '' THEN ? ELSE error_json END, updated_at = ? WHERE submission_id = ? AND (state != 'cancelled' OR ? = 'cancelled')`,
			state, errJSON, errJSON, now, subID, state,
		)
		if err == nil {
			if n, _ := execRes.RowsAffected(); n > 0 {
				c.Emit(contract.EventResourceChanged{Resource: res, Action: "updated"}, topics, &res, contract.SensMetadata)
			}
		}
		return err
	})
}

func (s *Service) CancelRun(ctx context.Context, submissionID string) (contract.RunView, error) {
	cleanID := strings.TrimSpace(submissionID)
	if cleanID == "" {
		return contract.RunView{}, diag.NewFault(contract.ErrValidation, "submissionId is required", nil)
	}
	var jobIDStr string
	var state string
	var baseURL string
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		scanErr := q.QueryRowContext(ctx, `SELECT job_id, state, instance_url FROM runs WHERE submission_id = ?`, cleanID).Scan(&jobIDStr, &state, &baseURL)
		if errors.Is(scanErr, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, fmt.Sprintf("run %s not found", cleanID), map[string]any{"submissionId": cleanID})
		}
		return scanErr
	})
	if err != nil {
		return contract.RunView{}, err
	}
	if active, ok := s.getActiveRun(cleanID); ok {
		s.interruptBestEffort(active.baseURL)
	} else if state == "running" && baseURL != "" {
		s.interruptBestEffort(baseURL)
	}
	if jobIDStr != "" {
		_, _ = s.work.Cancel(ctx, contract.JobID(jobIDStr))
	}
	if state == "queued" || state == "compiling" || state == "running" {
		_ = s.markRunTerminalState(cleanID, "cancelled", "", []string{"runs", "generation"})
	}
	return s.GetRun(ctx, cleanID)
}

func (s *Service) interruptBestEffort(baseURL string) {
	if strings.TrimSpace(baseURL) == "" {
		return
	}
	grace := time.Second + time.Second
	if s.cfg != nil && s.cfg.Tuning().Compute.CancelGrace > 0 {
		grace = s.cfg.Tuning().Compute.CancelGrace
	}
	intCtx, cancel := context.WithTimeout(context.Background(), grace)
	defer cancel()
	_ = s.comfy.Interrupt(intCtx, baseURL)
}

func (s *Service) GetRun(ctx context.Context, submissionID string) (contract.RunView, error) {
	cleanID := strings.TrimSpace(submissionID)
	if cleanID == "" {
		return contract.RunView{}, diag.NewFault(contract.ErrValidation, "submissionId is required", nil)
	}
	view := contract.RunView{Outputs: []contract.RunOutputItem{}}
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var paramsStr string
		var createdStr string
		var updatedStr string
		err := q.QueryRowContext(
			ctx,
			`SELECT submission_id, instance_kind, instance_name, workflow_id, state, title, positive, negative, params_json, created_at, updated_at FROM runs WHERE submission_id = ?`,
			cleanID,
		).Scan(&view.SubmissionID, &view.InstanceKind, &view.InstanceName, &view.WorkflowID, &view.State, &view.Title, &view.Positive, &view.Negative, &paramsStr, &createdStr, &updatedStr)
		if errors.Is(err, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, fmt.Sprintf("run %s not found", cleanID), map[string]any{"submissionId": cleanID})
		}
		if err != nil {
			return err
		}
		view.CreatedAt = parseTS(createdStr)
		view.UpdatedAt = parseTS(updatedStr)
		view.Params = map[string]any{}
		if paramsStr != "" {
			_ = json.Unmarshal([]byte(paramsStr), &view.Params)
		}
		outRows, err := q.QueryContext(ctx, `SELECT position, node_id, filename, subfolder, stage, asset_sha256 FROM run_outputs WHERE run_id = ? ORDER BY position ASC`, cleanID)
		if err != nil {
			return err
		}
		defer func() { _ = outRows.Close() }()
		for outRows.Next() {
			var item contract.RunOutputItem
			if err := outRows.Scan(&item.Position, &item.NodeID, &item.Filename, &item.Subfolder, &item.Stage, &item.AssetSHA256); err != nil {
				return err
			}
			view.Outputs = append(view.Outputs, item)
		}
		return outRows.Err()
	})
	return view, err
}

func (s *Service) GetRunInputs(ctx context.Context, submissionID string) ([]contract.RunInputItem, error) {
	out := []contract.RunInputItem{}
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		rows, err := q.QueryContext(
			ctx,
			`SELECT position, binding_key, node_id, input_name, filename, uploaded_name, asset_sha256 FROM run_inputs WHERE run_id = ? ORDER BY position ASC`,
			strings.TrimSpace(submissionID),
		)
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var item contract.RunInputItem
			if err := rows.Scan(&item.Position, &item.BindingKey, &item.NodeID, &item.InputName, &item.Filename, &item.UploadedName, &item.AssetSHA256); err != nil {
				return err
			}
			out = append(out, item)
		}
		return rows.Err()
	})
	return out, err
}

func (s *Service) ListRuns(ctx context.Context, limit int) ([]contract.RunView, error) {
	if limit <= 0 {
		limit = 100
		if s.cfg != nil && s.cfg.Prefs().Ui.Gallery.PageSize > 0 {
			limit = s.cfg.Prefs().Ui.Gallery.PageSize
		}
	}
	ids, err := s.queryIDs(ctx, `SELECT submission_id FROM runs ORDER BY created_at DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	out := make([]contract.RunView, 0, len(ids))
	for _, id := range ids {
		if rv, gErr := s.GetRun(ctx, id); gErr == nil {
			out = append(out, rv)
		}
	}
	return out, nil
}

func (s *Service) queryIDs(ctx context.Context, query string, limit int) ([]string, error) {
	var ids []string
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		rows, err := q.QueryContext(ctx, query, limit)
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				return err
			}
			ids = append(ids, id)
		}
		return rows.Err()
	})
	return ids, err
}

func (s *Service) DeleteRun(ctx context.Context, submissionID string) error {
	cleanID := strings.TrimSpace(submissionID)
	if cleanID == "" {
		return diag.NewFault(contract.ErrValidation, "submissionId is required", nil)
	}
	if _, active := s.getActiveRun(cleanID); active {
		return diag.NewFault(contract.ErrConflict, "cannot delete an active run; cancel it first", map[string]any{"submissionId": cleanID})
	}
	return s.work.Change(ctx, func(c *work.Change) error {
		resExec, err := c.Tx().ExecContext(ctx, `DELETE FROM runs WHERE submission_id = ?`, cleanID)
		if err != nil {
			return err
		}
		if n, _ := resExec.RowsAffected(); n == 0 {
			return diag.NewFault(contract.ErrNotFound, fmt.Sprintf("run %s not found", cleanID), map[string]any{"submissionId": cleanID})
		}
		res := contract.ResourceRef{Kind: contract.ResRun, ID: cleanID}
		c.Emit(contract.EventResourceDeleted{Resource: res}, []string{"runs", "generation"}, &res, contract.SensMetadata)
		return nil
	})
}

func (s *Service) setActiveRun(id string, h activeRunHandle) {
	s.mu.Lock()
	s.activeRuns[id] = h
	s.mu.Unlock()
}

func (s *Service) clearActiveRun(id string) {
	s.mu.Lock()
	delete(s.activeRuns, id)
	s.mu.Unlock()
}

func (s *Service) getActiveRun(id string) (activeRunHandle, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	h, ok := s.activeRuns[id]
	return h, ok
}
