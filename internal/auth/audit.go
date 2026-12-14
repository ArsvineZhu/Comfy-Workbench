package auth

import (
	"context"
	"database/sql"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/store"
)

func (s *Service) RecordRedaction(ctx context.Context, caller Caller, via, op string, res *contract.ResourceRef) {
	if caller.Kind() != "token" || caller.Token() == nil {
		return
	}
	_ = s.recordTokenAudit(ctx, caller.Token().ID, via, op, res, contract.DecisionRedacted, false)
}

func (s *Service) ListAudit(ctx context.Context, tokenID string, limit int) ([]contract.AuditEntry, error) {
	if limit <= 0 || limit > 1000 {
		limit = 100
	}
	var out []contract.AuditEntry
	err := s.db.Read(ctx, func(ctx context.Context, q store.Querier) error {
		var (
			rows *sql.Rows
			err  error
		)
		if tokenID != "" {
			rows, err = q.QueryContext(ctx, `
				SELECT id, token_id, via, op, resource_kind, resource_id, decision, trace_id, created_at
				FROM agent_audit_log
				WHERE token_id = ?
				ORDER BY id DESC
				LIMIT ?`, tokenID, limit)
		} else {
			rows, err = q.QueryContext(ctx, `
				SELECT id, token_id, via, op, resource_kind, resource_id, decision, trace_id, created_at
				FROM agent_audit_log
				ORDER BY id DESC
				LIMIT ?`, limit)
		}
		if err != nil {
			return err
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var e contract.AuditEntry
			var rk, rid sql.NullString
			var decStr, createdStr string
			if err := rows.Scan(&e.ID, &e.TokenID, &e.Via, &e.Op, &rk, &rid, &decStr, &e.TraceID, &createdStr); err != nil {
				return err
			}
			if rk.Valid && rid.Valid {
				e.Resource = &contract.ResourceRef{
					Kind: contract.ResourceKind(rk.String),
					ID:   rid.String,
				}
			}
			e.Decision = contract.AuditDecision(decStr)
			e.CreatedAt = parseTS(createdStr)
			out = append(out, e)
		}
		return rows.Err()
	})
	if out == nil {
		out = []contract.AuditEntry{}
	}
	return out, err
}
