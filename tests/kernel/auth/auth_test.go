package auth_test

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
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
	if err != nil {
		t.Fatal(err)
	}
	stream, err := diag.OpenStream(dir, diag.StreamLimits{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = stream.Close() }()

	schema, err := store.NewSchema(work.Schema(), auth.Schema())
	if err != nil {
		t.Fatal(err)
	}
	db, wp, err := store.Open(filepath.Join(dir, "auth.db"), schema, store.Limits{ReadPoolSize: 2})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = db.Close()
		_ = wp.Close()
	}()

	eng := work.New(db, wp, stream, cfg)
	defer func() { _ = eng.Shutdown(context.Background()) }()

	svc := auth.New(db, eng, stream, cfg)
	defer svc.Close()

	ctx := diag.WithTrace(context.Background(), diag.NewTrace())

	// 1. Device login flow: verify ABCD-EFGH alphabet excludes 0, O, 1, I and single-use plaintext poll.
	started, err := svc.StartLogin(ctx, "cursor-agent", contract.GrantSpec{
		Scope: contract.ScopeSelected,
		Permissions: map[contract.PermissionArea]contract.PermissionLevel{
			contract.AreaStudio: contract.PermWrite,
			contract.AreaModels: contract.PermWrite,
		},
		Images: contract.ImgSafeImages,
	})
	if err != nil {
		t.Fatalf("StartLogin: %v", err)
	}
	if len(started.UserCode) != 9 || started.UserCode[4] != '-' {
		t.Fatalf("invalid userCode format: %q", started.UserCode)
	}
	for _, forbidden := range []string{"0", "O", "1", "I"} {
		if strings.Contains(started.UserCode, forbidden) {
			t.Fatalf("userCode %q contains ambiguous character %s", started.UserCode, forbidden)
		}
	}

	pending, err := svc.ListPendingLogins(ctx)
	if err != nil || len(pending) != 1 {
		t.Fatalf("expected 1 pending login, got %+v (%v)", pending, err)
	}

	// Owner approves with narrowed grant (drops models:write).
	narrowed := contract.GrantSpec{
		Scope: contract.ScopeSelected,
		Permissions: map[contract.PermissionArea]contract.PermissionLevel{
			contract.AreaStudio: contract.PermWrite,
		},
		Images: contract.ImgSafeImages,
	}
	approvedTok, err := svc.ApproveLogin(ctx, started.UserCode, &narrowed, nil)
	if err != nil {
		t.Fatalf("ApproveLogin: %v", err)
	}

	poll1, err := svc.PollLogin(ctx, started.RequestID)
	if err != nil || poll1.State != contract.LoginApproved || !strings.HasPrefix(poll1.Plaintext, "cw_ag_") {
		t.Fatalf("first PollLogin failed: %+v (%v)", poll1, err)
	}
	// Second PollLogin MUST NOT return plaintext again!
	poll2, err := svc.PollLogin(ctx, started.RequestID)
	if err != nil || poll2.Plaintext != "" {
		t.Fatalf("expected empty plaintext on second PollLogin, got %+v (%v)", poll2, err)
	}

	caller, err := svc.AuthenticateToken(ctx, poll1.Plaintext)
	if err != nil {
		t.Fatalf("AuthenticateToken: %v", err)
	}

	// 2. Authorize checks: models:write was narrowed away -> GRANT_REQUIRED + refresh suggestion.
	_, err = svc.Authorize(auth.WithOp(ctx, "models.delete"), caller, auth.Area(contract.AreaModels, contract.PermWrite), nil, "cli")
	proj := diag.Project(ctx, err)
	if proj.Code != contract.ErrGrantRequired || proj.MissingPermission != "models:write" || !strings.Contains(proj.Suggestion, "workbench auth refresh --permission models:write") {
		t.Fatalf("unexpected GRANT_REQUIRED projection: %+v", proj)
	}

	// Unshared resource -> GRANT_REQUIRED with share hint.
	colRef := contract.ResourceRef{Kind: contract.ResCollection, ID: "col_alpha"}
	_, err = svc.Authorize(auth.WithOp(ctx, "studio.edit"), caller, auth.Area(contract.AreaStudio, contract.PermWrite), &colRef, "cli")
	if diag.CodeOf(err) != contract.ErrGrantRequired {
		t.Fatalf("expected GRANT_REQUIRED on unshared selected resource, got %v", err)
	}

	// Idempotent AddResource + re-authenticate -> allowed with WriteProposal!
	if _, err := svc.AddResource(ctx, approvedTok.ID, colRef); err != nil {
		t.Fatalf("AddResource 1: %v", err)
	}
	if _, err := svc.AddResource(ctx, approvedTok.ID, colRef); err != nil {
		t.Fatalf("AddResource 2 (idempotent): %v", err)
	}
	caller, _ = svc.AuthenticateToken(ctx, poll1.Plaintext)
	acc, err := svc.Authorize(auth.WithOp(ctx, "studio.edit"), caller, auth.Area(contract.AreaStudio, contract.PermWrite), &colRef, "cli")
	if err != nil {
		t.Fatalf("Authorize shared studio write: %v", err)
	}
	if acc.WriteMode() != auth.WriteProposal || acc.IsOwner() || acc.Images() != contract.ImgSafeImages {
		t.Fatalf("unexpected Access values: mode=%v owner=%v img=%v", acc.WriteMode(), acc.IsOwner(), acc.Images())
	}

	// Verify audit log entries recorded.
	audits, err := svc.ListAudit(ctx, approvedTok.ID, 20)
	if err != nil || len(audits) < 3 {
		t.Fatalf("expected >=3 audit entries, got %+v (%v)", audits, err)
	}

	// 3. Proposals lifecycle: Open -> Diff -> Conflict detection -> Merge -> Revert.
	snap := &memSnapshotter{
		state: map[string]string{"col_alpha": "Original Title"},
		rev:   map[string]string{"col_alpha": "rev_1"},
	}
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

	prop1, err := svc.OpenProposal(ctx, auth.OpenProposalReq{
		TokenID:   approvedTok.ID,
		TokenName: approvedTok.Name,
		Op:        "collection.rename",
		Input:     json.RawMessage(`{"title":"Proposed V2"}`),
		Resource:  colRef,
		Title:     "Rename collection",
	})
	if err != nil {
		t.Fatalf("OpenProposal 1: %v", err)
	}
	prop2, err := svc.OpenProposal(ctx, auth.OpenProposalReq{
		TokenID:   approvedTok.ID,
		TokenName: approvedTok.Name,
		Op:        "collection.rename",
		Input:     json.RawMessage(`{"title":"Conflicting V3"}`),
		Resource:  colRef,
		Title:     "Conflicting rename",
	})
	if err != nil {
		t.Fatalf("OpenProposal 2: %v", err)
	}

	diff1, err := svc.DiffProposal(ctx, prop1.ID)
	if err != nil || diff1.HasConflict || len(diff1.Entries) != 1 {
		t.Fatalf("unexpected diff1: %+v (%v)", diff1, err)
	}

	merged1, err := svc.MergeProposal(ctx, prop1.ID)
	if err != nil || merged1.Status != contract.ProposalMerged || !merged1.CanRevert {
		t.Fatalf("MergeProposal 1 failed: %+v (%v)", merged1, err)
	}

	// Second proposal opened at rev_1 must now CONFLICT because resource advanced to rev_2!
	if _, err := svc.MergeProposal(ctx, prop2.ID); diag.CodeOf(err) != contract.ErrConflict {
		t.Fatalf("expected CONFLICT merging stale proposal, got %v", err)
	}

	// Revert merged proposal restores snapshot!
	reverted1, err := svc.RevertProposal(ctx, prop1.ID)
	if err != nil || reverted1.CanRevert {
		t.Fatalf("RevertProposal failed: %+v (%v)", reverted1, err)
	}
	if curRev, _ := snap.Revision(ctx, "col_alpha"); curRev != "rev_1" {
		t.Fatalf("expected snapshot restored to rev_1, got %s", curRev)
	}

	// 4. EventResourceDeleted auto-cleans agent_token_resources!
	eng.Publish(ctx, contract.StagedEvent{
		Event:       contract.EventResourceDeleted{Resource: colRef},
		Domains:     []string{"studio"},
		Resource:    &colRef,
		Sensitivity: contract.SensMetadata,
	})
	cleaned := false
	for i := 0; i < 40; i++ {
		tv, _ := svc.ViewToken(ctx, approvedTok.ID)
		if len(tv.Resources) == 0 {
			cleaned = true
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !cleaned {
		t.Fatal("expected EventResourceDeleted to auto-remove resource grant from token")
	}

	// Non-object proposal JSON must be rejected with VALIDATION.
	if _, err := svc.OpenProposal(ctx, auth.OpenProposalReq{
		TokenID: approvedTok.ID, TokenName: approvedTok.Name, Op: "collection.rename",
		Input: json.RawMessage(`["not-an-object"]`), Resource: colRef,
	}); diag.CodeOf(err) != contract.ErrValidation {
		t.Fatalf("expected VALIDATION for non-object proposal input, got %v", err)
	}

	// Revoke token rejects BOTH subsequent AuthenticateToken AND already-authenticated live Caller!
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
