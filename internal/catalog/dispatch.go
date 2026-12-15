package catalog

import (
	"bytes"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/work"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
)

func strictDecodeJSON[T any](raw json.RawMessage) (T, error) {
	var out T
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		trimmed = []byte("{}")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&out); err != nil {
		return out, diag.Wrap(err, contract.ErrValidation, fmt.Sprintf("invalid input json: %v", err), nil)
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		return out, diag.NewFault(contract.ErrValidation, "unexpected trailing json content", nil)
	}
	return out, nil
}

func (c *Catalog) fail(ctx context.Context, op string, err error) (json.RawMessage, error) {
	if c.stream != nil {
		c.stream.LogFailure(ctx, op, err)
	}
	return nil, diag.Project(ctx, err)
}

func (c *Catalog) marshalOrFail(ctx context.Context, op string, v any) (json.RawMessage, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return c.fail(ctx, op, err)
	}
	return b, nil
}

func (c *Catalog) Dispatch(ctx context.Context, caller auth.Caller, via, op string, rawInput json.RawMessage) (json.RawMessage, error) {
	tr := diag.TraceFrom(ctx)
	ctx = auth.WithOp(diag.WithTrace(ctx, tr), op)
	c.mu.RLock()
	entry, ok := c.ops[op]
	c.mu.RUnlock()
	if !ok {
		return c.fail(ctx, op, diag.NewFault(contract.ErrNotFound, fmt.Sprintf("unknown operation %q", op), map[string]any{"op": op}))
	}
	decoded, err := entry.decode(rawInput)
	if err != nil {
		return c.fail(ctx, op, err)
	}
	var resRef *contract.ResourceRef
	if entry.desc.Resource != nil {
		resRef = entry.desc.Resource(decoded)
	}
	var access auth.Access
	if c.auth != nil {
		authCtx := ctx
		if entry.desc.Risk == RiskRead {
			authCtx = auth.WithSkipAllowAudit(ctx)
		}
		if access, err = c.auth.Authorize(authCtx, caller, entry.desc.Req, resRef, via); err != nil {
			return c.fail(ctx, op, err)
		}
	}
	if access.WriteMode() == auth.WriteProposal && entry.desc.Proposable != nil && c.auth != nil {
		if resRef == nil {
			return c.fail(ctx, op, diag.NewFault(contract.ErrValidation, "proposable operation missing target resource", map[string]any{"op": op}))
		}
		normInput, err := json.Marshal(decoded)
		if err != nil {
			return c.fail(ctx, op, err)
		}
		var title, summary, tokName string
		if entry.desc.Proposable.Title != nil {
			title = entry.desc.Proposable.Title(decoded)
		}
		if entry.desc.Proposable.Summary != nil {
			summary = entry.desc.Proposable.Summary(decoded)
		}
		if caller.Token() != nil {
			tokName = caller.Token().Name
		}
		prop, err := c.auth.OpenProposal(ctx, auth.OpenProposalReq{
			TokenID: access.CallerID(), TokenName: tokName, Op: op,
			Input: normInput, Resource: *resRef, Title: title, Summary: summary,
		})
		if err != nil {
			return c.fail(ctx, op, err)
		}
		return c.marshalOrFail(ctx, op, contract.ProposalInterceptResult{Proposal: &contract.ProposalNumberRef{ID: prop.ID, Number: prop.Number}})
	}
	if entry.desc.Risk == RiskProtected && !access.IsOwner() {
		if c.work == nil {
			return c.fail(ctx, op, diag.NewFault(contract.ErrInternal, "job engine unavailable for protected operation", nil))
		}
		normInput, err := json.Marshal(decoded)
		if err != nil {
			return c.fail(ctx, op, err)
		}
		jobKind := entry.desc.JobKind
		payload := decoded
		if jobKind == "" {
			jobKind = "catalog.protected"
			payload = protectedCallPayload{Op: op, Input: normInput}
		}
		jobID, err := c.work.Enqueue(ctx, nil, work.EnqueueReq{
			Kind: jobKind, Label: op, CallerID: access.CallerID(), Payload: payload, Resource: resRef, RequireApproval: true,
		})
		if err != nil {
			return c.fail(ctx, op, err)
		}
		jv, err := c.work.View(ctx, jobID)
		if err != nil {
			return c.fail(ctx, op, err)
		}
		return c.marshalOrFail(ctx, op, jv)
	}
	out, err := entry.invoke(ctx, &CallCtx{
		Caller: caller, Access: access, Via: via, Trace: tr, Work: c.work, Auth: c.auth, Config: c.cfg, Stream: c.stream,
	}, decoded)
	if err != nil {
		return c.fail(ctx, op, err)
	}
	return c.marshalOrFail(ctx, op, out)
}
