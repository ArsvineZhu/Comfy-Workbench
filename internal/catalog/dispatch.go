package catalog

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/work"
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

func (c *Catalog) Dispatch(ctx context.Context, caller auth.Caller, via, op string, rawInput json.RawMessage) (json.RawMessage, error) {
	tr := diag.TraceFrom(ctx)
	ctx = diag.WithTrace(ctx, tr)
	ctx = auth.WithOp(ctx, op)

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
		access, err = c.auth.Authorize(ctx, caller, entry.desc.Req, resRef, via)
		if err != nil {
			return c.fail(ctx, op, err)
		}
	}

	// Proposal interception for non-owner token mutations on proposable studio/assets/lora operations.
	if access.WriteMode() == auth.WriteProposal && entry.desc.Proposable != nil && c.auth != nil {
		if resRef == nil {
			return c.fail(ctx, op, diag.NewFault(contract.ErrValidation, "proposable operation missing target resource", map[string]any{"op": op}))
		}
		normInput, err := json.Marshal(decoded)
		if err != nil {
			return c.fail(ctx, op, err)
		}
		var title, summary string
		if entry.desc.Proposable.Title != nil {
			title = entry.desc.Proposable.Title(decoded)
		}
		if entry.desc.Proposable.Summary != nil {
			summary = entry.desc.Proposable.Summary(decoded)
		}
		tokID := access.CallerID()
		tokName := ""
		if caller.Token() != nil {
			tokName = caller.Token().Name
		}
		prop, err := c.auth.OpenProposal(ctx, auth.OpenProposalReq{
			TokenID:   tokID,
			TokenName: tokName,
			Op:        op,
			Input:     normInput,
			Resource:  *resRef,
			Title:     title,
			Summary:   summary,
		})
		if err != nil {
			return c.fail(ctx, op, err)
		}
		res := contract.ProposalInterceptResult{
			Proposal: &contract.ProposalNumberRef{
				ID:     prop.ID,
				Number: prop.Number,
			},
		}
		outBytes, err := json.Marshal(res)
		if err != nil {
			return c.fail(ctx, op, err)
		}
		return outBytes, nil
	}

	// Protected job interception when d.Risk == RiskProtected && !access.IsOwner().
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
			payload = protectedCallPayload{
				Op:    op,
				Input: normInput,
			}
		}
		jobID, err := c.work.Enqueue(ctx, nil, work.EnqueueReq{
			Kind:            jobKind,
			Label:           op,
			CallerID:        access.CallerID(),
			Payload:         payload,
			Resource:        resRef,
			RequireApproval: true,
		})
		if err != nil {
			return c.fail(ctx, op, err)
		}
		jv, err := c.work.View(ctx, jobID)
		if err != nil {
			return c.fail(ctx, op, err)
		}
		outBytes, err := json.Marshal(jv)
		if err != nil {
			return c.fail(ctx, op, err)
		}
		return outBytes, nil
	}

	callCtx := &CallCtx{
		Caller: caller,
		Access: access,
		Via:    via,
		Trace:  tr,
		Work:   c.work,
		Auth:   c.auth,
		Config: c.cfg,
		Stream: c.stream,
	}

	out, err := entry.invoke(ctx, callCtx, decoded)
	if err != nil {
		return c.fail(ctx, op, err)
	}
	outBytes, err := json.Marshal(out)
	if err != nil {
		return c.fail(ctx, op, err)
	}
	return outBytes, nil
}
