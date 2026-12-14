package auth

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
)

type Snapshotter interface {
	Revision(ctx context.Context, id string) (string, error)
	Snapshot(ctx context.Context, id string) (json.RawMessage, error)
	Restore(ctx context.Context, id string, snapshot json.RawMessage) error
}

func (s *Service) RegisterSnapshotter(kind contract.ResourceKind, snap Snapshotter) {
	s.snapMu.Lock()
	defer s.snapMu.Unlock()
	s.snapshotters[kind] = snap
}

func (s *Service) getSnapshotter(kind contract.ResourceKind) (Snapshotter, bool) {
	s.snapMu.RLock()
	defer s.snapMu.RUnlock()
	sn, ok := s.snapshotters[kind]
	return sn, ok
}

type OpenProposalReq struct {
	TokenID      string
	TokenName    string
	Op           string
	Input        json.RawMessage
	Resource     contract.ResourceRef
	BaseRevision string
	Title        string
	Summary      string
}

func (s *Service) OpenProposal(ctx context.Context, req OpenProposalReq) (contract.ProposalView, error) {
	if req.Resource.Kind == "" || req.Resource.ID == "" {
		return contract.ProposalView{}, diag.NewFault(contract.ErrValidation, "proposal requires a target resource", nil)
	}
	baseRev := req.BaseRevision
	if baseRev == "" {
		if snap, ok := s.getSnapshotter(req.Resource.Kind); ok {
			rev, err := snap.Revision(ctx, req.Resource.ID)
			if err != nil {
				return contract.ProposalView{}, err
			}
			baseRev = rev
		} else {
			baseRev = "0"
		}
	}

	title := strings.TrimSpace(req.Title)
	if title == "" {
		title = fmt.Sprintf("%s on %s/%s", req.Op, req.Resource.Kind, req.Resource.ID)
	}
	summary := strings.TrimSpace(req.Summary)
	if summary == "" {
		summary = title
	}
	inputStr := string(req.Input)
	if strings.TrimSpace(inputStr) == "" {
		inputStr = "{}"
	}

	propID := newID("prp")
	now := time.Now().UTC()
	var created contract.ProposalView

	err := s.work.Change(ctx, func(c *work.Change) error {
		var nextNum int64
		if err := c.Tx().QueryRowContext(ctx, `SELECT COALESCE(MAX(number), 0) + 1 FROM agent_proposals`).Scan(&nextNum); err != nil {
			return err
		}
		_, err := c.Tx().ExecContext(ctx, `
			INSERT INTO agent_proposals (
				id, number, token_id, token_name, op, input_json,
				resource_kind, resource_id, base_revision, title, summary,
				status, reverted, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
			propID, nextNum, req.TokenID, req.TokenName, req.Op, inputStr,
			string(req.Resource.Kind), req.Resource.ID, baseRev, title, summary,
			string(contract.ProposalOpen), formatTS(now),
		)
		if err != nil {
			return err
		}
		created = contract.ProposalView{
			ID:           propID,
			Number:       nextNum,
			TokenID:      req.TokenID,
			TokenName:    req.TokenName,
			Op:           req.Op,
			InputJSON:    inputStr,
			Resource:     req.Resource,
			BaseRevision: baseRev,
			Title:        title,
			Summary:      summary,
			Status:       contract.ProposalOpen,
			CanRevert:    false,
			CreatedAt:    now,
		}
		c.Emit(contract.EventProposalUpdated{Proposal: created}, []string{"auth", "proposals"}, &req.Resource, contract.SensMetadata)
		return nil
	})
	return created, err
}

const selectProposalCols = `
	id, number, token_id, token_name, op, input_json,
	resource_kind, resource_id, base_revision, title, summary,
	status, snapshot_json, reverted, created_at, resolved_at
`

func scanProposalRow(scanner interface{ Scan(dest ...any) error }) (contract.ProposalView, string, int, error) {
	var (
		pv            contract.ProposalView
		rk, statusStr string
		snapStr       sql.NullString
		reverted      int
		createdStr    string
		resolvedStr   sql.NullString
	)
	err := scanner.Scan(
		&pv.ID, &pv.Number, &pv.TokenID, &pv.TokenName, &pv.Op, &pv.InputJSON,
		&rk, &pv.Resource.ID, &pv.BaseRevision, &pv.Title, &pv.Summary,
		&statusStr, &snapStr, &reverted, &createdStr, &resolvedStr,
	)
	if err != nil {
		return contract.ProposalView{}, "", 0, err
	}
	pv.Resource.Kind = contract.ResourceKind(rk)
	pv.Status = contract.ProposalStatus(statusStr)
	pv.CreatedAt = parseTS(createdStr)
	if resolvedStr.Valid && resolvedStr.String != "" {
		ts := parseTS(resolvedStr.String)
		pv.ResolvedAt = &ts
	}
	pv.CanRevert = pv.Status == contract.ProposalMerged && snapStr.Valid && snapStr.String != "" && reverted == 0
	return pv, snapStr.String, reverted, nil
}

func (s *Service) ViewProposal(ctx context.Context, id string) (contract.ProposalView, error) {
	var out contract.ProposalView
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		pv, _, _, err := s.queryProposal(ctx, q, id)
		out = pv
		return err
	})
	return out, err
}

func (s *Service) queryProposal(ctx context.Context, q store.Querier, idOrNumber string) (contract.ProposalView, string, int, error) {
	row := q.QueryRowContext(ctx, `SELECT `+selectProposalCols+` FROM agent_proposals WHERE id = ? OR CAST(number AS TEXT) = ?`, idOrNumber, idOrNumber)
	pv, snap, rev, err := scanProposalRow(row)
	if errors.Is(err, sql.ErrNoRows) {
		return contract.ProposalView{}, "", 0, diag.NewFault(contract.ErrNotFound, fmt.Sprintf("proposal %s not found", idOrNumber), map[string]any{"id": idOrNumber})
	}
	return pv, snap, rev, err
}

func (s *Service) ListProposals(ctx context.Context, statusFilter *contract.ProposalStatus, limit int) ([]contract.ProposalView, error) {
	maxBatch := 100
	if s.cfg != nil && s.cfg.Tuning().Auth.Proposals.MaxBatch > 0 {
		maxBatch = int(s.cfg.Tuning().Auth.Proposals.MaxBatch)
	}
	if limit <= 0 || limit > maxBatch {
		limit = maxBatch
	}
	var out []contract.ProposalView
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var (
			rows *sql.Rows
			err  error
		)
		if statusFilter != nil && *statusFilter != "" {
			rows, err = q.QueryContext(ctx, `SELECT `+selectProposalCols+` FROM agent_proposals WHERE status = ? ORDER BY number DESC LIMIT ?`, string(*statusFilter), limit)
		} else {
			rows, err = q.QueryContext(ctx, `SELECT `+selectProposalCols+` FROM agent_proposals ORDER BY number DESC LIMIT ?`, limit)
		}
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			pv, _, _, err := scanProposalRow(rows)
			if err != nil {
				return err
			}
			out = append(out, pv)
		}
		return rows.Err()
	})
	if out == nil {
		out = []contract.ProposalView{}
	}
	return out, err
}

func (s *Service) DiffProposal(ctx context.Context, id string) (contract.ProposalDiff, error) {
	pv, err := s.ViewProposal(ctx, id)
	if err != nil {
		return contract.ProposalDiff{}, err
	}
	curRev := pv.BaseRevision
	var beforeMap map[string]any
	if snap, ok := s.getSnapshotter(pv.Resource.Kind); ok {
		if r, err := snap.Revision(ctx, pv.Resource.ID); err == nil {
			curRev = r
		}
		if rawSnap, err := snap.Snapshot(ctx, pv.Resource.ID); err == nil && len(rawSnap) > 0 {
			_ = json.Unmarshal(rawSnap, &beforeMap)
		}
	}
	var afterMap map[string]any
	_ = json.Unmarshal([]byte(pv.InputJSON), &afterMap)

	keysSet := map[string]bool{}
	for k := range afterMap {
		keysSet[k] = true
	}
	keys := make([]string, 0, len(keysSet))
	for k := range keysSet {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	entries := make([]contract.ProposalDiffEntry, 0, len(keys))
	for _, k := range keys {
		afterVal := stringifyJSONValue(afterMap[k])
		beforeVal := ""
		if beforeMap != nil {
			if bv, exists := beforeMap[k]; exists {
				beforeVal = stringifyJSONValue(bv)
			}
		}
		if beforeVal != afterVal {
			entries = append(entries, contract.ProposalDiffEntry{
				Field:  k,
				Before: beforeVal,
				After:  afterVal,
			})
		}
	}

	return contract.ProposalDiff{
		Summary:         pv.Summary,
		BaseRevision:    pv.BaseRevision,
		CurrentRevision: curRev,
		HasConflict:     curRev != pv.BaseRevision,
		Entries:         entries,
	}, nil
}

func stringifyJSONValue(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	b, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprint(v)
	}
	return string(b)
}

func (s *Service) MergeProposal(ctx context.Context, id string) (contract.ProposalView, error) {
	var pv contract.ProposalView
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		found, _, _, err := s.queryProposal(ctx, q, id)
		pv = found
		return err
	})
	if err != nil {
		return contract.ProposalView{}, err
	}
	if pv.Status != contract.ProposalOpen {
		return contract.ProposalView{}, diag.NewFault(contract.ErrConflict, fmt.Sprintf("proposal #%d is %s, not open", pv.Number, pv.Status), map[string]any{"status": string(pv.Status)})
	}

	var snapStr sql.NullString
	if snap, ok := s.getSnapshotter(pv.Resource.Kind); ok {
		curRev, err := snap.Revision(ctx, pv.Resource.ID)
		if err != nil {
			return contract.ProposalView{}, err
		}
		if curRev != pv.BaseRevision {
			return contract.ProposalView{}, diag.NewFault(contract.ErrConflict,
				fmt.Sprintf("proposal #%d conflicts: base revision %s != current revision %s", pv.Number, pv.BaseRevision, curRev),
				map[string]any{"baseRevision": pv.BaseRevision, "currentRevision": curRev})
		}
		rawSnap, err := snap.Snapshot(ctx, pv.Resource.ID)
		if err != nil {
			return contract.ProposalView{}, err
		}
		if len(rawSnap) > 0 {
			snapStr = sql.NullString{String: string(rawSnap), Valid: true}
		}
	}

	s.snapMu.RLock()
	execFn := s.mergeExec
	s.snapMu.RUnlock()
	if execFn != nil {
		if err := execFn(ctx, pv.Op, json.RawMessage(pv.InputJSON)); err != nil {
			return contract.ProposalView{}, err
		}
	}

	var merged contract.ProposalView
	now := time.Now().UTC()
	err = s.work.Change(ctx, func(c *work.Change) error {
		res, err := c.Tx().ExecContext(ctx, `
			UPDATE agent_proposals
			SET status = ?, snapshot_json = ?, resolved_at = ?
			WHERE id = ? AND status = ?`,
			string(contract.ProposalMerged), snapStr, formatTS(now), pv.ID, string(contract.ProposalOpen),
		)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return diag.NewFault(contract.ErrConflict, "proposal was concurrently modified", nil)
		}
		pv.Status = contract.ProposalMerged
		pv.CanRevert = snapStr.Valid && snapStr.String != ""
		pv.ResolvedAt = &now
		merged = pv
		c.Emit(contract.EventProposalUpdated{Proposal: merged}, []string{"auth", "proposals"}, &pv.Resource, contract.SensMetadata)
		return nil
	})
	return merged, err
}

func (s *Service) CloseProposal(ctx context.Context, id string) (contract.ProposalView, error) {
	var closedView contract.ProposalView
	err := s.work.Change(ctx, func(c *work.Change) error {
		row := c.Tx().QueryRowContext(ctx, `SELECT `+selectProposalCols+` FROM agent_proposals WHERE id = ? OR CAST(number AS TEXT) = ?`, id, id)
		pv, _, _, err := scanProposalRow(row)
		if errors.Is(err, sql.ErrNoRows) {
			return diag.NewFault(contract.ErrNotFound, fmt.Sprintf("proposal %s not found", id), map[string]any{"id": id})
		}
		if err != nil {
			return err
		}
		if pv.Status != contract.ProposalOpen {
			return diag.NewFault(contract.ErrConflict, fmt.Sprintf("proposal #%d is %s, not open", pv.Number, pv.Status), map[string]any{"status": string(pv.Status)})
		}
		now := time.Now().UTC()
		if _, err := c.Tx().ExecContext(ctx, `
			UPDATE agent_proposals SET status = ?, resolved_at = ? WHERE id = ?`,
			string(contract.ProposalClosed), formatTS(now), pv.ID); err != nil {
			return err
		}
		pv.Status = contract.ProposalClosed
		pv.CanRevert = false
		pv.ResolvedAt = &now
		closedView = pv
		c.Emit(contract.EventProposalUpdated{Proposal: closedView}, []string{"auth", "proposals"}, &pv.Resource, contract.SensMetadata)
		return nil
	})
	return closedView, err
}

func (s *Service) RevertProposal(ctx context.Context, id string) (contract.ProposalView, error) {
	var (
		pv       contract.ProposalView
		snapJSON string
		reverted int
	)
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var qerr error
		pv, snapJSON, reverted, qerr = s.queryProposal(ctx, q, id)
		return qerr
	})
	if err != nil {
		return contract.ProposalView{}, err
	}
	if pv.Status != contract.ProposalMerged || snapJSON == "" || reverted != 0 {
		return contract.ProposalView{}, diag.NewFault(contract.ErrConflict, fmt.Sprintf("proposal #%d cannot be reverted", pv.Number), map[string]any{"id": pv.ID})
	}
	snap, ok := s.getSnapshotter(pv.Resource.Kind)
	if !ok {
		return contract.ProposalView{}, diag.NewFault(contract.ErrConflict, fmt.Sprintf("no snapshotter registered for %s", pv.Resource.Kind), nil)
	}
	if err := snap.Restore(ctx, pv.Resource.ID, json.RawMessage(snapJSON)); err != nil {
		return contract.ProposalView{}, err
	}

	var updated contract.ProposalView
	err = s.work.Change(ctx, func(c *work.Change) error {
		if _, err := c.Tx().ExecContext(ctx, `UPDATE agent_proposals SET reverted = 1 WHERE id = ?`, pv.ID); err != nil {
			return err
		}
		pv.CanRevert = false
		updated = pv
		c.Emit(contract.EventProposalUpdated{Proposal: updated}, []string{"auth", "proposals"}, &pv.Resource, contract.SensMetadata)
		c.Emit(contract.EventResourceChanged{Resource: pv.Resource, Action: "updated"}, []string{string(pv.Resource.Kind)}, &pv.Resource, contract.SensMetadata)
		return nil
	})
	return updated, err
}
