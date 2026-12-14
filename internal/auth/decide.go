package auth

import (
	"context"
	"fmt"
	"time"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/work"
)

type reqKind uint8

const (
	reqPublic reqKind = iota
	reqMetadata
	reqArea
	reqOwnerOnly
)

type Requirement struct {
	kind  reqKind
	area  contract.PermissionArea
	level contract.PermissionLevel
}

func Public() Requirement {
	return Requirement{kind: reqPublic}
}

func Metadata() Requirement {
	return Requirement{kind: reqMetadata}
}

func Area(area contract.PermissionArea, level contract.PermissionLevel) Requirement {
	return Requirement{kind: reqArea, area: area, level: level}
}

func OwnerOnly() Requirement {
	return Requirement{kind: reqOwnerOnly}
}

func (r Requirement) Describe() string {
	switch r.kind {
	case reqPublic:
		return "public"
	case reqMetadata:
		return "metadata"
	case reqOwnerOnly:
		return "owner"
	case reqArea:
		return fmt.Sprintf("%s:%s", r.area, r.level)
	default:
		return "unknown"
	}
}

type WriteMode uint8

const (
	WriteDirect WriteMode = iota
	WriteProposal
)

type Access struct {
	isOwner   bool
	callerID  string
	images    contract.ImageLevel
	writeMode WriteMode
}

func (a Access) Images() contract.ImageLevel {
	return a.images
}

func (a Access) WriteMode() WriteMode {
	return a.writeMode
}

func (a Access) IsOwner() bool {
	return a.isOwner
}

func (a Access) CallerID() string {
	return a.callerID
}

type opCtxKey struct{}
type skipAuditCtxKey struct{}

func WithOp(ctx context.Context, op string) context.Context {
	return context.WithValue(ctx, opCtxKey{}, op)
}

func OpFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	if op, ok := ctx.Value(opCtxKey{}).(string); ok {
		return op
	}
	return ""
}

func WithSkipAudit(ctx context.Context) context.Context {
	return context.WithValue(ctx, skipAuditCtxKey{}, true)
}

func shouldSkipAudit(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	v, _ := ctx.Value(skipAuditCtxKey{}).(bool)
	return v
}

func isProposableArea(area contract.PermissionArea) bool {
	switch area {
	case contract.AreaStudio, contract.AreaAssets, contract.AreaLora:
		return true
	default:
		return false
	}
}

func hasSelectedResource(list []contract.ResourceRef, target contract.ResourceRef) bool {
	for _, item := range list {
		if item.Kind == target.Kind && item.ID == target.ID {
			return true
		}
	}
	return false
}

