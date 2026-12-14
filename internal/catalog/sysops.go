package catalog

import (
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/work"
)

type EmptyInput struct{}

type AckOutput struct {
	OK bool `json:"ok"`
}

type SystemFontsOutput struct {
	Fonts []string `json:"fonts"`
}

type SystemScreenshotOutput struct {
	MimeType string `json:"mimeType"`
	DataB64  string `json:"dataB64"`
}

type DiagRecordInput struct {
	Source  string         `json:"source,omitempty"`
	Level   string         `json:"level,omitempty"`
	Name    string         `json:"name"`
	TraceID string         `json:"traceId,omitempty"`
	SpanID  string         `json:"spanId,omitempty"`
	Fields  map[string]any `json:"fields,omitempty"`
}

type DiagRecordOutput struct {
	Recorded bool   `json:"recorded"`
	TraceID  string `json:"traceId"`
}

type DiagShowInput struct {
	TraceID string `json:"traceId,omitempty"`
}

type ConfigKeyInput struct {
	Key string `json:"key"`
}

type ConfigSetInput struct {
	Key   string `json:"key"`
	Value any    `json:"value"`
}

type LoginStartInput struct {
	ClientName string             `json:"clientName,omitempty"`
	Refresh    bool               `json:"refresh,omitempty"`
	Requested  contract.GrantSpec `json:"requested"`
}

type LoginPollInput struct {
	RequestID string `json:"requestId"`
}

type LoginApproveInput struct {
	RequestID string              `json:"requestId"`
	Override  *contract.GrantSpec `json:"override,omitempty"`
	ExpiresIn string              `json:"expiresIn,omitempty"`
}

type LoginDenyInput struct {
	RequestID string `json:"requestId"`
}

type IDInput struct {
	ID string `json:"id"`
}

type TokenCreateInput struct {
	Name      string             `json:"name"`
	Note      string             `json:"note,omitempty"`
	Grant     contract.GrantSpec `json:"grant"`
	ExpiresIn string             `json:"expiresIn,omitempty"`
}

type TokenEditInput struct {
	ID          string                                                 `json:"id"`
	Name        *string                                                `json:"name,omitempty"`
	Note        *string                                                `json:"note,omitempty"`
	OwnerLevel  *bool                                                  `json:"ownerLevel,omitempty"`
	Scope       *contract.ResourceScope                                `json:"scope,omitempty"`
	Permissions map[contract.PermissionArea]contract.PermissionLevel `json:"permissions,omitempty"`
	Images      *contract.ImageLevel                                   `json:"images,omitempty"`
	ExpiresIn   string                                                 `json:"expiresIn,omitempty"`
}

type TokenRegenerateInput struct {
	ID        string `json:"id"`
	ExpiresIn string `json:"expiresIn,omitempty"`
}

type TokenResourceInput struct {
	TokenID string                `json:"tokenId"`
	Kind    contract.ResourceKind `json:"kind"`
	ID      string                `json:"id"`
}

type ProposalListInput struct {
	Status string `json:"status,omitempty"`
	Limit  int    `json:"limit,omitempty"`
}

type AuditListInput struct {
	TokenID string `json:"tokenId,omitempty"`
	Limit   int    `json:"limit,omitempty"`
}

type JobListInput struct {
	Status string `json:"status,omitempty"`
	Limit  int    `json:"limit,omitempty"`
}

type JobIDInput struct {
	ID contract.JobID `json:"id"`
}

type JobOutputInput struct {
	ID       contract.JobID `json:"id"`
	AfterSeq int64          `json:"afterSeq,omitempty"`
	Limit    int            `json:"limit,omitempty"`
}

type JobRejectInput struct {
	ID     contract.JobID `json:"id"`
	Reason string         `json:"reason,omitempty"`
}

type JobInputSubmit struct {
	ID       contract.JobID `json:"id"`
	PromptID string         `json:"promptId,omitempty"`
	Value    string         `json:"value"`
}

func parseOptionalDuration(s string) (*time.Duration, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil, nil
	}
	d, err := time.ParseDuration(s)
	if err != nil {
		return nil, diag.Wrap(err, contract.ErrValidation, "invalid duration format", map[string]any{"expiresIn": s})
	}
	return &d, nil
}

