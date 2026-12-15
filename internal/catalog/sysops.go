package catalog

import (
	"cmp"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/work"
	"context"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"time"
)

type (
	EmptyInput struct{}
	AckOutput  struct {
		OK bool `json:"ok"`
	}
	SystemFontsOutput struct {
		Fonts []string `json:"fonts"`
	}
	SystemScreenshotOutput struct {
		MimeType string `json:"mimeType"`
		DataB64  string `json:"dataB64"`
	}
	DiagRecordInput struct {
		Source  string         `json:"source,omitempty"`
		Level   string         `json:"level,omitempty"`
		Name    string         `json:"name"`
		TraceID string         `json:"traceId,omitempty"`
		SpanID  string         `json:"spanId,omitempty"`
		Fields  map[string]any `json:"fields,omitempty"`
	}
	DiagRecordOutput struct {
		Recorded bool   `json:"recorded"`
		TraceID  string `json:"traceId"`
	}
	DiagShowInput struct {
		TraceID string `json:"traceId,omitempty"`
	}
	ConfigKeyInput struct {
		Key string `json:"key"`
	}
	ConfigSetInput struct {
		Key   string `json:"key"`
		Value any    `json:"value"`
	}
	LoginStartInput struct {
		ClientName string             `json:"clientName,omitempty"`
		Refresh    bool               `json:"refresh,omitempty"`
		Requested  contract.GrantSpec `json:"requested"`
	}
	LoginPollInput struct {
		RequestID string `json:"requestId"`
	}
	LoginApproveInput struct {
		RequestID string              `json:"requestId"`
		Override  *contract.GrantSpec `json:"override,omitempty"`
		ExpiresIn string              `json:"expiresIn,omitempty"`
	}
	LoginDenyInput struct {
		RequestID string `json:"requestId"`
	}
	IDInput struct {
		ID string `json:"id"`
	}
	TokenCreateInput struct {
		Name      string             `json:"name"`
		Note      string             `json:"note,omitempty"`
		Grant     contract.GrantSpec `json:"grant"`
		ExpiresIn string             `json:"expiresIn,omitempty"`
	}
	TokenEditInput struct {
		ID          string                                               `json:"id"`
		Name        *string                                              `json:"name,omitempty"`
		Note        *string                                              `json:"note,omitempty"`
		OwnerLevel  *bool                                                `json:"ownerLevel,omitempty"`
		Scope       *contract.ResourceScope                              `json:"scope,omitempty"`
		Permissions map[contract.PermissionArea]contract.PermissionLevel `json:"permissions,omitempty"`
		Images      *contract.ImageLevel                                 `json:"images,omitempty"`
		ExpiresIn   string                                               `json:"expiresIn,omitempty"`
	}
	TokenRegenerateInput struct {
		ID        string `json:"id"`
		ExpiresIn string `json:"expiresIn,omitempty"`
	}
	TokenResourceInput struct {
		TokenID string                `json:"tokenId"`
		Kind    contract.ResourceKind `json:"kind"`
		ID      string                `json:"id"`
	}
	ProposalListInput struct {
		Status string `json:"status,omitempty"`
		Limit  int    `json:"limit,omitempty"`
	}
	AuditListInput struct {
		TokenID string `json:"tokenId,omitempty"`
		Limit   int    `json:"limit,omitempty"`
	}
	JobListInput struct {
		Status string `json:"status,omitempty"`
		Limit  int    `json:"limit,omitempty"`
	}
	JobIDInput struct {
		ID contract.JobID `json:"id"`
	}
	JobOutputInput struct {
		ID       contract.JobID `json:"id"`
		AfterSeq int64          `json:"afterSeq,omitempty"`
		Limit    int            `json:"limit,omitempty"`
	}
	JobRejectInput struct {
		ID     contract.JobID `json:"id"`
		Reason string         `json:"reason,omitempty"`
	}
	JobInputSubmit struct {
		ID       contract.JobID `json:"id"`
		PromptID string         `json:"promptId,omitempty"`
		Value    string         `json:"value"`
	}
)

