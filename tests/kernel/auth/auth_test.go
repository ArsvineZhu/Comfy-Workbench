package auth_test

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type memSnapshotter struct {
	mu    sync.Mutex
	state map[string]string
	rev   map[string]string
}

func (m *memSnapshotter) Revision(_ context.Context, id string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.rev[id], nil
}

func (m *memSnapshotter) Snapshot(_ context.Context, id string) (json.RawMessage, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	b, _ := json.Marshal(map[string]any{"title": m.state[id], "rev": m.rev[id]})
	return b, nil
}

func (m *memSnapshotter) Restore(_ context.Context, id string, snap json.RawMessage) error {
	var parsed struct {
		Title string `json:"title"`
		Rev   string `json:"rev"`
	}
	if err := json.Unmarshal(snap, &parsed); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.state[id] = parsed.Title
	m.rev[id] = parsed.Rev
	return nil
}

func TestTokensAuthorizeLoginAndProposals(t *testing.T) {
	dir := t.TempDir()
	cfg, err := config.Load(dir)
	mustOK(t, err, err)
	stream, err := diag.OpenStream(dir, diag.StreamLimits{})
	mustOK(t, err, err)
	defer func() { _ = stream.Close() }()
	schema, err := store.NewSchema(work.Schema(), auth.Schema())
	mustOK(t, err, err)
	db, wp, err := store.Open(filepath.Join(dir, "auth.db"), schema, store.Limits{ReadPoolSize: 2})
	mustOK(t, err, err)
	defer func() {
		_ = db.Close()
		_ = wp.Close()
	}()
	eng := work.New(db, wp, stream, cfg)
	defer func() { _ = eng.Shutdown(context.Background()) }()
	svc := auth.New(db, eng, stream, cfg)
	defer svc.Close()
	ctx := diag.WithTrace(context.Background(), diag.NewTrace())
	started, err := svc.StartLogin(ctx, "cursor-agent", contract.GrantSpec{Scope: contract.ScopeSelected, Permissions: map[contract.PermissionArea]contract.PermissionLevel{contract.AreaStudio: contract.PermWrite, contract.AreaModels: contract.PermWrite}, Images: contract.ImgSafeImages})
	mustOKf(t, err, "StartLogin: %v", err)
	failIf(t, len(started.UserCode) != 9 || started.UserCode[4] != '-', "invalid userCode format: %q", started.UserCode)
	for _, forbidden := range []string{"0", "O", "1", "I"} {
		failIf(t, strings.Contains(started.UserCode, forbidden), "userCode %q contains ambiguous character %s", started.UserCode, forbidden)
	}
	pending, err := svc.ListPendingLogins(ctx)
	failIf(t, err != nil || len(pending) != 1, "expected 1 pending login, got %+v (%v)", pending, err)
	narrowed := contract.GrantSpec{Scope: contract.ScopeSelected, Permissions: map[contract.PermissionArea]contract.PermissionLevel{contract.AreaStudio: contract.PermWrite}, Images: contract.ImgSafeImages}
	approvedTok, err := svc.ApproveLogin(ctx, started.UserCode, &narrowed, nil)
	mustOKf(t, err, "ApproveLogin: %v", err)
	poll1, err := svc.PollLogin(ctx, started.RequestID)
	failIf(t, err != nil || poll1.State != contract.LoginApproved || !strings.HasPrefix(poll1.Plaintext, "cw_ag_"), "first PollLogin failed: %+v (%v)", poll1, err)
	poll2, err := svc.PollLogin(ctx, started.RequestID)
	failIf(t, err != nil || poll2.Plaintext != "", "expected empty plaintext on second PollLogin, got %+v (%v)", poll2, err)
	caller, err := svc.AuthenticateToken(ctx, poll1.Plaintext)
	mustOKf(t, err, "AuthenticateToken: %v", err)
	_, err = svc.Authorize(auth.WithOp(ctx, "models.delete"), caller, auth.Area(contract.AreaModels, contract.PermWrite), nil, "cli")
	proj := diag.Project(ctx, err)
	failIf(t, proj.Code != contract.ErrGrantRequired || proj.MissingPermission != "models:write" || !strings.Contains(proj.Suggestion, "workbench auth refresh --permission models:write"), "unexpected GRANT_REQUIRED projection: %+v", proj)
	colRef := contract.ResourceRef{Kind: contract.ResCollection, ID: "col_alpha"}
	_, err = svc.Authorize(auth.WithOp(ctx, "studio.edit"), caller, auth.Area(contract.AreaStudio, contract.PermWrite), &colRef, "cli")
	failIf(t, diag.CodeOf(err) != contract.ErrGrantRequired, "expected GRANT_REQUIRED on unshared selected resource, got %v", err)
	if _, err := svc.AddResource(ctx, approvedTok.ID, colRef); err != nil {
		t.Fatalf("AddResource 1: %v", err)
	}
	if _, err := svc.AddResource(ctx, approvedTok.ID, colRef); err != nil {
		t.Fatalf("AddResource 2 (idempotent): %v", err)
	}
	caller, _ = svc.AuthenticateToken(ctx, poll1.Plaintext)
	acc, err := svc.Authorize(auth.WithOp(ctx, "studio.edit"), caller, auth.Area(contract.AreaStudio, contract.PermWrite), &colRef, "cli")
	mustOKf(t, err, "Authorize shared studio write: %v", err)
	failIf(t, acc.WriteMode() != auth.WriteProposal || acc.IsOwner() || acc.Images() != contract.ImgSafeImages, "unexpected Access values: mode=%v owner=%v img=%v", acc.WriteMode(), acc.IsOwner(), acc.Images())
	audits, err := svc.ListAudit(ctx, approvedTok.ID, 20)
	failIf(t, err != nil || len(audits) < 3, "expected >=3 audit entries, got %+v (%v)", audits, err)
	snap := &memSnapshotter{state: map[string]string{"col_alpha": "Original Title"}, rev: map[string]string{"col_alpha": "rev_1"}}
	svc.RegisterSnapshotter(contract.ResCollection, snap)
	svc.BindProposalExecutor(func(_ context.Context, _ string, rawInput json.RawMessage) error {
		var in struct {
			Title string `json:"title"`
		}
		if err := json.Unmarshal(rawInput, &in); err != nil {
			return err
		}
		snap.mu.Lock()
		snap.state["col_alpha"] = in.Title
		snap.rev["col_alpha"] = "rev_2"
		snap.mu.Unlock()
		return nil
	})
	prop1, err := svc.OpenProposal(ctx, auth.OpenProposalReq{TokenID: approvedTok.ID, TokenName: approvedTok.Name, Op: "collection.rename", Input: json.RawMessage(`{"title":"Proposed V2"}`), Resource: colRef, Title: "Rename collection"})
	mustOKf(t, err, "OpenProposal 1: %v", err)
	prop2, err := svc.OpenProposal(ctx, auth.OpenProposalReq{TokenID: approvedTok.ID, TokenName: approvedTok.Name, Op: "collection.rename", Input: json.RawMessage(`{"title":"Conflicting V3"}`), Resource: colRef, Title: "Conflicting rename"})
	mustOKf(t, err, "OpenProposal 2: %v", err)
	diff1, err := svc.DiffProposal(ctx, prop1.ID)
	failIf(t, err != nil || diff1.HasConflict || len(diff1.Entries) != 1, "unexpected diff1: %+v (%v)", diff1, err)
	merged1, err := svc.MergeProposal(ctx, prop1.ID)
	failIf(t, err != nil || merged1.Status != contract.ProposalMerged || !merged1.CanRevert, "MergeProposal 1 failed: %+v (%v)", merged1, err)
	if _, err := svc.MergeProposal(ctx, prop2.ID); diag.CodeOf(err) != contract.ErrConflict {
		t.Fatalf("expected CONFLICT merging stale proposal, got %v", err)
	}
	reverted1, err := svc.RevertProposal(ctx, prop1.ID)
	failIf(t, err != nil || reverted1.CanRevert, "RevertProposal failed: %+v (%v)", reverted1, err)
	if curRev, _ := snap.Revision(ctx, "col_alpha"); curRev != "rev_1" {
		t.Fatalf("expected snapshot restored to rev_1, got %s", curRev)
	}
	eng.Publish(ctx, contract.StagedEvent{Event: contract.EventResourceDeleted{Resource: colRef}, Domains: []string{"studio"}, Resource: &colRef, Sensitivity: contract.SensMetadata})
	cleaned := false
	for i := 0; i < 40; i++ {
		tv, _ := svc.ViewToken(ctx, approvedTok.ID)
		if len(tv.Resources) == 0 {
			cleaned = true
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	failIfMsg(t, !cleaned, "expected EventResourceDeleted to auto-remove resource grant from token")
	if _, err := svc.OpenProposal(ctx, auth.OpenProposalReq{
		TokenID: approvedTok.ID, TokenName: approvedTok.Name, Op: "collection.rename",
		Input: json.RawMessage(`["not-an-object"]`), Resource: colRef,
	}); diag.CodeOf(err) != contract.ErrValidation {
		t.Fatalf("expected VALIDATION for non-object proposal input, got %v", err)
	}
	if _, err := svc.RevokeToken(ctx, approvedTok.ID); err != nil {
		t.Fatalf("RevokeToken: %v", err)
	}
	if _, err := svc.Authorize(ctx, caller, auth.Metadata(), nil, "cli"); diag.CodeOf(err) != contract.ErrUnauthorized {
		t.Fatalf("expected UNAUTHORIZED for mid-session revoked caller, got %v", err)
	}
	if _, err := svc.AuthenticateToken(ctx, poll1.Plaintext); diag.CodeOf(err) != contract.ErrUnauthorized {
		t.Fatalf("expected UNAUTHORIZED after revocation, got %v", err)
	}
}

func mustOK(t testing.TB, err error, args ...any) {
	t.Helper()
	if err != nil {
		t.Fatal(append([]any{err}, args...)...)
	}
}

func mustOKf(t testing.TB, err error, format string, args ...any) {
	t.Helper()
	if err != nil {
		t.Fatalf(format, args...)
	}
}

func failIf(t testing.TB, cond bool, format string, args ...any) {
	t.Helper()
	if cond {
		t.Fatalf(format, args...)
	}
}

func failIfMsg(t testing.TB, cond bool, args ...any) {
	t.Helper()
	if cond {
		t.Fatal(args...)
	}
}