func (c *Catalog) syncImmediateConfig() {
	if c.cfg == nil {
		return
	}
	tun := c.cfg.Tuning()
	if c.stream != nil {
		c.stream.SetLimits(diag.StreamLimits{
			MaxBytes:  tun.Diag.Stream.MaxBytes,
			KeepFiles: tun.Diag.Stream.KeepFiles,
		})
	}
	if c.work != nil {
		c.work.SetLimits(work.SlotLimits{
			LocalGPU:      tun.Work.Slots.LocalGpu,
			RemoteSession: tun.Work.Slots.RemoteSession,
			LocalCPU:      tun.Work.Slots.LocalCpu,
			Network:       tun.Work.Slots.Network,
		})
	}
}

func (c *Catalog) RegisterSysOps() {
	// 1. status
	Register(c, Descriptor{
		Name:    "status",
		Summary: "Report host health, build, and active queue counts",
		Req:     auth.Public(),
		Risk:    RiskRead,
	}, func(ctx context.Context, x *CallCtx, _ EmptyInput) (contract.HostStatus, error) {
		var running, awaiting, openProps, pendingLogins int
		if x.Work != nil {
			rStatus := contract.JobRunning
			if list, err := x.Work.List(ctx, &rStatus, 500); err == nil {
				running += len(list)
			}
			wStatus := contract.JobWaitingInput
			if list, err := x.Work.List(ctx, &wStatus, 500); err == nil {
				running += len(list)
			}
			aStatus := contract.JobAwaitingApproval
			if list, err := x.Work.List(ctx, &aStatus, 500); err == nil {
				awaiting = len(list)
			}
		}
		if x.Auth != nil {
			pStatus := contract.ProposalOpen
			if list, err := x.Auth.ListProposals(ctx, &pStatus, 500); err == nil {
				openProps = len(list)
			}
			if list, err := x.Auth.ListPendingLogins(ctx); err == nil {
				pendingLogins = len(list)
			}
		}
		c.mu.RLock()
		tgtFn := c.activeTgtFn
		c.mu.RUnlock()
		activeTarget := "local"
		if tgtFn != nil {
			if t := tgtFn(); t != "" {
				activeTarget = t
			}
		}
		dataDir := ""
		if x.Access.IsOwner() || x.Caller.Kind() != "anonymous" {
			dataDir = c.dataDir
		}
		return contract.HostStatus{
			Kind:             contract.HostReady,
			Build:            contract.Build,
			DataDir:          dataDir,
			ActiveTarget:     activeTarget,
			RunningJobs:      running,
			OpenProposals:    openProps,
			PendingApprovals: awaiting,
			PendingLogins:    pendingLogins,
		}, nil
	})

	// 2. system.fonts
	Register(c, Descriptor{
		Name:    "system.fonts",
		Summary: "List available system font files",
		Req:     auth.Metadata(),
		Risk:    RiskRead,
	}, func(_ context.Context, _ *CallCtx, _ EmptyInput) (SystemFontsOutput, error) {
		return SystemFontsOutput{Fonts: discoverSystemFonts()}, nil
	})

	// 3. system.screenshot
	Register(c, Descriptor{
		Name:    "system.screenshot",
		Summary: "Capture a screenshot of the active desktop window",
		Req:     auth.OwnerOnly(),
		Risk:    RiskRead,
	}, func(ctx context.Context, _ *CallCtx, _ EmptyInput) (SystemScreenshotOutput, error) {
		c.mu.RLock()
		fn := c.screenshot
		c.mu.RUnlock()
		if fn == nil {
			return SystemScreenshotOutput{}, diag.NewFault(contract.ErrWorkerUnavailable, "desktop UI window screenshot provider is not attached", nil)
		}
		b64, mimeType, err := fn(ctx)
		if err != nil {
			return SystemScreenshotOutput{}, err
		}
		return SystemScreenshotOutput{MimeType: mimeType, DataB64: b64}, nil
	})

	// 4. diag.record
	Register(c, Descriptor{
		Name:    "diag.record",
		Summary: "Record an external or UI diagnostic event",
		Req:     auth.Public(),
		Risk:    RiskNormal,
	}, func(_ context.Context, x *CallCtx, in DiagRecordInput) (DiagRecordOutput, error) {
		if strings.TrimSpace(in.Name) == "" {
			return DiagRecordOutput{}, diag.NewFault(contract.ErrValidation, "event name is required", nil)
		}
		tid := in.TraceID
		if tid == "" {
			tid = x.Trace.ID
		}
		src := diag.Source(in.Source)
		if src == "" {
			src = diag.SourceUI
		}
		lvl := in.Level
		if lvl == "" {
			lvl = "info"
		}
		if x.Stream != nil {
			x.Stream.RecordExternal(diag.Event{
				At:      time.Now().UTC(),
				TraceID: tid,
				SpanID:  in.SpanID,
				Source:  src,
				Level:   lvl,
				Name:    in.Name,
				Fields:  in.Fields,
			})
		}
		return DiagRecordOutput{Recorded: true, TraceID: tid}, nil
	})

	// 5. diag.show
	Register(c, Descriptor{
		Name:       "diag.show",
		Summary:    "Query diagnostic events by trace ID",
		Req:        auth.Area(contract.AreaSettings, contract.PermRead),
		Risk:       RiskRead,
		Positional: []string{"traceId"},
	}, func(_ context.Context, x *CallCtx, in DiagShowInput) ([]diag.Event, error) {
		if x.Stream == nil {
			return []diag.Event{}, nil
		}
		events, err := x.Stream.Query(strings.TrimSpace(in.TraceID))
		if err != nil {
			return nil, err
		}
		if events == nil {
			events = []diag.Event{}
		}
		return events, nil
	})

	// 6. config.schema
	Register(c, Descriptor{
		Name:    "config.schema",
		Summary: "List typed configuration descriptors",
		Req:     auth.Public(),
		Risk:    RiskRead,
	}, func(_ context.Context, x *CallCtx, _ EmptyInput) ([]contract.ConfigDescriptor, error) {
		if x.Config == nil {
			return []contract.ConfigDescriptor{}, nil
		}
		return x.Config.Descriptors(), nil
	})

	// 7. config.list
	Register(c, Descriptor{
		Name:    "config.list",
		Summary: "List configuration entries with effective values",
		Req:     auth.Metadata(),
		Risk:    RiskRead,
	}, func(_ context.Context, x *CallCtx, _ EmptyInput) ([]contract.ConfigEntryView, error) {
		if x.Config == nil {
			return []contract.ConfigEntryView{}, nil
		}
		return x.Config.List(), nil
	})

	// 8. config.get
	Register(c, Descriptor{
		Name:       "config.get",
		Summary:    "Get a single configuration entry by key",
		Req:        auth.Metadata(),
		Risk:       RiskRead,
		Positional: []string{"key"},
	}, func(_ context.Context, x *CallCtx, in ConfigKeyInput) (contract.ConfigEntryView, error) {
		if strings.TrimSpace(in.Key) == "" {
			return contract.ConfigEntryView{}, diag.NewFault(contract.ErrValidation, "config key is required", nil)
		}
		return x.Config.Get(in.Key)
	})

	// 9. config.set
	Register(c, Descriptor{
		Name:       "config.set",
		Summary:    "Set a configuration value",
		Req:        auth.Area(contract.AreaSettings, contract.PermWrite),
		Risk:       RiskNormal,
		Positional: []string{"key", "value"},
	}, func(ctx context.Context, x *CallCtx, in ConfigSetInput) (contract.SetConfigOutcome, error) {
		if strings.TrimSpace(in.Key) == "" {
			return contract.SetConfigOutcome{}, diag.NewFault(contract.ErrValidation, "config key is required", nil)
		}
		out, err := x.Config.Set(ctx, x.Access.IsOwner(), in.Key, in.Value)
		if err != nil {
			return contract.SetConfigOutcome{}, err
		}
		if out.Effect == contract.EffectImmediate {
			c.syncImmediateConfig()
		}
		return out, nil
	})

	// 10. config.reset
	Register(c, Descriptor{
		Name:       "config.reset",
		Summary:    "Reset a configuration key to its default value",
		Req:        auth.Area(contract.AreaSettings, contract.PermWrite),
		Risk:       RiskNormal,
		Positional: []string{"key"},
	}, func(ctx context.Context, x *CallCtx, in ConfigKeyInput) (contract.SetConfigOutcome, error) {
		if strings.TrimSpace(in.Key) == "" {
			return contract.SetConfigOutcome{}, diag.NewFault(contract.ErrValidation, "config key is required", nil)
		}
		out, err := x.Config.Reset(ctx, x.Access.IsOwner(), in.Key)
		if err != nil {
			return contract.SetConfigOutcome{}, err
		}
		if out.Effect == contract.EffectImmediate {
			c.syncImmediateConfig()
		}
		return out, nil
	})

	// 11. auth.whoami
	Register(c, Descriptor{
		Name:    "auth.whoami",
		Summary: "Inspect current caller identity and effective permissions",
		Req:     auth.Public(),
		Risk:    RiskRead,
	}, func(_ context.Context, x *CallCtx, _ EmptyInput) (contract.CallerView, error) {
		return x.Caller.View(), nil
	})

	// 12. auth.login.start
	Register(c, Descriptor{
		Name:    "auth.login.start",
		Summary: "Initiate a device-code login or permission refresh request",
		Req:     auth.Public(),
		Risk:    RiskNormal,
	}, func(ctx context.Context, x *CallCtx, in LoginStartInput) (contract.LoginStartOutput, error) {
		if in.Refresh {
			return x.Auth.StartRefresh(ctx, x.Caller, in.ClientName, in.Requested)
		}
		return x.Auth.StartLogin(ctx, in.ClientName, in.Requested)
	})

	// 13. auth.login.poll
	Register(c, Descriptor{
		Name:       "auth.login.poll",
		Summary:    "Poll a device-code login request for owner approval",
		Req:        auth.Public(),
		Risk:       RiskNormal,
		Positional: []string{"requestId"},
	}, func(ctx context.Context, x *CallCtx, in LoginPollInput) (contract.LoginPollOutput, error) {
		return x.Auth.PollLogin(ctx, in.RequestID)
	})

	// 14. auth.login.pending
	Register(c, Descriptor{
		Name:    "auth.login.pending",
		Summary: "List pending device-code login requests",
		Req:     auth.OwnerOnly(),
		Risk:    RiskRead,
	}, func(ctx context.Context, x *CallCtx, _ EmptyInput) ([]contract.PendingLoginRequest, error) {
		return x.Auth.ListPendingLogins(ctx)
	})

	// 15. auth.login.approve
	Register(c, Descriptor{
		Name:       "auth.login.approve",
		Summary:    "Approve a pending device-code login request",
		Req:        auth.OwnerOnly(),
		Risk:       RiskNormal,
		Positional: []string{"requestId"},
	}, func(ctx context.Context, x *CallCtx, in LoginApproveInput) (contract.TokenView, error) {
		dur, err := parseOptionalDuration(in.ExpiresIn)
		if err != nil {
			return contract.TokenView{}, err
		}
		return x.Auth.ApproveLogin(ctx, in.RequestID, in.Override, dur)
	})

	// 16. auth.login.deny
	Register(c, Descriptor{
		Name:       "auth.login.deny",
		Summary:    "Deny a pending device-code login request",
		Req:        auth.OwnerOnly(),
		Risk:       RiskNormal,
		Positional: []string{"requestId"},
	}, func(ctx context.Context, x *CallCtx, in LoginDenyInput) (AckOutput, error) {
		if err := x.Auth.DenyLogin(ctx, in.RequestID); err != nil {
			return AckOutput{}, err
		}
		return AckOutput{OK: true}, nil
	})

	// 17. token.list
	Register(c, Descriptor{
		Name:    "token.list",
		Summary: "List all agent tokens",
		Req:     auth.OwnerOnly(),
		Risk:    RiskRead,
	}, func(ctx context.Context, x *CallCtx, _ EmptyInput) ([]contract.TokenView, error) {
		return x.Auth.ListTokens(ctx)
	})

	// 18. token.view
	Register(c, Descriptor{
		Name:       "token.view",
		Summary:    "Inspect a single agent token",
		Req:        auth.OwnerOnly(),
		Risk:       RiskRead,
		Positional: []string{"id"},
	}, func(ctx context.Context, x *CallCtx, in IDInput) (contract.TokenView, error) {
		return x.Auth.ViewToken(ctx, in.ID)
	})

	// 19. token.create
	Register(c, Descriptor{
		Name:    "token.create",
		Summary: "Mint a new fine-grained agent token",
		Req:     auth.OwnerOnly(),
		Risk:    RiskNormal,
	}, func(ctx context.Context, x *CallCtx, in TokenCreateInput) (contract.MintedTokenView, error) {
		dur, err := parseOptionalDuration(in.ExpiresIn)
		if err != nil {
			return contract.MintedTokenView{}, err
		}
		return x.Auth.CreateToken(ctx, auth.CreateTokenReq{
			Name:      in.Name,
			Note:      in.Note,
			Grant:     in.Grant,
			ExpiresIn: dur,
		})
	})

	// 20. token.edit
	Register(c, Descriptor{
		Name:       "token.edit",
		Summary:    "Edit metadata or permissions of an agent token",
		Req:        auth.OwnerOnly(),
		Risk:       RiskNormal,
		Positional: []string{"id"},
	}, func(ctx context.Context, x *CallCtx, in TokenEditInput) (contract.TokenView, error) {
		dur, err := parseOptionalDuration(in.ExpiresIn)
		if err != nil {
			return contract.TokenView{}, err
		}
		return x.Auth.EditToken(ctx, auth.EditTokenReq{
			ID:         in.ID,
			Name:       in.Name,
			Note:       in.Note,
			OwnerLevel: in.OwnerLevel,
			Scope:      in.Scope,
			Perms:      in.Permissions,
			Images:     in.Images,
			ExpiresIn:  dur,
		})
	})

	// 21. token.regenerate
	Register(c, Descriptor{
		Name:       "token.regenerate",
		Summary:    "Rotate the secret of an existing agent token",
		Req:        auth.OwnerOnly(),
		Risk:       RiskNormal,
		Positional: []string{"id"},
	}, func(ctx context.Context, x *CallCtx, in TokenRegenerateInput) (contract.MintedTokenView, error) {
		dur, err := parseOptionalDuration(in.ExpiresIn)
		if err != nil {
			return contract.MintedTokenView{}, err
		}
		return x.Auth.RegenerateToken(ctx, in.ID, dur)
	})

	// 22. token.revoke
	Register(c, Descriptor{
		Name:       "token.revoke",
		Summary:    "Revoke an agent token",
		Req:        auth.OwnerOnly(),
		Risk:       RiskNormal,
		Positional: []string{"id"},
	}, func(ctx context.Context, x *CallCtx, in IDInput) (contract.TokenView, error) {
		return x.Auth.RevokeToken(ctx, in.ID)
	})

	// 23. token.resource.add
	Register(c, Descriptor{
		Name:       "token.resource.add",
		Summary:    "Grant a selected resource to an agent token",
		Req:        auth.OwnerOnly(),
		Risk:       RiskNormal,
		Positional: []string{"tokenId", "kind", "id"},
	}, func(ctx context.Context, x *CallCtx, in TokenResourceInput) (contract.TokenView, error) {
		return x.Auth.AddResource(ctx, in.TokenID, contract.ResourceRef{Kind: in.Kind, ID: in.ID})
	})

	// 24. token.resource.remove
	Register(c, Descriptor{
		Name:       "token.resource.remove",
		Summary:    "Remove a selected resource from an agent token",
		Req:        auth.OwnerOnly(),
		Risk:       RiskNormal,
		Positional: []string{"tokenId", "kind", "id"},
	}, func(ctx context.Context, x *CallCtx, in TokenResourceInput) (contract.TokenView, error) {
		return x.Auth.RemoveResource(ctx, in.TokenID, contract.ResourceRef{Kind: in.Kind, ID: in.ID})
	})

	// 25. proposal.list
	Register(c, Descriptor{
		Name:    "proposal.list",
		Summary: "List agent change proposals",
		Req:     auth.Metadata(),
		Risk:    RiskRead,
	}, func(ctx context.Context, x *CallCtx, in ProposalListInput) ([]contract.ProposalView, error) {
		var sf *contract.ProposalStatus
		if in.Status != "" {
			st := contract.ProposalStatus(in.Status)
			sf = &st
		}
		return x.Auth.ListProposals(ctx, sf, in.Limit)
	})

	// 26. proposal.view
	Register(c, Descriptor{
		Name:       "proposal.view",
		Summary:    "View an agent change proposal",
		Req:        auth.Metadata(),
		Risk:       RiskRead,
		Positional: []string{"id"},
	}, func(ctx context.Context, x *CallCtx, in IDInput) (contract.ProposalView, error) {
		return x.Auth.ViewProposal(ctx, in.ID)
	})

	// 27. proposal.diff
	Register(c, Descriptor{
		Name:       "proposal.diff",
		Summary:    "Compute field diff and conflict status for a proposal",
		Req:        auth.Metadata(),
		Risk:       RiskRead,
		Positional: []string{"id"},
	}, func(ctx context.Context, x *CallCtx, in IDInput) (contract.ProposalDiff, error) {
		return x.Auth.DiffProposal(ctx, in.ID)
	})

	// 28. proposal.merge
	Register(c, Descriptor{
		Name:       "proposal.merge",
		Summary:    "Merge an open agent proposal",
		Req:        auth.OwnerOnly(),
		Risk:       RiskNormal,
		Positional: []string{"id"},
	}, func(ctx context.Context, x *CallCtx, in IDInput) (contract.ProposalView, error) {
		return x.Auth.MergeProposal(ctx, in.ID)
	})

	// 29. proposal.close
	Register(c, Descriptor{
		Name:       "proposal.close",
		Summary:    "Close an open agent proposal without merging",
		Req:        auth.OwnerOnly(),
		Risk:       RiskNormal,
		Positional: []string{"id"},
	}, func(ctx context.Context, x *CallCtx, in IDInput) (contract.ProposalView, error) {
		return x.Auth.CloseProposal(ctx, in.ID)
	})

	// 30. proposal.revert
	Register(c, Descriptor{
		Name:       "proposal.revert",
		Summary:    "Revert a previously merged agent proposal",
		Req:        auth.OwnerOnly(),
		Risk:       RiskNormal,
		Positional: []string{"id"},
	}, func(ctx context.Context, x *CallCtx, in IDInput) (contract.ProposalView, error) {
		return x.Auth.RevertProposal(ctx, in.ID)
	})

	// 31. audit.list
	Register(c, Descriptor{
		Name:    "audit.list",
		Summary: "List agent token authorization audit entries",
		Req:     auth.OwnerOnly(),
		Risk:    RiskRead,
	}, func(ctx context.Context, x *CallCtx, in AuditListInput) ([]contract.AuditEntry, error) {
		return x.Auth.ListAudit(ctx, in.TokenID, in.Limit)
	})

	// 32. job.list
	Register(c, Descriptor{
		Name:    "job.list",
		Summary: "List background jobs",
		Req:     auth.Metadata(),
		Risk:    RiskRead,
	}, func(ctx context.Context, x *CallCtx, in JobListInput) ([]contract.JobView, error) {
		var sf *contract.JobStatus
		if in.Status != "" {
			st := contract.JobStatus(in.Status)
			sf = &st
		}
		list, err := x.Work.List(ctx, sf, in.Limit)
		if err != nil {
			return nil, err
		}
		for i := range list {
			if list[i].Progress != nil && list[i].Progress.PreviewSHA != "" && x.Access.Images().Rank() < contract.ImgSafeImages.Rank() {
				cp := *list[i].Progress
				cp.PreviewSHA = ""
				list[i].Progress = &cp
			}
		}
		return list, nil
	})

	// 33. job.view
	Register(c, Descriptor{
		Name:       "job.view",
		Summary:    "Inspect a single background job",
		Req:        auth.Metadata(),
		Risk:       RiskRead,
		Positional: []string{"id"},
	}, func(ctx context.Context, x *CallCtx, in JobIDInput) (contract.JobView, error) {
		v, err := x.Work.View(ctx, in.ID)
		if err != nil {
			return contract.JobView{}, err
		}
		if v.Progress != nil && v.Progress.PreviewSHA != "" && x.Access.Images().Rank() < contract.ImgSafeImages.Rank() {
			cp := *v.Progress
			cp.PreviewSHA = ""
			v.Progress = &cp
		}
		return v, nil
	})

	// 34. job.output
	Register(c, Descriptor{
		Name:       "job.output",
		Summary:    "Read persisted stdout and milestone lines for a job",
		Req:        auth.Metadata(),
		Risk:       RiskRead,
		Positional: []string{"id"},
	}, func(ctx context.Context, x *CallCtx, in JobOutputInput) ([]contract.JobOutputLine, error) {
		return x.Work.Outputs(ctx, in.ID, in.AfterSeq, in.Limit)
	})

	// 35. job.cancel
	Register(c, Descriptor{
		Name:       "job.cancel",
		Summary:    "Cancel a queued or running job",
		Req:        auth.Metadata(),
		Risk:       RiskNormal,
		Positional: []string{"id"},
	}, func(ctx context.Context, x *CallCtx, in JobIDInput) (contract.JobView, error) {
		v, err := x.Work.View(ctx, in.ID)
		if err != nil {
			return contract.JobView{}, err
		}
		if !x.Access.IsOwner() && v.CallerID != x.Access.CallerID() {
			return contract.JobView{}, diag.NewFault(contract.ErrForbidden, "cannot cancel a job started by another caller", nil)
		}
		return x.Work.Cancel(ctx, in.ID)
	})

	// 36. job.approve
	Register(c, Descriptor{
		Name:       "job.approve",
		Summary:    "Approve a protected job awaiting owner approval",
		Req:        auth.OwnerOnly(),
		Risk:       RiskNormal,
		Positional: []string{"id"},
	}, func(ctx context.Context, x *CallCtx, in JobIDInput) (contract.JobView, error) {
		return x.Work.Approve(ctx, in.ID)
	})

	// 37. job.reject
	Register(c, Descriptor{
		Name:       "job.reject",
		Summary:    "Reject a protected job awaiting owner approval",
		Req:        auth.OwnerOnly(),
		Risk:       RiskNormal,
		Positional: []string{"id"},
	}, func(ctx context.Context, x *CallCtx, in JobRejectInput) (contract.JobView, error) {
		return x.Work.Reject(ctx, in.ID, in.Reason)
	})

	// 38. job.input
	Register(c, Descriptor{
		Name:       "job.input",
		Summary:    "Submit interactive prompt input to a waiting job",
		Req:        auth.Metadata(),
		Risk:       RiskNormal,
		Positional: []string{"id", "value"},
	}, func(ctx context.Context, x *CallCtx, in JobInputSubmit) (AckOutput, error) {
		v, err := x.Work.View(ctx, in.ID)
		if err != nil {
			return AckOutput{}, err
		}
		if !x.Access.IsOwner() && v.CallerID != x.Access.CallerID() {
			return AckOutput{}, diag.NewFault(contract.ErrForbidden, "cannot submit input to a job owned by another caller", nil)
		}
		if err := x.Work.SubmitInput(ctx, in.ID, in.PromptID, in.Value); err != nil {
			return AckOutput{}, err
		}
		return AckOutput{OK: true}, nil
	})
}