var (
	reFontFamilyValid = regexp.MustCompile(`^[A-Za-z0-9 _-]+$`)
	reFontStyleSuffix = regexp.MustCompile(`(?i)[-_ ]+(?:variablefont_[a-z0-9_]+|bolditalic|boldoblique|semibolditalic|demibolditalic|extrabolditalic|ultrabolditalic|mediumitalic|lightitalic|extralightitalic|ultralightitalic|thinitalic|blackitalic|heavyitalic|bookitalic|condensedbold|condenseditalic|regular|bold|medium|italic|oblique|light|extralight|ultralight|semibold|demibold|extrabold|ultrabold|thin|hairline|black|heavy|book|roman|normal|condensed|semicondensed|extracondensed|narrow|expanded)$`)
)

func withOptDur[Out any](raw string, fn func(*time.Duration) (Out, error)) (Out, error) {
	var zero Out
	if raw = strings.TrimSpace(raw); raw == "" {
		return fn(nil)
	}
	d, err := time.ParseDuration(raw)
	if err != nil {
		return zero, diag.Wrap(err, contract.ErrValidation, "invalid duration format", map[string]any{"expiresIn": raw})
	}
	return fn(&d)
}

func (c *Catalog) syncRuntimeConfig() {
	if c.cfg == nil {
		return
	}
	tun := c.cfg.Tuning()
	if c.stream != nil {
		c.stream.SetLimits(diag.StreamLimits{MaxBytes: tun.Diag.Stream.MaxBytes, KeepFiles: tun.Diag.Stream.KeepFiles})
	}
	if c.work != nil {
		c.work.SetLimits(work.SlotLimits{LocalGPU: tun.Work.Slots.LocalGpu, RemoteSession: tun.Work.Slots.RemoteSession, LocalCPU: tun.Work.Slots.LocalCpu, Network: tun.Work.Slots.Network})
	}
}

func redactJobPreview(v *contract.JobView, img contract.ImageLevel) {
	if v.Progress != nil && v.Progress.PreviewSHA != "" && img.Rank() < contract.ImgSafeImages.Rank() {
		cp := *v.Progress
		cp.PreviewSHA = ""
		v.Progress = &cp
	}
}

func viewCallerJob(ctx context.Context, x *CallCtx, id contract.JobID, action string) (contract.JobView, error) {
	v, err := x.Work.View(ctx, id)
	if err == nil && !x.Access.IsOwner() && v.CallerID != x.Access.CallerID() {
		return contract.JobView{}, diag.NewFault(contract.ErrForbidden, "cannot "+action+" a job owned by another caller", nil)
	}
	return v, err
}

func viewCallerProposal(ctx context.Context, x *CallCtx, id, action string) (contract.ProposalView, error) {
	pv, err := x.Auth.ViewProposal(ctx, id)
	if err == nil && !x.Access.IsOwner() && pv.TokenID != x.Access.CallerID() {
		return contract.ProposalView{}, diag.NewFault(contract.ErrForbidden, "cannot "+action+" proposal owned by another caller", nil)
	}
	return pv, err
}

func regOp[In, Out any](c *Catalog, name, summary string, req auth.Requirement, risk RiskLevel, pos []string, fn func(context.Context, *CallCtx, In) (Out, error)) {
	Register(c, Descriptor{Name: name, Summary: summary, Req: req, Risk: risk, Positional: pos}, fn)
}

func (c *Catalog) RegisterSysOps() {
	c.registerDiagAndConfigOps()
	c.registerAuthAndWorkOps()
}

