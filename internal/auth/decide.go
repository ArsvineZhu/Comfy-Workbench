package auth

import (
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/work"
	"context"
	"fmt"
	"slices"
	"time"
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

func Public() Requirement    { return Requirement{kind: reqPublic} }
func Metadata() Requirement  { return Requirement{kind: reqMetadata} }
func OwnerOnly() Requirement { return Requirement{kind: reqOwnerOnly} }
func Area(area contract.PermissionArea, level contract.PermissionLevel) Requirement {
	return Requirement{kind: reqArea, area: area, level: level}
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

func (a Access) Images() contract.ImageLevel { return a.images }
func (a Access) WriteMode() WriteMode        { return a.writeMode }
func (a Access) IsOwner() bool               { return a.isOwner }
func (a Access) CallerID() string            { return a.callerID }

type opCtxKey struct{}
type skipAuditCtxKey struct{}
type skipAllowAuditCtxKey struct{}

func WithOp(ctx context.Context, op string) context.Context {
	return context.WithValue(ctx, opCtxKey{}, op)
}
func WithSkipAudit(ctx context.Context) context.Context {
	return context.WithValue(ctx, skipAuditCtxKey{}, true)
}
func WithSkipAllowAudit(ctx context.Context) context.Context {
	return context.WithValue(ctx, skipAllowAuditCtxKey{}, true)
}
func OpFromContext(ctx context.Context) string {
	if ctx != nil {
		if op, ok := ctx.Value(opCtxKey{}).(string); ok {
			return op
		}
	}
	return ""
}
func shouldSkipAudit(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	v, _ := ctx.Value(skipAuditCtxKey{}).(bool)
	return v
}
func unauthErr(msg, hint string) error {
	return diag.WithSuggestion(diag.NewFault(contract.ErrUnauthorized, msg, nil), "", hint, false)
}
func grantErr(msg, missing, hint string, params map[string]any) error {
	return diag.WithSuggestion(diag.NewFault(contract.ErrGrantRequired, msg, params), missing, hint, false)
}
func (s *Service) Authorize(ctx context.Context, caller Caller, req Requirement, res *contract.ResourceRef, via string) (Access, error) {
	via, op, skipAudit := cmp.Or(via, "cli"), cmp.Or(OpFromContext(ctx), req.Describe()), shouldSkipAudit(ctx)
	switch caller.Kind() {
	case "owner":
		return Access{isOwner: true, callerID: "owner", images: contract.ImgAllImages, writeMode: WriteDirect}, nil
	case "anonymous":
		if req.kind == reqPublic {
			return Access{callerID: "anonymous", images: contract.ImgNone, writeMode: WriteDirect}, nil
		}
		return Access{}, unauthErr("authentication required", `run "workbench auth login" to authenticate`)
	case "token":
		snapTok := caller.Token()
		if snapTok == nil {
			return Access{}, diag.NewFault(contract.ErrUnauthorized, "missing token identity", nil)
		}
		tok, ok := s.loadLiveCallerToken(ctx, caller)
		if !ok || tok.RevokedAt != nil || !time.Now().UTC().Before(tok.ExpiresAt) {
			if !skipAudit && snapTok.ID != "" {
				_ = s.recordTokenAudit(ctx, snapTok.ID, via, op, res, contract.DecisionDeny, false)
			}
			return Access{}, unauthErr("token is revoked or expired", `run "workbench auth login" to obtain a valid token`)
		}
		skipAllow, _ := ctx.Value(skipAllowAuditCtxKey{}).(bool)
		audit := func(dec contract.AuditDecision) {
			if !skipAudit && (!skipAllow || dec != contract.DecisionAllow) {
				_ = s.recordTokenAudit(ctx, tok.ID, via, op, res, dec, true)
			}
		}
		if tok.OwnerLevel {
			audit(contract.DecisionAllow)
			return Access{isOwner: true, callerID: tok.ID, images: contract.ImgAllImages, writeMode: WriteDirect}, nil
		}
		switch req.kind {
		case reqPublic, reqMetadata:
			audit(contract.DecisionAllow)
			return Access{callerID: tok.ID, images: tok.Images, writeMode: WriteDirect}, nil
		case reqOwnerOnly:
			audit(contract.DecisionDeny)
			return Access{}, grantErr("owner-level permission required", "owner", `workbench auth login --owner`, nil)
		case reqArea:
			have := tok.Permissions[req.area]
			if have.Rank() < req.level.Rank() {
				audit(contract.DecisionDeny)
				missing := fmt.Sprintf("%s:%s", req.area, req.level)
				return Access{}, grantErr(fmt.Sprintf("missing permission %s", missing), missing, fmt.Sprintf("workbench auth refresh --permission %s", missing), map[string]any{"area": string(req.area), "required": string(req.level), "current": string(have)})
			}
			if res != nil {
				missing := fmt.Sprintf("resource:%s:%s", res.Kind, res.ID)
				if tok.Scope == contract.ScopeMetadataOnly && req.level == contract.PermWrite {
					audit(contract.DecisionDeny)
					return Access{}, grantErr("token has metadataOnly scope and cannot mutate resource", missing, fmt.Sprintf("share resource %s:%s via \"workbench token resource add\" or refresh scope", res.Kind, res.ID), nil)
				}
				if tok.Scope == contract.ScopeSelected && !slices.Contains(tok.Resources, *res) {
					audit(contract.DecisionDeny)
					return Access{}, grantErr(fmt.Sprintf("resource %s:%s is not shared with this token", res.Kind, res.ID), missing, fmt.Sprintf("share resource %s:%s with token %s via \"workbench token resource add\"", res.Kind, res.ID, tok.ID), map[string]any{"kind": string(res.Kind), "id": res.ID})
				}
			}
			wm := WriteDirect
			if req.level == contract.PermWrite && (req.area == contract.AreaStudio || req.area == contract.AreaAssets || req.area == contract.AreaLora) {
				wm = WriteProposal
			}
			audit(contract.DecisionAllow)
			return Access{callerID: tok.ID, images: tok.Images, writeMode: wm}, nil
		}
	}
	return Access{}, diag.NewFault(contract.ErrUnauthorized, "unrecognized caller", nil)
}
func (s *Service) recordTokenAudit(ctx context.Context, tokenID, via, op string, res *contract.ResourceRef, dec contract.AuditDecision, touchLastUsed bool) error {
	if s.work == nil {
		return nil
	}
	now, traceID := formatTS(time.Now().UTC()), diag.TraceFrom(ctx).ID
	var rk, rid any
	if res != nil {
		rk, rid = string(res.Kind), res.ID
	}
	return s.work.Change(ctx, func(c *work.Change) error {
		if touchLastUsed {
			if _, err := c.Tx().ExecContext(ctx, `UPDATE agent_tokens SET last_used_at = ? WHERE id = ?`, now, tokenID); err != nil {
				return err
			}
		}
		_, err := c.Tx().ExecContext(ctx, `INSERT INTO agent_audit_log (token_id, via, op, resource_kind, resource_id, decision, trace_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, tokenID, via, op, rk, rid, string(dec), traceID, now)
		return err
	})
}