func discoverSystemFonts() []string {
	var dirs []string
	switch runtime.GOOS {
	case "windows":
		winDir := os.Getenv("WINDIR")
		if winDir == "" {
			winDir = `C:\Windows`
		}
		dirs = append(dirs, filepath.Join(winDir, "Fonts"))
	case "darwin":
		dirs = append(dirs, "/System/Library/Fonts", "/Library/Fonts")
		if home, err := os.UserHomeDir(); err == nil {
			dirs = append(dirs, filepath.Join(home, "Library", "Fonts"))
		}
	default:
		dirs = append(dirs, "/usr/share/fonts", "/usr/local/share/fonts")
		if home, err := os.UserHomeDir(); err == nil {
			dirs = append(dirs, filepath.Join(home, ".local", "share", "fonts"), filepath.Join(home, ".fonts"))
		}
	}

	seen := map[string]bool{}
	for _, root := range dirs {
		_ = filepath.WalkDir(root, func(_ string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return filepath.SkipDir
			}
			if d.IsDir() {
				return nil
			}
			ext := strings.ToLower(filepath.Ext(d.Name()))
			switch ext {
			case ".ttf", ".otf", ".ttc", ".woff", ".woff2":
				name := strings.TrimSuffix(d.Name(), filepath.Ext(d.Name()))
				if name != "" {
					seen[name] = true
				}
			}
			return nil
		})
	}
	out := make([]string, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