func (c *Catalog) registerDiagAndConfigOps() {
	regOp(c, "status", "Report host health, build, and active queue counts", auth.Public(), RiskRead, nil, func(ctx context.Context, x *CallCtx, _ EmptyInput) (contract.HostStatus, error) {
		var running, awaiting, openProps, pendingLogins int
		if x.Work != nil {
			running, awaiting, _ = x.Work.ActiveCounts(ctx)
		}
		if x.Auth != nil {
			openProps, pendingLogins = x.Auth.ActiveCounts(ctx)
		}
		c.mu.RLock()
		tgtFn := c.activeTgtFn
		c.mu.RUnlock()
		activeTarget := "local"
		dataDir := ""
		if tgtFn != nil {
			activeTarget = cmp.Or(tgtFn(), "local")
		}
		if x.Access.IsOwner() || x.Caller.Kind() != "anonymous" {
			dataDir = c.dataDir
		}
		var uiTuning *contract.UITuningView
		if x.Config != nil {
			tun := x.Config.Tuning()
			uiTuning = &contract.UITuningView{
				PaletteIntervalMs:         int(tun.Studio.Preview.PaletteInterval.Milliseconds()),
				SampleSide:                tun.Studio.Preview.SampleSide,
				HueFamilies:               tun.Studio.Preview.HueFamilies,
				PreviewMaxColors:          tun.Studio.Preview.MaxColors,
				JobLogMaxLines:            tun.Ui.JobLog.MaxLines,
				SubjectCanvasMaxPreviewPx: tun.Ui.SubjectCanvas.MaxPreviewDim,
				LoraGroupChipLimit:        tun.Ui.Lora.GroupChipLimit,
				LoraFlatChipLimit:         tun.Ui.Lora.FlatChipLimit,
			}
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
			UITuning:         uiTuning,
		}, nil
	})
	regOp(c, "system.fonts", "List available system font files", auth.OwnerOnly(), RiskRead, nil, func(_ context.Context, _ *CallCtx, _ EmptyInput) (SystemFontsOutput, error) {
		return SystemFontsOutput{Fonts: discoverSystemFonts()}, nil
	})
	regOp(c, "system.screenshot", "Capture a screenshot of the active desktop window", auth.OwnerOnly(), RiskRead, nil, func(ctx context.Context, _ *CallCtx, _ EmptyInput) (SystemScreenshotOutput, error) {
		c.mu.RLock()
		fn := c.screenshot
		c.mu.RUnlock()
		if fn == nil {
			return SystemScreenshotOutput{}, diag.NewFault(contract.ErrWorkerUnavailable, "desktop UI window screenshot provider is not attached", nil)
		}
		b64, mimeType, err := fn(ctx)
		return SystemScreenshotOutput{MimeType: mimeType, DataB64: b64}, err
	})
	regOp(c, "diag.record", "Record an external or UI diagnostic event", auth.OwnerOnly(), RiskNormal, nil, func(_ context.Context, x *CallCtx, in DiagRecordInput) (DiagRecordOutput, error) {
		if strings.TrimSpace(in.Name) == "" {
			return DiagRecordOutput{}, diag.NewFault(contract.ErrValidation, "event name is required", nil)
		}
		tid := cmp.Or(in.TraceID, x.Trace.ID)
		if x.Stream != nil {
			x.Stream.RecordExternal(diag.Event{At: time.Now().UTC(), TraceID: tid, SpanID: in.SpanID, Source: cmp.Or(diag.Source(in.Source), diag.SourceUI), Level: cmp.Or(in.Level, "info"), Name: in.Name, Fields: in.Fields})
		}
		return DiagRecordOutput{Recorded: true, TraceID: tid}, nil
	})
	regOp(c, "diag.show", "Query diagnostic events by trace ID", auth.OwnerOnly(), RiskRead, []string{"traceId"}, func(_ context.Context, x *CallCtx, in DiagShowInput) ([]diag.Event, error) {
		if x.Stream == nil {
			return []diag.Event{}, nil
		}
		events, err := x.Stream.Query(strings.TrimSpace(in.TraceID))
		if events == nil {
			events = []diag.Event{}
		}
		return events, err
	})
	regOp(c, "config.schema", "List typed configuration descriptors", auth.Public(), RiskRead, nil, func(_ context.Context, x *CallCtx, _ EmptyInput) ([]contract.ConfigDescriptor, error) {
		if x.Config == nil {
			return []contract.ConfigDescriptor{}, nil
		}
		return x.Config.Descriptors(), nil
	})
	regOp(c, "config.list", "List configuration entries with effective values", auth.Metadata(), RiskRead, nil, func(_ context.Context, x *CallCtx, _ EmptyInput) ([]contract.ConfigEntryView, error) {
		if x.Config == nil {
			return []contract.ConfigEntryView{}, nil
		}
		return x.Config.List(), nil
	})
	regOp(c, "config.get", "Get a single configuration entry by key", auth.Metadata(), RiskRead, []string{"key"}, func(_ context.Context, x *CallCtx, in ConfigKeyInput) (contract.ConfigEntryView, error) {
		if strings.TrimSpace(in.Key) == "" {
			return contract.ConfigEntryView{}, diag.NewFault(contract.ErrValidation, "config key is required", nil)
		}
		return x.Config.Get(in.Key)
	})
	mutateCfg := func(key string, fn func() (contract.SetConfigOutcome, error)) (contract.SetConfigOutcome, error) {
		if strings.TrimSpace(key) == "" {
			return contract.SetConfigOutcome{}, diag.NewFault(contract.ErrValidation, "config key is required", nil)
		}
		out, err := fn()
		if err == nil && (out.Effect == contract.EffectImmediate || out.Effect == contract.EffectNextOperation) {
			c.syncRuntimeConfig()
		}
		return out, err
	}
	regOp(c, "config.set", "Set a configuration value", auth.Area(contract.AreaSettings, contract.PermWrite), RiskNormal, []string{"key", "value"}, func(ctx context.Context, x *CallCtx, in ConfigSetInput) (contract.SetConfigOutcome, error) {
		return mutateCfg(in.Key, func() (contract.SetConfigOutcome, error) {
			return x.Config.Set(ctx, x.Access.IsOwner(), in.Key, in.Value)
		})
	})
	regOp(c, "config.reset", "Reset a configuration key to its default value", auth.Area(contract.AreaSettings, contract.PermWrite), RiskNormal, []string{"key"}, func(ctx context.Context, x *CallCtx, in ConfigKeyInput) (contract.SetConfigOutcome, error) {
		return mutateCfg(in.Key, func() (contract.SetConfigOutcome, error) { return x.Config.Reset(ctx, x.Access.IsOwner(), in.Key) })
	})
}

