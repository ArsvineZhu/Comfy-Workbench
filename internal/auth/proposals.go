package auth

import (
	"bytes"
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"time"
)

type Snapshotter interface {
	Revision(ctx context.Context, id string) (string, error)
	Snapshot(ctx context.Context, id string) (json.RawMessage, error)
	Restore(ctx context.Context, id string, snapshot json.RawMessage) error
}

func (s *Service) RegisterSnapshotter(kind contract.ResourceKind, snap Snapshotter) {
	s.snapMu.Lock()
	s.snapshotters[kind] = snap
	s.snapMu.Unlock()
}

func (s *Service) getSnapshotter(kind contract.ResourceKind) (Snapshotter, bool) {
	s.snapMu.RLock()
	sn, ok := s.snapshotters[kind]
	s.snapMu.RUnlock()
	return sn, ok
}

type OpenProposalReq struct {
	TokenID, TokenName, Op       string
	Input                        json.RawMessage
	Resource                     contract.ResourceRef
	BaseRevision, Title, Summary string
}

func validateProposalInputJSON(raw json.RawMessage) (string, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return "{}", nil
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	var parsed, trailing any
	if err := dec.Decode(&parsed); err != nil {
		return "", diag.Wrap(err, contract.ErrValidation, "invalid proposal input JSON", nil)
	}
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return "", diag.NewFault(contract.ErrValidation, "trailing tokens in proposal input JSON", nil)
	}
	if _, ok := parsed.(map[string]any); !ok {
		return "", diag.NewFault(contract.ErrValidation, "proposal input must be a JSON object", nil)
	}
	return string(trimmed), nil
}

func emitProposal(c *work.Change, pv contract.ProposalView) {
	c.Emit(contract.EventProposalUpdated{Proposal: pv}, []string{"auth", "proposals"}, &pv.Resource, contract.SensMetadata)
}

