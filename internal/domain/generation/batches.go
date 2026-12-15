package generation

import (
	"comfy-workbench/internal/auth"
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
	"sort"
	"strings"
	"time"
)

type batchJobPayload struct {
	BatchID  string `json:"batchId"`
	CallerID string `json:"callerId"`
}

type plannedBatchItem struct {
	id, sceneID, title, workflowName string
	position                         int
	seed                             *int64
	req                              contract.RunSubmitRequest
}

// SubmitBatch expands a single-scene seed/control sweep or a multi-scene collection run and queues JobGenerationBatch.
func (s *Service) SubmitBatch(ctx context.Context, access auth.Access, req contract.BatchSubmitRequest) (contract.BatchView, error) {
	kind := strings.TrimSpace(req.Kind)
	if kind == "" {
		if strings.TrimSpace(req.CollectionID) != "" && strings.TrimSpace(req.SceneID) == "" && len(req.ControlSweeps) == 0 {
			kind = "collection"
		} else {
			kind = "single"
		}
	}
	if kind != "single" && kind != "collection" {
		return contract.BatchView{}, diag.NewFault(contract.ErrValidation, "batch kind must be 'single' or 'collection'", map[string]any{"kind": kind})
	}
	target, err := s.resolveTarget(ctx)
	if err != nil {
		return contract.BatchView{}, err
	}
	planned, title, colID, err := s.planBatchItems(ctx, kind, req)
	if err != nil {
		return contract.BatchView{}, err
	}
	if len(planned) == 0 {
		return contract.BatchView{}, diag.NewFault(contract.ErrValidation, "batch sweep produced zero items", nil)
	}
	prefs := config.DefaultPreferences()
	if s.cfg != nil {
		prefs = s.cfg.Prefs()
	}
	requireApproval := !access.IsOwner() && len(planned) > prefs.Generation.BatchProtectedThreshold
	batchID := mintID("bat")
	now := formatTS(time.Now().UTC())
	initialState := "queued"
	if requireApproval {
		initialState = "awaitingApproval"
	}
	resRef := contract.ResourceRef{Kind: contract.ResRun, ID: batchID}
	err = s.work.Change(ctx, func(c *work.Change) error {
		jobID, enqErr := s.work.Enqueue(ctx, c, work.EnqueueReq{
			Kind: contract.JobGenerationBatch, Label: "batch:" + title, CallerID: access.CallerID(),
			Payload: batchJobPayload{BatchID: batchID, CallerID: access.CallerID()}, Resource: &resRef, RequireApproval: requireApproval,
		})
		if enqErr != nil {
			return enqErr
		}
		if _, err := c.Tx().ExecContext(ctx, `INSERT INTO batches (id, job_id, kind, collection_id, title, state, instance_kind, instance_name, instance_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			batchID, string(jobID), kind, colID, title, initialState, target.Kind, target.Name, target.BaseURL, now, now); err != nil {
			return err
		}
		for _, item := range planned {
			reqBytes, mErr := json.Marshal(item.req)
			if mErr != nil {
				return mErr
			}
			var seedCol any
			if item.seed != nil {
				seedCol = *item.seed
			}
			if _, err := c.Tx().ExecContext(ctx, `INSERT INTO batch_items (id, batch_id, position, run_id, scene_id, title, workflow_name, request_json, seed, status, error_code, attempts) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, 'queued', '', 0)`,
				item.id, batchID, item.position, item.sceneID, item.title, item.workflowName, string(reqBytes), seedCol); err != nil {
				return err
			}
		}
		c.Emit(contract.EventResourceChanged{Resource: resRef, Action: "created"}, []string{"runs", "generation"}, &resRef, contract.SensMetadata)
		return nil
	})
	if err != nil {
		return contract.BatchView{}, err
	}
	return s.GetBatch(ctx, batchID)
}

func (s *Service) planBatchItems(ctx context.Context, kind string, req contract.BatchSubmitRequest) ([]plannedBatchItem, string, string, error) {
	seeds := expandSeedList(req.Seeds, req.Count)
	controlCombos := expandControlSweeps(req.ControlSweeps)
	var items []plannedBatchItem
	appendCombos := func(wfName, colID, sceneID string, col *contract.PromptCollection, sc *contract.PromptScene, preset *contract.PromptBasePreset, titleFn func(int) string) {
		for _, combo := range controlCombos {
			merged := mergeOverrideMaps(req.Overrides, combo)
			for _, seedPtr := range seeds {
				pos := len(items)
				t := titleFn(pos)
				items = append(items, plannedBatchItem{
					id: mintID("bi"), position: pos, sceneID: sceneID, title: t, workflowName: wfName, seed: seedPtr,
					req: contract.RunSubmitRequest{WorkflowName: wfName, CollectionID: colID, SceneID: sceneID, Collection: col, Scene: sc, Preset: preset, Title: t, Positive: req.Positive, Negative: req.Negative, Overrides: merged, InputAssets: req.InputAssets, Seed: seedPtr},
				})
			}
		}
	}
	if kind == "collection" {
		var col contract.PromptCollection
		var preset *contract.PromptBasePreset
		if req.Collection != nil {
			col = *req.Collection
			preset = req.Preset
		} else {
			if strings.TrimSpace(req.CollectionID) == "" {
				return nil, "", "", diag.NewFault(contract.ErrValidation, "collectionId is required for collection batch", nil)
			}
			var err error
			if col, preset, err = s.compiler.LoadCollectionForBatch(ctx, req.CollectionID); err != nil {
				return nil, "", "", err
			}
		}
		wfName := firstNonEmpty(req.WorkflowName, col.WorkflowName)
		for i := range col.Scenes {
			sc := col.Scenes[i]
			if len(req.SceneIDs) == 0 || slices.Contains(req.SceneIDs, sc.ID) {
				scCopy := sc
				colCopy := col
				itemTitle := fmt.Sprintf("%s / %s", col.Title, sc.Title)
				appendCombos(wfName, col.ID, sc.ID, &colCopy, &scCopy, preset, func(int) string { return itemTitle })
			}
		}
		return items, firstNonEmpty(req.Title, col.Title, "Collection Batch"), col.ID, nil
	}
	var colWF string
	if req.Collection != nil {
		colWF = req.Collection.WorkflowName
	}
	wfName := firstNonEmpty(req.WorkflowName, colWF)
	baseTitle := firstNonEmpty(req.Title, wfName, "Sweep Batch")
	appendCombos(wfName, req.CollectionID, req.SceneID, req.Collection, req.Scene, req.Preset, func(pos int) string { return fmt.Sprintf("%s #%d", baseTitle, pos+1) })
	return items, baseTitle, req.CollectionID, nil
}

func (s *Service) executeBatchJob(ctx context.Context, j *work.Job) (any, error) {
	var payload batchJobPayload
	if err := j.Payload(&payload); err != nil {
		return nil, diag.Wrap(err, contract.ErrValidation, "invalid generation.batch payload", nil)
	}
	batchID := payload.BatchID
	s.setActiveBatch(batchID, activeBatchHandle{jobID: j.ID()})
	defer s.clearActiveBatch(batchID)
	_ = s.updateBatchState(batchID, "running")
	type rawItemRow struct{ id, status, reqJSON string }
	var rowsList []rawItemRow
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		rows, qErr := q.QueryContext(ctx, `SELECT id, status, request_json FROM batch_items WHERE batch_id = ? ORDER BY position ASC`, batchID)
		if qErr != nil {
			return qErr
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var r rawItemRow
			if err := rows.Scan(&r.id, &r.status, &r.reqJSON); err != nil {
				return err
			}
			rowsList = append(rowsList, r)
		}
		return rows.Err()
	})
	if err != nil {
		_ = s.updateBatchState(batchID, "failed")
		return nil, err
	}
	failures := 0
	for idx, row := range rowsList {
		if row.status == "succeeded" {
			continue
		}
		if err := ctx.Err(); err != nil {
			_ = s.markRemainingBatchItemsCancelled(batchID)
			_ = s.updateBatchState(batchID, "cancelled")
			return nil, err
		}
		var runReq contract.RunSubmitRequest
		if err := json.Unmarshal([]byte(row.reqJSON), &runReq); err != nil {
			_ = s.updateBatchItemOutcome(row.id, "", "failed", string(contract.ErrValidation))
			failures++
			continue
		}
		j.Progress(contract.JobProgress{Kind: "generic", Phase: "batch", Step: idx, Total: len(rowsList)})
		subCtx, subCancel := context.WithCancel(ctx)
		evCh, _ := s.work.Subscribe(subCtx, 0)
		runView, subErr := s.submitRunInternal(ctx, payload.CallerID, batchID, runReq)
		if subErr != nil {
			subCancel()
			_ = s.updateBatchItemOutcome(row.id, "", "failed", string(diag.CodeOf(subErr)))
			failures++
			continue
		}
		childJobID := s.lookupRunJobID(ctx, runView.SubmissionID)
		s.setActiveBatch(batchID, activeBatchHandle{jobID: j.ID(), currentRunID: runView.SubmissionID, currentChildID: childJobID})
		_ = s.updateBatchItemOutcome(row.id, runView.SubmissionID, "running", "")
		finalRun, waitErr := s.awaitChildRunCompletion(ctx, evCh, runView.SubmissionID, childJobID)
		subCancel()
		if waitErr != nil {
			_, _ = s.CancelRun(context.Background(), runView.SubmissionID)
			_ = s.updateBatchItemOutcome(row.id, runView.SubmissionID, "cancelled", string(contract.ErrCancelled))
			_ = s.markRemainingBatchItemsCancelled(batchID)
			_ = s.updateBatchState(batchID, "cancelled")
			return nil, waitErr
		}
		switch finalRun.State {
		case "succeeded":
			_ = s.updateBatchItemOutcome(row.id, runView.SubmissionID, "succeeded", "")
		case "cancelled":
			_ = s.updateBatchItemOutcome(row.id, runView.SubmissionID, "cancelled", string(contract.ErrCancelled))
		default:
			_ = s.updateBatchItemOutcome(row.id, runView.SubmissionID, "failed", string(contract.ErrUpstream))
			failures++
		}
		j.Progress(contract.JobProgress{Kind: "generic", Phase: "batch", Step: idx + 1, Total: len(rowsList)})
	}
	if failures > 0 {
		_ = s.updateBatchState(batchID, "failed")
		return nil, diag.NewFault(contract.ErrUpstream, fmt.Sprintf("%d batch item(s) failed", failures), map[string]any{"batchId": batchID})
	}
	_ = s.updateBatchState(batchID, "succeeded")
	return s.GetBatch(context.Background(), batchID)
}

func (s *Service) awaitChildRunCompletion(ctx context.Context, evCh <-chan contract.TaggedEvent, submissionID string, childJobID contract.JobID) (contract.RunView, error) {
	checkDone := func() (contract.RunView, bool) {
		if childJobID != "" {
			if jv, err := s.work.View(context.Background(), childJobID); err == nil && jv.Status.IsTerminal() {
				rv, _ := s.GetRun(context.Background(), submissionID)
				return rv, true
			}
		}
		if rv, err := s.GetRun(context.Background(), submissionID); err == nil && (rv.State == "succeeded" || rv.State == "failed" || rv.State == "cancelled") {
			return rv, true
		}
		return contract.RunView{}, false
	}
	if rv, done := checkDone(); done {
		return rv, nil
	}
	for {
		select {
		case <-ctx.Done():
			return contract.RunView{}, ctx.Err()
		case ev, ok := <-evCh:
			if !ok {
				rv, _ := s.GetRun(context.Background(), submissionID)
				return rv, nil
			}
			if ju, isJob := ev.Event.(contract.EventJobUpdated); isJob && ju.Job.ID == childJobID && ju.Job.Status.IsTerminal() {
				rv, _ := s.GetRun(context.Background(), submissionID)
				return rv, nil
			}
			if _, isLagged := ev.Event.(contract.EventLagged); isLagged {
				if rv, done := checkDone(); done {
					return rv, nil
				}
			}
		}
	}
}

func (s *Service) lookupRunJobID(ctx context.Context, submissionID string) contract.JobID {
	var jobID string
	_ = s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		return q.QueryRowContext(ctx, `SELECT job_id FROM runs WHERE submission_id = ?`, submissionID).Scan(&jobID)
	})
	return contract.JobID(jobID)
}

func (s *Service) CancelBatch(ctx context.Context, batchID string) (contract.BatchView, error) {
	cleanID := strings.TrimSpace(batchID)
	if cleanID == "" {
		return contract.BatchView{}, diag.NewFault(contract.ErrValidation, "batchId is required", nil)
	}
	var jobIDStr string
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		scanErr := q.QueryRowContext(ctx, `SELECT job_id FROM batches WHERE id = ?`, cleanID).Scan(&jobIDStr)
		if errors.Is(scanErr, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, fmt.Sprintf("batch %s not found", cleanID), map[string]any{"batchId": cleanID})
		}
		return scanErr
	})
	if err != nil {
		return contract.BatchView{}, err
	}
	if active, ok := s.getActiveBatch(cleanID); ok && active.currentRunID != "" {
		_, _ = s.CancelRun(ctx, active.currentRunID)
	}
	if jobIDStr != "" {
		_, _ = s.work.Cancel(ctx, contract.JobID(jobIDStr))
	}
	_ = s.markRemainingBatchItemsCancelled(cleanID)
	_ = s.updateBatchState(cleanID, "cancelled")
	return s.GetBatch(ctx, cleanID)
}

func scanBatchItemRow(scanner interface{ Scan(dest ...any) error }) (string, contract.BatchItemView, error) {
	var batchID string
	var item contract.BatchItemView
	var seedVal sql.NullInt64
	if err := scanner.Scan(&batchID, &item.ID, &item.Position, &item.SceneID, &item.Title, &item.WorkflowName, &seedVal, &item.Status, &item.ErrorCode, &item.Attempts); err != nil {
		return "", contract.BatchItemView{}, err
	}
	if seedVal.Valid {
		v := seedVal.Int64
		item.Seed = &v
	}
	return batchID, item, nil
}

func (s *Service) GetBatch(ctx context.Context, batchID string) (contract.BatchView, error) {
	cleanID := strings.TrimSpace(batchID)
	if cleanID == "" {
		return contract.BatchView{}, diag.NewFault(contract.ErrValidation, "batchId is required", nil)
	}
	out := contract.BatchView{Items: []contract.BatchItemView{}}
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var createdStr, updatedStr string
		err := q.QueryRowContext(ctx, `SELECT id, kind, collection_id, title, instance_kind, instance_name, created_at, updated_at FROM batches WHERE id = ?`, cleanID).Scan(
			&out.ID, &out.Kind, &out.CollectionID, &out.Title, &out.InstanceKind, &out.InstanceName, &createdStr, &updatedStr)
		if errors.Is(err, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, fmt.Sprintf("batch %s not found", cleanID), map[string]any{"batchId": cleanID})
		}
		if err != nil {
			return err
		}
		out.CreatedAt = parseTS(createdStr)
		out.UpdatedAt = parseTS(updatedStr)
		rows, err := q.QueryContext(ctx, `SELECT batch_id, id, position, scene_id, title, workflow_name, seed, status, error_code, attempts FROM batch_items WHERE batch_id = ? ORDER BY position ASC`, cleanID)
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			_, item, sErr := scanBatchItemRow(rows)
			if sErr != nil {
				return sErr
			}
			out.Items = append(out.Items, item)
		}
		return rows.Err()
	})
	return out, err
}

func (s *Service) ListBatches(ctx context.Context, limit int) ([]contract.BatchView, error) {
	if limit <= 0 {
		limit = 100
	}
	out := []contract.BatchView{}
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		rows, err := q.QueryContext(ctx, `SELECT id, kind, collection_id, title, instance_kind, instance_name, created_at, updated_at FROM batches ORDER BY created_at DESC LIMIT ?`, limit)
		if err != nil {
			return err
		}
		idxByID := make(map[string]int)
		var ids []string
		for rows.Next() {
			bv := contract.BatchView{Items: []contract.BatchItemView{}}
			var createdStr, updatedStr string
			if sErr := rows.Scan(&bv.ID, &bv.Kind, &bv.CollectionID, &bv.Title, &bv.InstanceKind, &bv.InstanceName, &createdStr, &updatedStr); sErr != nil {
				_ = rows.Close()
				return sErr
			}
			bv.CreatedAt = parseTS(createdStr)
			bv.UpdatedAt = parseTS(updatedStr)
			idxByID[bv.ID] = len(out)
			ids = append(ids, bv.ID)
			out = append(out, bv)
		}
		if rErr := rows.Err(); rErr != nil {
			_ = rows.Close()
			return rErr
		}
		_ = rows.Close()
		chunkSize := s.sqlInChunk()
		for start := 0; start < len(ids); start += chunkSize {
			chunk := ids[start:min(len(ids), start+chunkSize)]
			args := make([]any, len(chunk))
			for i, id := range chunk {
				args[i] = id
			}
			ph := strings.TrimSuffix(strings.Repeat("?,", len(chunk)), ",")
			iRows, iErr := q.QueryContext(ctx, `SELECT batch_id, id, position, scene_id, title, workflow_name, seed, status, error_code, attempts FROM batch_items WHERE batch_id IN (`+ph+`) ORDER BY batch_id ASC, position ASC`, args...)
			if iErr != nil {
				return iErr
			}
			for iRows.Next() {
				bID, item, sErr := scanBatchItemRow(iRows)
				if sErr != nil {
					_ = iRows.Close()
					return sErr
				}
				if idx, ok := idxByID[bID]; ok {
					out[idx].Items = append(out[idx].Items, item)
				}
			}
			if rErr := iRows.Err(); rErr != nil {
				_ = iRows.Close()
				return rErr
			}
			_ = iRows.Close()
		}
		return nil
	})
	return out, err
}

func (s *Service) updateBatchState(batchID, state string) error {
	bg := context.Background()
	now := formatTS(time.Now().UTC())
	res := contract.ResourceRef{Kind: contract.ResRun, ID: batchID}
	return s.work.Change(bg, func(c *work.Change) error {
		_, err := c.Tx().ExecContext(bg, `UPDATE batches SET state = ?, updated_at = ? WHERE id = ?`, state, now, batchID)
		if err == nil {
			c.Emit(contract.EventResourceChanged{Resource: res, Action: "updated"}, []string{"runs", "generation"}, &res, contract.SensMetadata)
		}
		return err
	})
}

func (s *Service) updateBatchItemOutcome(itemID, runID, status, errCode string) error {
	bg := context.Background()
	return s.work.Change(bg, func(c *work.Change) error {
		_, err := c.Tx().ExecContext(bg, `UPDATE batch_items SET run_id = ?, status = ?, error_code = ?, attempts = CASE WHEN ? = 'running' THEN attempts + 1 ELSE MAX(attempts, 1) END WHERE id = ?`,
			runID, status, errCode, status, itemID)
		return err
	})
}

func (s *Service) markRemainingBatchItemsCancelled(batchID string) error {
	bg := context.Background()
	return s.work.Change(bg, func(c *work.Change) error {
		_, err := c.Tx().ExecContext(bg, `UPDATE batch_items SET status = 'cancelled' WHERE batch_id = ? AND status IN ('queued', 'running')`, batchID)
		return err
	})
}

func expandSeedList(explicit []int64, count int) []*int64 {
	if len(explicit) > 0 {
		out := make([]*int64, len(explicit))
		for i, v := range explicit {
			cp := v
			out[i] = &cp
		}
		return out
	}
	if count <= 1 {
		return []*int64{nil}
	}
	base := time.Now().UTC().UnixMilli()
	out := make([]*int64, count)
	for i := 0; i < count; i++ {
		v := base + int64(i)
		out[i] = &v
	}
	return out
}

func expandControlSweeps(sweeps map[string][]any) []map[string]any {
	var keys []string
	for k, vals := range sweeps {
		if len(vals) > 0 {
			keys = append(keys, k)
		}
	}
	if len(keys) == 0 {
		return []map[string]any{{}}
	}
	sort.Strings(keys)
	combos := []map[string]any{{}}
	for _, k := range keys {
		next := make([]map[string]any, 0, len(combos)*len(sweeps[k]))
		for _, prev := range combos {
			for _, v := range sweeps[k] {
				next = append(next, mergeOverrideMaps(prev, map[string]any{k: v}))
			}
		}
		combos = next
	}
	return combos
}

func mergeOverrideMaps(base, patch map[string]any) map[string]any {
	if len(base) == 0 && len(patch) == 0 {
		return nil
	}
	out := make(map[string]any, len(base)+len(patch))
	for k, v := range base {
		out[k] = v
	}
	for k, v := range patch {
		out[k] = v
	}
	return out
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

func (s *Service) setActiveBatch(id string, h activeBatchHandle) {
	s.mu.Lock()
	s.activeBatches[id] = h
	s.mu.Unlock()
}

func (s *Service) clearActiveBatch(id string) {
	s.mu.Lock()
	delete(s.activeBatches, id)
	s.mu.Unlock()
}

func (s *Service) getActiveBatch(id string) (activeBatchHandle, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	h, ok := s.activeBatches[id]
	return h, ok
}