func (c *Catalog) registerAuthAndWorkOps() {
	regOp(c, "auth.whoami", "Inspect current caller identity and effective permissions", auth.Public(), RiskRead, nil, func(ctx context.Context, x *CallCtx, _ EmptyInput) (contract.CallerView, error) {
		if x.Caller.Kind() == "token" && x.Caller.Token() != nil && x.Auth != nil {
			if tv, err := x.Auth.ViewToken(ctx, x.Caller.Token().ID); err == nil {
				exp := tv.ExpiresAt
				return contract.CallerView{Kind: "token", TokenID: tv.ID, Name: tv.Name, OwnerLevel: tv.OwnerLevel, Scope: tv.Scope, Permissions: maps.Clone(tv.Permissions), Images: tv.Images, ExpiresAt: &exp}, nil
			}
		}
		return x.Caller.View(), nil
	})
	regOp(c, "auth.login.start", "Initiate a device-code login or permission refresh request", auth.Public(), RiskNormal, nil, func(ctx context.Context, x *CallCtx, in LoginStartInput) (contract.LoginStartOutput, error) {
		if in.Refresh {
			return x.Auth.StartRefresh(ctx, x.Caller, in.ClientName, in.Requested)
		}
		return x.Auth.StartLogin(ctx, in.ClientName, in.Requested)
	})
	regOp(c, "auth.login.poll", "Poll a device-code login request for owner approval", auth.Public(), RiskNormal, []string{"requestId"}, func(ctx context.Context, x *CallCtx, in LoginPollInput) (contract.LoginPollOutput, error) {
		return x.Auth.PollLogin(ctx, in.RequestID)
	})
	regOp(c, "auth.login.pending", "List pending device-code login requests", auth.OwnerOnly(), RiskRead, nil, func(ctx context.Context, x *CallCtx, _ EmptyInput) ([]contract.PendingLoginRequest, error) {
		return x.Auth.ListPendingLogins(ctx)
	})
	regOp(c, "auth.login.approve", "Approve a pending device-code login request", auth.OwnerOnly(), RiskNormal, []string{"requestId"}, func(ctx context.Context, x *CallCtx, in LoginApproveInput) (contract.TokenView, error) {
		return withOptDur(in.ExpiresIn, func(dur *time.Duration) (contract.TokenView, error) {
			return x.Auth.ApproveLogin(ctx, in.RequestID, in.Override, dur)
		})
	})
	regOp(c, "auth.login.deny", "Deny a pending device-code login request", auth.OwnerOnly(), RiskNormal, []string{"requestId"}, func(ctx context.Context, x *CallCtx, in LoginDenyInput) (AckOutput, error) {
		return AckOutput{OK: true}, x.Auth.DenyLogin(ctx, in.RequestID)
	})
	regOp(c, "token.list", "List all agent tokens", auth.OwnerOnly(), RiskRead, nil, func(ctx context.Context, x *CallCtx, _ EmptyInput) ([]contract.TokenView, error) {
		return x.Auth.ListTokens(ctx)
	})
	regOp(c, "token.view", "Inspect a single agent token", auth.OwnerOnly(), RiskRead, []string{"id"}, func(ctx context.Context, x *CallCtx, in IDInput) (contract.TokenView, error) {
		return x.Auth.ViewToken(ctx, in.ID)
	})
	regOp(c, "token.create", "Mint a new fine-grained agent token", auth.OwnerOnly(), RiskNormal, nil, func(ctx context.Context, x *CallCtx, in TokenCreateInput) (contract.MintedTokenView, error) {
		return withOptDur(in.ExpiresIn, func(dur *time.Duration) (contract.MintedTokenView, error) {
			return x.Auth.CreateToken(ctx, auth.CreateTokenReq{Name: in.Name, Note: in.Note, Grant: in.Grant, ExpiresIn: dur})
		})
	})
	regOp(c, "token.edit", "Edit metadata or permissions of an agent token", auth.OwnerOnly(), RiskNormal, []string{"id"}, func(ctx context.Context, x *CallCtx, in TokenEditInput) (contract.TokenView, error) {
		return withOptDur(in.ExpiresIn, func(dur *time.Duration) (contract.TokenView, error) {
			return x.Auth.EditToken(ctx, auth.EditTokenReq{ID: in.ID, Name: in.Name, Note: in.Note, OwnerLevel: in.OwnerLevel, Scope: in.Scope, Perms: in.Permissions, Images: in.Images, ExpiresIn: dur})
		})
	})
	regOp(c, "token.regenerate", "Rotate the secret of an existing agent token", auth.OwnerOnly(), RiskNormal, []string{"id"}, func(ctx context.Context, x *CallCtx, in TokenRegenerateInput) (contract.MintedTokenView, error) {
		return withOptDur(in.ExpiresIn, func(dur *time.Duration) (contract.MintedTokenView, error) {
			return x.Auth.RegenerateToken(ctx, in.ID, dur)
		})
	})
	regOp(c, "token.revoke", "Revoke an agent token", auth.OwnerOnly(), RiskNormal, []string{"id"}, func(ctx context.Context, x *CallCtx, in IDInput) (contract.TokenView, error) {
		return x.Auth.RevokeToken(ctx, in.ID)
	})
	regOp(c, "token.resource.add", "Grant a selected resource to an agent token", auth.OwnerOnly(), RiskNormal, []string{"tokenId", "kind", "id"}, func(ctx context.Context, x *CallCtx, in TokenResourceInput) (contract.TokenView, error) {
		return x.Auth.AddResource(ctx, in.TokenID, contract.ResourceRef{Kind: in.Kind, ID: in.ID})
	})
	regOp(c, "token.resource.remove", "Remove a selected resource from an agent token", auth.OwnerOnly(), RiskNormal, []string{"tokenId", "kind", "id"}, func(ctx context.Context, x *CallCtx, in TokenResourceInput) (contract.TokenView, error) {
		return x.Auth.RemoveResource(ctx, in.TokenID, contract.ResourceRef{Kind: in.Kind, ID: in.ID})
	})
	regOp(c, "proposal.list", "List agent change proposals", auth.Metadata(), RiskRead, nil, func(ctx context.Context, x *CallCtx, in ProposalListInput) ([]contract.ProposalView, error) {
		var sf *contract.ProposalStatus
		if in.Status != "" {
			st := contract.ProposalStatus(in.Status)
			sf = &st
		}
		list, err := x.Auth.ListProposals(ctx, sf, in.Limit)
		if err != nil || x.Access.IsOwner() {
			return list, err
		}
		filtered := make([]contract.ProposalView, 0, len(list))
		for _, pv := range list {
			if pv.TokenID == x.Access.CallerID() {
				filtered = append(filtered, pv)
			}
		}
		return filtered, nil
	})
	regOp(c, "proposal.view", "View an agent change proposal", auth.Metadata(), RiskRead, []string{"id"}, func(ctx context.Context, x *CallCtx, in IDInput) (contract.ProposalView, error) {
		return viewCallerProposal(ctx, x, in.ID, "view")
	})
	regOp(c, "proposal.diff", "Compute field diff and conflict status for a proposal", auth.Metadata(), RiskRead, []string{"id"}, func(ctx context.Context, x *CallCtx, in IDInput) (contract.ProposalDiff, error) {
		if _, err := viewCallerProposal(ctx, x, in.ID, "diff"); err != nil {
			return contract.ProposalDiff{}, err
		}
		return x.Auth.DiffProposal(ctx, in.ID)
	})
	regOp(c, "proposal.merge", "Merge an open agent proposal", auth.OwnerOnly(), RiskNormal, []string{"id"}, func(ctx context.Context, x *CallCtx, in IDInput) (contract.ProposalView, error) {
		return x.Auth.MergeProposal(ctx, in.ID)
	})
	regOp(c, "proposal.close", "Close an open agent proposal without merging", auth.OwnerOnly(), RiskNormal, []string{"id"}, func(ctx context.Context, x *CallCtx, in IDInput) (contract.ProposalView, error) {
		return x.Auth.CloseProposal(ctx, in.ID)
	})
	regOp(c, "proposal.revert", "Revert a previously merged agent proposal", auth.OwnerOnly(), RiskNormal, []string{"id"}, func(ctx context.Context, x *CallCtx, in IDInput) (contract.ProposalView, error) {
		return x.Auth.RevertProposal(ctx, in.ID)
	})
	regOp(c, "audit.list", "List agent token authorization audit entries", auth.OwnerOnly(), RiskRead, nil, func(ctx context.Context, x *CallCtx, in AuditListInput) ([]contract.AuditEntry, error) {
		return x.Auth.ListAudit(ctx, in.TokenID, in.Limit)
	})
	regOp(c, "job.list", "List background jobs", auth.Metadata(), RiskRead, nil, func(ctx context.Context, x *CallCtx, in JobListInput) ([]contract.JobView, error) {
		var sf *contract.JobStatus
		if in.Status != "" {
			st := contract.JobStatus(in.Status)
			sf = &st
		}
		list, err := x.Work.List(ctx, sf, in.Limit)
		if err != nil {
			return nil, err
		}
		out := make([]contract.JobView, 0, len(list))
		for i := range list {
			if x.Access.IsOwner() || list[i].CallerID == x.Access.CallerID() {
				redactJobPreview(&list[i], x.Access.Images())
				out = append(out, list[i])
			}
		}
		return out, nil
	})
	regOp(c, "job.view", "Inspect a single background job", auth.Metadata(), RiskRead, []string{"id"}, func(ctx context.Context, x *CallCtx, in JobIDInput) (contract.JobView, error) {
		v, err := viewCallerJob(ctx, x, in.ID, "view")
		if err == nil {
			redactJobPreview(&v, x.Access.Images())
		}
		return v, err
	})
	regOp(c, "job.output", "Read persisted stdout and milestone lines for a job", auth.Metadata(), RiskRead, []string{"id"}, func(ctx context.Context, x *CallCtx, in JobOutputInput) ([]contract.JobOutputLine, error) {
		if _, err := viewCallerJob(ctx, x, in.ID, "read output of"); err != nil {
			return nil, err
		}
		return x.Work.Outputs(ctx, in.ID, in.AfterSeq, in.Limit)
	})
	regOp(c, "job.cancel", "Cancel a queued or running job", auth.Metadata(), RiskNormal, []string{"id"}, func(ctx context.Context, x *CallCtx, in JobIDInput) (contract.JobView, error) {
		if _, err := viewCallerJob(ctx, x, in.ID, "cancel"); err != nil {
			return contract.JobView{}, err
		}
		return x.Work.Cancel(ctx, in.ID)
	})
	regOp(c, "job.approve", "Approve a protected job awaiting owner approval", auth.OwnerOnly(), RiskNormal, []string{"id"}, func(ctx context.Context, x *CallCtx, in JobIDInput) (contract.JobView, error) {
		return x.Work.Approve(ctx, in.ID)
	})
	regOp(c, "job.reject", "Reject a protected job awaiting owner approval", auth.OwnerOnly(), RiskNormal, []string{"id"}, func(ctx context.Context, x *CallCtx, in JobRejectInput) (contract.JobView, error) {
		return x.Work.Reject(ctx, in.ID, in.Reason)
	})
	regOp(c, "job.input", "Submit interactive prompt input to a waiting job", auth.Metadata(), RiskNormal, []string{"id"}, func(ctx context.Context, x *CallCtx, in JobInputSubmit) (AckOutput, error) {
		if _, err := viewCallerJob(ctx, x, in.ID, "submit input to"); err != nil {
			return AckOutput{}, err
		}
		return AckOutput{OK: true}, x.Work.SubmitInput(ctx, in.ID, in.PromptID, in.Value)
	})
}

func CleanFontFamilyName(fileName string) (string, bool) {
	ext := filepath.Ext(fileName)
	if !slices.Contains([]string{".ttf", ".otf", ".ttc", ".woff", ".woff2"}, strings.ToLower(ext)) {
		return "", false
	}
	name := strings.TrimSpace(fileName[:len(fileName)-len(ext)])
	for name != "" {
		loc := reFontStyleSuffix.FindStringIndex(name)
		if loc == nil || loc[0] <= 0 {
			break
		}
		prefix := strings.TrimRight(strings.TrimSpace(name[:loc[0]]), "-_ ")
		if prefix == "" {
			break
		}
		name = prefix
	}
	name = strings.TrimSpace(name)
	if name == "" || !reFontFamilyValid.MatchString(name) {
		return "", false
	}
	return name, true
}

func discoverSystemFonts() []string {
	var dirs []string
	switch runtime.GOOS {
	case "windows":
		dirs = append(dirs, filepath.Join(cmp.Or(os.Getenv("WINDIR"), `C:\Windows`), "Fonts"))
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
			if !d.IsDir() {
				if family, ok := CleanFontFamilyName(d.Name()); ok {
					seen[family] = true
				}
			}
			return nil
		})
	}
	out := make([]string, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}
