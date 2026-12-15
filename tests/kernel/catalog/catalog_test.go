package catalog_test

import (
	"bytes"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"encoding/json"
	"errors"
	"io"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type studioItemIn struct {
	CollectionID string `json:"collectionId"`
	Name         string `json:"name"`
}

type studioItemOut struct {
	Saved string `json:"saved"`
}

func TestCatalogDispatchProposalsProtectedSubscribeAndMedia(t *testing.T) {
	dir := t.TempDir()
	cfg, _ := config.Load(dir)
	stream, _ := diag.OpenStream(dir, diag.StreamLimits{})
	defer func() { _ = stream.Close() }()
	schema, _ := store.NewSchema(work.Schema(), auth.Schema())
	db, wp, err := store.Open(filepath.Join(dir, "cat.db"), schema, store.Limits{ReadPoolSize: 2})
	mustOK(t, err, err)
	defer func() {
		_ = db.Close()
		_ = wp.Close()
	}()
	eng := work.New(db, wp, stream, cfg)
	defer func() { _ = eng.Shutdown(context.Background()) }()
	cfg.BindCommitter(eng)
	authSvc := auth.New(db, eng, stream, cfg)
	defer authSvc.Close()
	cat := catalog.New(dir, eng, authSvc, cfg, stream)
	cat.RegisterSysOps()
	if got := len(cat.Descriptors()); got != 38 {
		t.Fatalf("expected 38 foundational sysops, got %d", got)
	}
	var studioApplied atomic.Int32
	catalog.Register(cat, catalog.Descriptor{
		Name:    "test.studio.rename",
		Summary: "Proposable studio mutation",
		Req:     auth.Area(contract.AreaStudio, contract.PermWrite),
		Risk:    catalog.RiskNormal,
		Resource: func(in any) *contract.ResourceRef {
			v := in.(studioItemIn)
			return &contract.ResourceRef{Kind: contract.ResCollection, ID: v.CollectionID}
		},
		Proposable: &catalog.ProposableSpec{
			Title: func(in any) string { return "Rename " + in.(studioItemIn).Name },
		},
	}, func(_ context.Context, _ *catalog.CallCtx, in studioItemIn) (studioItemOut, error) {
		studioApplied.Add(1)
		return studioItemOut{Saved: in.Name}, nil
	})
	var protectedRan atomic.Int32
	catalog.Register(cat, catalog.Descriptor{Name: "test.models.purge", Summary: "Protected high-risk operation", Req: auth.Area(contract.AreaModels, contract.PermWrite), Risk: catalog.RiskProtected}, func(_ context.Context, _ *catalog.CallCtx, _ catalog.EmptyInput) (catalog.AckOutput, error) {
		protectedRan.Add(1)
		return catalog.AckOutput{OK: true}, nil
	})
	ctx := context.Background()
	_, err = cat.Dispatch(ctx, auth.OwnerCaller(), "cli", "config.get", json.RawMessage(`{"key":"store.readPoolSize","bogus":1}`))
	var apiErr contract.APIError
	failIf(t, !errors.As(err, &apiErr) || apiErr.Code != contract.ErrValidation || apiErr.TraceID == "", "expected VALIDATION_ERROR APIError with traceId, got %#v", err)
	logged, _ := stream.Query(apiErr.TraceID)
	failIf(t, len(logged) != 1, "expected single-point LogFailure entry for trace %s, got %d", apiErr.TraceID, len(logged))
	minted, err := authSvc.CreateToken(ctx, auth.CreateTokenReq{Name: "agent-1", Grant: contract.GrantSpec{Scope: contract.ScopeAll, Permissions: map[contract.PermissionArea]contract.PermissionLevel{contract.AreaStudio: contract.PermWrite, contract.AreaModels: contract.PermWrite, contract.AreaAssets: contract.PermRead}, Images: contract.ImgMetadataOnly}})
	mustOK(t, err, err)
	tokCaller, err := authSvc.AuthenticateToken(ctx, minted.Plaintext)
	mustOK(t, err, err)
	propOut, err := cat.Dispatch(ctx, tokCaller, "cli", "test.studio.rename", json.RawMessage(`{"collectionId":"c1","name":"Hero"}`))
	mustOKf(t, err, "Dispatch proposable: %v", err)
	var intercept contract.ProposalInterceptResult
	if err := json.Unmarshal(propOut, &intercept); err != nil || intercept.Proposal == nil || intercept.Proposal.Number != 1 {
		t.Fatalf("expected ProposalInterceptResult #1, got %s (%v)", string(propOut), err)
	}
	failIfMsg(t, studioApplied.Load() != 0, "handler executed before proposal merge")
	if _, err := cat.Dispatch(ctx, auth.OwnerCaller(), "ui", "proposal.merge", json.RawMessage(`{"id":"1"}`)); err != nil {
		t.Fatalf("proposal.merge: %v", err)
	}
	failIf(t, studioApplied.Load() != 1, "expected handler executed once on merge, got %d", studioApplied.Load())
	protOut, err := cat.Dispatch(ctx, tokCaller, "cli", "test.models.purge", json.RawMessage(`{}`))
	mustOKf(t, err, "Dispatch protected: %v", err)
	var jv contract.JobView
	if err := json.Unmarshal(protOut, &jv); err != nil || jv.Status != contract.JobAwaitingApproval {
		t.Fatalf("expected awaitingApproval JobView, got %s (%v)", string(protOut), err)
	}
	failIfMsg(t, protectedRan.Load() != 0, "protected operation ran before owner approval")
	approveIn, _ := json.Marshal(map[string]any{"id": jv.ID})
	if _, err := cat.Dispatch(ctx, auth.OwnerCaller(), "ui", "job.approve", approveIn); err != nil {
		t.Fatalf("job.approve: %v", err)
	}
	for i := 0; i < 50 && protectedRan.Load() == 0; i++ {
		time.Sleep(20 * time.Millisecond)
	}
	failIfMsg(t, protectedRan.Load() != 1, "protected job did not execute after owner approval")
	subCtx, subCancel := context.WithCancel(ctx)
	defer subCancel()
	tokSub, err := cat.Subscribe(subCtx, tokCaller, "cli", 0)
	mustOKf(t, err, "Subscribe: %v", err)
	eng.Publish(ctx, contract.StagedEvent{Event: contract.EventLoginRequested{Request: contract.PendingLoginRequest{RequestID: "r1", UserCode: "ABCD-EFGH"}}, Domains: []string{"auth"}, Sensitivity: contract.SensOwnerOnly})
	eng.Publish(ctx, contract.StagedEvent{Event: contract.EventJobUpdated{Job: contract.JobView{ID: "job_preview", Status: contract.JobRunning, Progress: &contract.JobProgress{Kind: "run", Phase: "sampling", Step: 5, Total: 10, PreviewSHA: "deadbeef"}}}, Domains: []string{"jobs"}, Sensitivity: contract.SensSafeImage})
	received := <-tokSub
	ju, ok := received.Event.(contract.EventJobUpdated)
	failIf(t, !ok || ju.Job.ID != "job_preview", "expected EventJobUpdated (and OwnerOnly filtered out), got %#v", received.Event)
	failIf(t, ju.Job.Progress == nil || ju.Job.Progress.PreviewSHA != "", "expected PreviewSHA redacted for ImgMetadataOnly caller, got %+v", ju.Job.Progress)
	cat.RegisterMediaReader(contract.MediaBlob, func(_ context.Context, _ contract.MediaVariant, _ string) (*catalog.MediaStream, error) {
		return &catalog.MediaStream{Reader: io.NopCloser(strings.NewReader("png-bytes")), MimeType: "image/png", Area: contract.AreaAssets, Sensitivity: contract.SensSafeImage}, nil
	})
	if _, _, err := cat.ReadMedia(ctx, tokCaller, "cli", contract.MediaBlob, "abc"); diag.CodeOf(err) != contract.ErrGrantRequired {
		t.Fatalf("expected GRANT_REQUIRED reading SafeImage with ImgMetadataOnly token, got %v", err)
	}
	rc, mime, err := cat.ReadMedia(ctx, auth.OwnerCaller(), "ui", contract.MediaBlob, "abc")
	failIf(t, err != nil || mime != "image/png", "owner ReadMedia failed: mime=%s err=%v", mime, err)
	var buf bytes.Buffer
	_, _ = io.Copy(&buf, rc)
	_ = rc.Close()
	failIf(t, buf.String() != "png-bytes", "unexpected media content %q", buf.String())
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
