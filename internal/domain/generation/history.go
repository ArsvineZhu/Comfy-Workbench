package generation

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

const defaultRunSQLInChunk = 0x100

func (s *Service) sqlInChunk() int {
	if s.cfg != nil {
		if n := s.cfg.Tuning().Store.SqlInChunk; n > 0 {
			return n
		}
	}
	return defaultRunSQLInChunk
}

func decodeRunError(errStr string) (*contract.APIError, *contract.ComfyNodeErrorDetail) {
	trimmed := strings.TrimSpace(errStr)
	if trimmed == "" || trimmed == "{}" {
		return nil, nil
	}
	var apiErr contract.APIError
	parsedOK := json.Unmarshal([]byte(trimmed), &apiErr) == nil
	if !parsedOK || (apiErr.Code == "" && apiErr.Message == "") {
		return nil, nil
	}
	var nodePtr *contract.ComfyNodeErrorDetail
	if rawNode, ok := apiErr.Params["nodeError"]; ok && rawNode != nil {
		if nodeBytes, mErr := json.Marshal(rawNode); mErr == nil {
			var det contract.ComfyNodeErrorDetail
			if json.Unmarshal(nodeBytes, &det) == nil && (det.NodeID != "" || det.NodeType != "" || det.ExceptionMessage != "" || det.ExceptionType != "") {
				nodePtr = &det
			}
		}
	}
	return &apiErr, nodePtr
}

func scanRunRow(scanner interface{ Scan(dest ...any) error }) (contract.RunView, error) {
	view := contract.RunView{Outputs: []contract.RunOutputItem{}}
	var paramsStr, errStr, createdStr, updatedStr string
	if err := scanner.Scan(
		&view.SubmissionID,
		&view.InstanceKind,
		&view.InstanceName,
		&view.WorkflowID,
		&view.State,
		&view.Title,
		&view.Positive,
		&view.Negative,
		&paramsStr,
		&errStr,
		&createdStr,
		&updatedStr,
	); err != nil {
		return contract.RunView{}, err
	}
	view.CreatedAt = parseTS(createdStr)
	view.UpdatedAt = parseTS(updatedStr)
	view.Params = map[string]any{}
	if paramsStr != "" {
		_ = json.Unmarshal([]byte(paramsStr), &view.Params)
	}
	view.Error, view.NodeError = decodeRunError(errStr)
	return view, nil
}

func (s *Service) GetRun(ctx context.Context, submissionID string) (contract.RunView, error) {
	cleanID := strings.TrimSpace(submissionID)
	if cleanID == "" {
		return contract.RunView{}, diag.NewFault(contract.ErrValidation, "submissionId is required", nil)
	}
	var view contract.RunView
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var err error
		view, err = scanRunRow(q.QueryRowContext(
			ctx,
			`SELECT submission_id, instance_kind, instance_name, workflow_id, state, title, positive, negative, params_json, error_json, created_at, updated_at FROM runs WHERE submission_id = ?`,
			cleanID,
		))
		if errors.Is(err, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, fmt.Sprintf("run %s not found", cleanID), map[string]any{"submissionId": cleanID})
		}
		if err != nil {
			return err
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
	out := []contract.RunView{}
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		rows, err := q.QueryContext(
			ctx,
			`SELECT submission_id, instance_kind, instance_name, workflow_id, state, title, positive, negative, params_json, error_json, created_at, updated_at FROM runs ORDER BY created_at DESC LIMIT ?`,
			limit,
		)
		if err != nil {
			return err
		}
		idxByID := make(map[string]int)
		var ids []string
		for rows.Next() {
			rv, sErr := scanRunRow(rows)
			if sErr != nil {
				_ = rows.Close()
				return sErr
			}
			idxByID[rv.SubmissionID] = len(out)
			ids = append(ids, rv.SubmissionID)
			out = append(out, rv)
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
			oRows, oErr := q.QueryContext(ctx, `SELECT run_id, position, node_id, filename, subfolder, stage, asset_sha256 FROM run_outputs WHERE run_id IN (`+ph+`) ORDER BY run_id ASC, position ASC`, args...)
			if oErr != nil {
				return oErr
			}
			for oRows.Next() {
				var runID string
				var item contract.RunOutputItem
				if sErr := oRows.Scan(&runID, &item.Position, &item.NodeID, &item.Filename, &item.Subfolder, &item.Stage, &item.AssetSHA256); sErr != nil {
					_ = oRows.Close()
					return sErr
				}
				if idx, ok := idxByID[runID]; ok {
					out[idx].Outputs = append(out[idx].Outputs, item)
				}
			}
			if rErr := oRows.Err(); rErr != nil {
				_ = oRows.Close()
				return rErr
			}
			_ = oRows.Close()
		}
		return nil
	})
	return out, err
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