func (s *Service) Authorize(ctx context.Context, caller Caller, req Requirement, res *contract.ResourceRef, via string) (Access, error) {
	if via == "" {
		via = "cli"
	}
	op := OpFromContext(ctx)
	if op == "" {
		op = req.Describe()
	}
	skipAudit := shouldSkipAudit(ctx)

	switch caller.Kind() {
	case "owner":
		return Access{
			isOwner:   true,
			callerID:  "owner",
			images:    contract.ImgAllImages,
			writeMode: WriteDirect,
		}, nil

	case "anonymous":
		if req.kind == reqPublic {
			return Access{
				isOwner:   false,
				callerID:  "anonymous",
				images:    contract.ImgNone,
				writeMode: WriteDirect,
			}, nil
		}
		return Access{}, diag.WithSuggestion(
			diag.NewFault(contract.ErrUnauthorized, "authentication required", nil),
			"", `run "workbench auth login" to authenticate`, false,
		)

	case "token":
		tok := caller.Token()
		if tok == nil {
			return Access{}, diag.NewFault(contract.ErrUnauthorized, "missing token identity", nil)
		}
		if tok.RevokedAt != nil || !time.Now().UTC().Before(tok.ExpiresAt) {
			if !skipAudit {
				_ = s.recordTokenAudit(ctx, tok.ID, via, op, res, contract.DecisionDeny, false)
			}
			return Access{}, diag.WithSuggestion(
				diag.NewFault(contract.ErrUnauthorized, "token is revoked or expired", nil),
				"", `run "workbench auth login" to obtain a valid token`, false,
			)
		}

		if tok.OwnerLevel {
			if !skipAudit {
				_ = s.recordTokenAudit(ctx, tok.ID, via, op, res, contract.DecisionAllow, true)
			}
			return Access{
				isOwner:   true,
				callerID:  tok.ID,
				images:    contract.ImgAllImages,
				writeMode: WriteDirect,
			}, nil
		}

		switch req.kind {
		case reqPublic, reqMetadata:
			if !skipAudit {
				_ = s.recordTokenAudit(ctx, tok.ID, via, op, res, contract.DecisionAllow, true)
			}
			return Access{
				isOwner:   false,
				callerID:  tok.ID,
				images:    tok.Images,
				writeMode: WriteDirect,
			}, nil

		case reqOwnerOnly:
			if !skipAudit {
				_ = s.recordTokenAudit(ctx, tok.ID, via, op, res, contract.DecisionDeny, true)
			}
			return Access{}, diag.WithSuggestion(
				diag.NewFault(contract.ErrGrantRequired, "owner-level permission required", nil),
				"owner", `workbench auth login --owner`, false,
			)

		case reqArea:
			have := tok.Permissions[req.area]
			if have.Rank() < req.level.Rank() {
				if !skipAudit {
					_ = s.recordTokenAudit(ctx, tok.ID, via, op, res, contract.DecisionDeny, true)
				}
				missing := fmt.Sprintf("%s:%s", req.area, req.level)
				hint := fmt.Sprintf("workbench auth refresh --permission %s", missing)
				return Access{}, diag.WithSuggestion(
					diag.NewFault(contract.ErrGrantRequired, fmt.Sprintf("missing permission %s", missing), map[string]any{
						"area":     string(req.area),
						"required": string(req.level),
						"current":  string(have),
					}),
					missing, hint, false,
				)
			}

			if res != nil {
				switch tok.Scope {
				case contract.ScopeMetadataOnly:
					if req.level == contract.PermWrite {
						if !skipAudit {
							_ = s.recordTokenAudit(ctx, tok.ID, via, op, res, contract.DecisionDeny, true)
						}
						missing := fmt.Sprintf("resource:%s:%s", res.Kind, res.ID)
						hint := fmt.Sprintf("share resource %s:%s via \"workbench token resource add\" or refresh scope", res.Kind, res.ID)
						return Access{}, diag.WithSuggestion(
							diag.NewFault(contract.ErrGrantRequired, "token has metadataOnly scope and cannot mutate resource", nil),
							missing, hint, false,
						)
					}
				case contract.ScopeSelected:
					if !hasSelectedResource(tok.Resources, *res) {
						if !skipAudit {
							_ = s.recordTokenAudit(ctx, tok.ID, via, op, res, contract.DecisionDeny, true)
						}
						missing := fmt.Sprintf("resource:%s:%s", res.Kind, res.ID)
						hint := fmt.Sprintf("share resource %s:%s with token %s via \"workbench token resource add\"", res.Kind, res.ID, tok.ID)
						return Access{}, diag.WithSuggestion(
							diag.NewFault(contract.ErrGrantRequired, fmt.Sprintf("resource %s:%s is not shared with this token", res.Kind, res.ID), map[string]any{
								"kind": string(res.Kind),
								"id":   res.ID,
							}),
							missing, hint, false,
						)
					}
				case contract.ScopeAll:
				}
			}

			wm := WriteDirect
			if req.level == contract.PermWrite && isProposableArea(req.area) {
				wm = WriteProposal
			}
			if !skipAudit {
				_ = s.recordTokenAudit(ctx, tok.ID, via, op, res, contract.DecisionAllow, true)
			}
			return Access{
				isOwner:   false,
				callerID:  tok.ID,
				images:    tok.Images,
				writeMode: wm,
			}, nil
		}
	}

	return Access{}, diag.NewFault(contract.ErrUnauthorized, "unrecognized caller", nil)
}

func (s *Service) recordTokenAudit(ctx context.Context, tokenID, via, op string, res *contract.ResourceRef, dec contract.AuditDecision, touchLastUsed bool) error {
	now := formatTS(time.Now().UTC())
	traceID := diag.TraceFrom(ctx).ID
	var rk, rid any
	if res != nil {
		rk = string(res.Kind)
		rid = res.ID
	}
	return s.work.Change(ctx, func(c *work.Change) error {
		if touchLastUsed {
			if _, err := c.Tx().ExecContext(ctx, `UPDATE agent_tokens SET last_used_at = ? WHERE id = ?`, now, tokenID); err != nil {
				return err
			}
		}
		_, err := c.Tx().ExecContext(ctx, `
			INSERT INTO agent_audit_log (
				token_id, via, op, resource_kind, resource_id, decision, trace_id, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			tokenID, via, op, rk, rid, string(dec), traceID, now,
		)
		return err
	})
}