func (s *Service) OpenProposal(ctx context.Context, req OpenProposalReq) (contract.ProposalView, error) {
	if req.Resource.Kind == "" || req.Resource.ID == "" {
		return contract.ProposalView{}, diag.NewFault(contract.ErrValidation, "proposal requires a target resource", nil)
	}
	inputStr, err := validateProposalInputJSON(req.Input)
	if err != nil {
		return contract.ProposalView{}, err
	}
	baseRev := req.BaseRevision
	if baseRev == "" {
		if snap, ok := s.getSnapshotter(req.Resource.Kind); ok {
			if baseRev, err = snap.Revision(ctx, req.Resource.ID); err != nil {
				return contract.ProposalView{}, err
			}
		} else {
			baseRev = "0"
		}
	}
	title := cmp.Or(strings.TrimSpace(req.Title), fmt.Sprintf("%s on %s/%s", req.Op, req.Resource.Kind, req.Resource.ID))
	summary := cmp.Or(strings.TrimSpace(req.Summary), title)
	propID := newID("prp")
	now := time.Now().UTC()
	var created contract.ProposalView
	return created, s.work.Change(ctx, func(c *work.Change) error {
		var nextNum int64
		if err := c.Tx().QueryRowContext(ctx, `SELECT COALESCE(MAX(number), 0) + 1 FROM agent_proposals`).Scan(&nextNum); err != nil {
			return err
		}
		if _, err := c.Tx().ExecContext(ctx, `INSERT INTO agent_proposals (id, number, token_id, token_name, op, input_json, resource_kind, resource_id, base_revision, title, summary, status, reverted, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
			propID, nextNum, req.TokenID, req.TokenName, req.Op, inputStr, string(req.Resource.Kind), req.Resource.ID, baseRev, title, summary, string(contract.ProposalOpen), formatTS(now)); err != nil {
			return err
		}
		created = contract.ProposalView{ID: propID, Number: nextNum, TokenID: req.TokenID, TokenName: req.TokenName, Op: req.Op, InputJSON: inputStr, Resource: req.Resource, BaseRevision: baseRev, Title: title, Summary: summary, Status: contract.ProposalOpen, CreatedAt: now}
		emitProposal(c, created)
		return nil
	})
}

const selectProposalCols = `id, number, token_id, token_name, op, input_json, resource_kind, resource_id, base_revision, title, summary, status, snapshot_json, reverted, created_at, resolved_at`

func scanProposalRow(scanner interface{ Scan(dest ...any) error }) (contract.ProposalView, string, int, error) {
	var (
		pv                        contract.ProposalView
		rk, statusStr, createdStr string
		snapStr, resolvedStr      sql.NullString
		reverted                  int
	)
	if err := scanner.Scan(&pv.ID, &pv.Number, &pv.TokenID, &pv.TokenName, &pv.Op, &pv.InputJSON, &rk, &pv.Resource.ID, &pv.BaseRevision, &pv.Title, &pv.Summary, &statusStr, &snapStr, &reverted, &createdStr, &resolvedStr); err != nil {
		return contract.ProposalView{}, "", 0, err
	}
	pv.Resource.Kind, pv.Status, pv.CreatedAt = contract.ResourceKind(rk), contract.ProposalStatus(statusStr), parseTS(createdStr)
	if resolvedStr.Valid && resolvedStr.String != "" {
		ts := parseTS(resolvedStr.String)
		pv.ResolvedAt = &ts
	}
	pv.CanRevert = pv.Status == contract.ProposalMerged && snapStr.Valid && snapStr.String != "" && reverted == 0
	return pv, snapStr.String, reverted, nil
}

func queryProposalQ(ctx context.Context, q store.Querier, idOrNumber string) (contract.ProposalView, string, int, error) {
	pv, snap, rev, err := scanProposalRow(q.QueryRowContext(ctx, `SELECT `+selectProposalCols+` FROM agent_proposals WHERE id = ? OR CAST(number AS TEXT) = ?`, idOrNumber, idOrNumber))
	if errors.Is(err, sql.ErrNoRows) {
		return contract.ProposalView{}, "", 0, diag.NewFault(contract.ErrNotFound, fmt.Sprintf("proposal %s not found", idOrNumber), map[string]any{"id": idOrNumber})
	}
	return pv, snap, rev, err
}

func (s *Service) ActiveCounts(ctx context.Context) (int, int) {
	var openProps, pendingLogins int
	_ = s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		return q.QueryRowContext(ctx, `SELECT COUNT(*) FROM agent_proposals WHERE status = ?`, string(contract.ProposalOpen)).Scan(&openProps)
	})
	now := time.Now().UTC()
	s.loginMu.Lock()
	for _, entry := range s.logins {
		if entry.state == contract.LoginPending && now.Before(entry.req.ExpiresAt) {
			pendingLogins++
		}
	}
	s.loginMu.Unlock()
	return openProps, pendingLogins
}

func (s *Service) ViewProposal(ctx context.Context, id string) (contract.ProposalView, error) {
	var out contract.ProposalView
	return out, s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var err error
		out, _, _, err = queryProposalQ(ctx, q, id)
		return err
	})
}

func (s *Service) ListProposals(ctx context.Context, statusFilter *contract.ProposalStatus, limit int) ([]contract.ProposalView, error) {
	maxBatch := 100
	if s.cfg != nil && s.cfg.Tuning().Auth.Proposals.MaxBatch > 0 {
		maxBatch = s.cfg.Tuning().Auth.Proposals.MaxBatch
	}
	if limit <= 0 || limit > maxBatch {
		limit = maxBatch
	}
	out := make([]contract.ProposalView, 0)
	return out, s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		query := `SELECT ` + selectProposalCols + ` FROM agent_proposals ORDER BY number DESC LIMIT ?`
		args := []any{limit}
		if statusFilter != nil && *statusFilter != "" {
			query = `SELECT ` + selectProposalCols + ` FROM agent_proposals WHERE status = ? ORDER BY number DESC LIMIT ?`
			args = []any{string(*statusFilter), limit}
		}
		rows, err := q.QueryContext(ctx, query, args...)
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
}

func (s *Service) DiffProposal(ctx context.Context, id string) (contract.ProposalDiff, error) {
	pv, err := s.ViewProposal(ctx, id)
	if err != nil {
		return contract.ProposalDiff{}, err
	}
	curRev := pv.BaseRevision
	var beforeMap, afterMap map[string]any
	if snap, ok := s.getSnapshotter(pv.Resource.Kind); ok {
		if r, err := snap.Revision(ctx, pv.Resource.ID); err == nil {
			curRev = r
		}
		if rawSnap, err := snap.Snapshot(ctx, pv.Resource.ID); err == nil && len(rawSnap) > 0 {
			_ = json.Unmarshal(rawSnap, &beforeMap)
		}
	}
	_ = json.Unmarshal([]byte(pv.InputJSON), &afterMap)
	keys := make([]string, 0, len(afterMap))
	for k := range afterMap {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	entries := make([]contract.ProposalDiffEntry, 0, len(keys))
	for _, k := range keys {
		afterVal := stringifyJSONValue(afterMap[k])
		beforeVal := ""
		if bv, exists := beforeMap[k]; exists {
			beforeVal = stringifyJSONValue(bv)
		}
		if beforeVal != afterVal {
			entries = append(entries, contract.ProposalDiffEntry{Field: k, Before: beforeVal, After: afterVal})
		}
	}
	return contract.ProposalDiff{Summary: pv.Summary, BaseRevision: pv.BaseRevision, CurrentRevision: curRev, HasConflict: curRev != pv.BaseRevision, Entries: entries}, nil
}

func stringifyJSONValue(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	if b, err := json.Marshal(v); err == nil {
		return string(b)
	}
	return fmt.Sprint(v)
}

func (s *Service) MergeProposal(ctx context.Context, id string) (contract.ProposalView, error) {
	s.proposalMu.Lock()
	defer s.proposalMu.Unlock()
	pv, err := s.ViewProposal(ctx, id)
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
			return contract.ProposalView{}, diag.NewFault(contract.ErrConflict, fmt.Sprintf("proposal #%d conflicts: base revision %s != current revision %s", pv.Number, pv.BaseRevision, curRev), map[string]any{"baseRevision": pv.BaseRevision, "currentRevision": curRev})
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
	return merged, s.work.Change(ctx, func(c *work.Change) error {
		res, err := c.Tx().ExecContext(ctx, `UPDATE agent_proposals SET status = ?, snapshot_json = ?, resolved_at = ? WHERE id = ? AND status = ?`, string(contract.ProposalMerged), snapStr, formatTS(now), pv.ID, string(contract.ProposalOpen))
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return diag.NewFault(contract.ErrConflict, "proposal was concurrently modified", nil)
		}
		pv.Status = contract.ProposalMerged
		pv.CanRevert = snapStr.Valid && snapStr.String != ""
		pv.ResolvedAt = &now
		merged = pv
		emitProposal(c, merged)
		return nil
	})
}

func (s *Service) CloseProposal(ctx context.Context, id string) (contract.ProposalView, error) {
	s.proposalMu.Lock()
	defer s.proposalMu.Unlock()
	var closedView contract.ProposalView
	return closedView, s.work.Change(ctx, func(c *work.Change) error {
		pv, _, _, err := queryProposalQ(ctx, c.Tx(), id)
		if err != nil {
			return err
		}
		if pv.Status != contract.ProposalOpen {
			return diag.NewFault(contract.ErrConflict, fmt.Sprintf("proposal #%d is %s, not open", pv.Number, pv.Status), map[string]any{"status": string(pv.Status)})
		}
		now := time.Now().UTC()
		if _, err := c.Tx().ExecContext(ctx, `UPDATE agent_proposals SET status = ?, resolved_at = ? WHERE id = ?`, string(contract.ProposalClosed), formatTS(now), pv.ID); err != nil {
			return err
		}
		pv.Status = contract.ProposalClosed
		pv.CanRevert = false
		pv.ResolvedAt = &now
		closedView = pv
		emitProposal(c, closedView)
		return nil
	})
}

func (s *Service) RevertProposal(ctx context.Context, id string) (contract.ProposalView, error) {
	s.proposalMu.Lock()
	defer s.proposalMu.Unlock()
	var pv contract.ProposalView
	var snapJSON string
	var reverted int
	if err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var qerr error
		pv, snapJSON, reverted, qerr = queryProposalQ(ctx, q, id)
		return qerr
	}); err != nil {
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
	return updated, s.work.Change(ctx, func(c *work.Change) error {
		res, err := c.Tx().ExecContext(ctx, `UPDATE agent_proposals SET reverted = 1 WHERE id = ? AND status = ? AND reverted = 0`, pv.ID, string(contract.ProposalMerged))
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return diag.NewFault(contract.ErrConflict, "proposal was concurrently reverted", nil)
		}
		pv.CanRevert = false
		updated = pv
		emitProposal(c, updated)
		c.Emit(contract.EventResourceChanged{Resource: pv.Resource, Action: "updated"}, []string{string(pv.Resource.Kind)}, &pv.Resource, contract.SensMetadata)
		return nil
	})
}
