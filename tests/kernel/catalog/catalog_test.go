package catalog_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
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
	if err != nil {
		t.Fatal(err)
	}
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

	// Verify exact 38 foundational sysops registered.
	if got := len(cat.Descriptors()); got != 38 {
		t.Fatalf("expected 38 foundational sysops, got %d", got)
	}

	// Register a proposable studio mutation and a RiskProtected operation.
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
	catalog.Register(cat, catalog.Descriptor{
		Name:    "test.models.purge",
		Summary: "Protected high-risk operation",
		Req:     auth.Area(contract.AreaModels, contract.PermWrite),
		Risk:    catalog.RiskProtected,
	}, func(_ context.Context, _ *catalog.CallCtx, _ catalog.EmptyInput) (catalog.AckOutput, error) {
		protectedRan.Add(1)
		return catalog.AckOutput{OK: true}, nil
	})

	ctx := context.Background()

	// 1. Strict DisallowUnknownFields rejection + single-point diag logging.
	_, err = cat.Dispatch(ctx, auth.OwnerCaller(), "cli", "config.get", json.RawMessage(`{"key":"store.readPoolSize","bogus":1}`))
	var apiErr contract.APIError
	if !errors.As(err, &apiErr) || apiErr.Code != contract.ErrValidation || apiErr.TraceID == "" {
		t.Fatalf("expected VALIDATION_ERROR APIError with traceId, got %#v", err)
	}
	logged, _ := stream.Query(apiErr.TraceID)
	if len(logged) != 1 {
		t.Fatalf("expected single-point LogFailure entry for trace %s, got %d", apiErr.TraceID, len(logged))
	}

	// 2. Mint non-owner token with studio:write, models:write, metadataOnly images.
	minted, err := authSvc.CreateToken(ctx, auth.CreateTokenReq{
		Name: "agent-1",
		Grant: contract.GrantSpec{
			Scope: contract.ScopeAll,
			Permissions: map[contract.PermissionArea]contract.PermissionLevel{
				contract.AreaStudio: contract.PermWrite,
				contract.AreaModels: contract.PermWrite,
				contract.AreaAssets: contract.PermRead,
			},
			Images: contract.ImgMetadataOnly,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	tokCaller, err := authSvc.AuthenticateToken(ctx, minted.Plaintext)
	if err != nil {
		t.Fatal(err)
	}

	// Proposal interception: handler does NOT run until owner merges proposal.merge!
	propOut, err := cat.Dispatch(ctx, tokCaller, "cli", "test.studio.rename", json.RawMessage(`{"collectionId":"c1","name":"Hero"}`))
	if err != nil {
		t.Fatalf("Dispatch proposable: %v", err)
	}
	var intercept contract.ProposalInterceptResult
	if err := json.Unmarshal(propOut, &intercept); err != nil || intercept.Proposal == nil || intercept.Proposal.Number != 1 {
		t.Fatalf("expected ProposalInterceptResult #1, got %s (%v)", string(propOut), err)
	}
	if studioApplied.Load() != 0 {
		t.Fatal("handler executed before proposal merge")
	}

	if _, err := cat.Dispatch(ctx, auth.OwnerCaller(), "ui", "proposal.merge", json.RawMessage(`{"id":"1"}`)); err != nil {
		t.Fatalf("proposal.merge: %v", err)
	}
	if studioApplied.Load() != 1 {
		t.Fatalf("expected handler executed once on merge, got %d", studioApplied.Load())
	}

	// 3. Protected job interception: non-owner token enqueues awaitingApproval job!
	protOut, err := cat.Dispatch(ctx, tokCaller, "cli", "test.models.purge", json.RawMessage(`{}`))
	if err != nil {
		t.Fatalf("Dispatch protected: %v", err)
	}
	var jv contract.JobView
	if err := json.Unmarshal(protOut, &jv); err != nil || jv.Status != contract.JobAwaitingApproval {
		t.Fatalf("expected awaitingApproval JobView, got %s (%v)", string(protOut), err)
	}
	if protectedRan.Load() != 0 {
		t.Fatal("protected operation ran before owner approval")
	}

	// Owner approves job -> runs handler!
	approveIn, _ := json.Marshal(map[string]any{"id": jv.ID})
	if _, err := cat.Dispatch(ctx, auth.OwnerCaller(), "ui", "job.approve", approveIn); err != nil {
		t.Fatalf("job.approve: %v", err)
	}
	for i := 0; i < 50 && protectedRan.Load() == 0; i++ {
		time.Sleep(20 * time.Millisecond)
	}
	if protectedRan.Load() != 1 {
		t.Fatal("protected job did not execute after owner approval")
	}

	// 4. Subscribe filtering & PreviewSHA redaction for ImgMetadataOnly token.
	subCtx, subCancel := context.WithCancel(ctx)
	defer subCancel()
	tokSub, err := cat.Subscribe(subCtx, tokCaller, "cli", 0)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}

	// OwnerOnly event must NOT reach tokSub; JobUpdated with PreviewSHA must have PreviewSHA redacted!
	eng.Publish(ctx, contract.StagedEvent{
		Event: contract.EventLoginRequested{
			Request: contract.PendingLoginRequest{RequestID: "r1", UserCode: "ABCD-EFGH"},
		},
		Domains:     []string{"auth"},
		Sensitivity: contract.SensOwnerOnly,
	})
	eng.Publish(ctx, contract.StagedEvent{
		Event: contract.EventJobUpdated{
			Job: contract.JobView{
				ID:     "job_preview",
				Status: contract.JobRunning,
				Progress: &contract.JobProgress{
					Kind:       "run",
					Phase:      "sampling",
					Step:       5,
					Total:      10,
					PreviewSHA: "deadbeef",
				},
			},
		},
		Domains:     []string{"jobs"},
		Sensitivity: contract.SensSafeImage,
	})

	received := <-tokSub
	ju, ok := received.Event.(contract.EventJobUpdated)
	if !ok || ju.Job.ID != "job_preview" {
		t.Fatalf("expected EventJobUpdated (and OwnerOnly filtered out), got %#v", received.Event)
	}
	if ju.Job.Progress == nil || ju.Job.Progress.PreviewSHA != "" {
		t.Fatalf("expected PreviewSHA redacted for ImgMetadataOnly caller, got %+v", ju.Job.Progress)
	}

	// 5. ReadMedia enforces ImageLevel.
	cat.RegisterMediaReader(contract.MediaBlob, func(_ context.Context, _ contract.MediaVariant, _ string) (*catalog.MediaStream, error) {
		return &catalog.MediaStream{
			Reader:      io.NopCloser(strings.NewReader("png-bytes")),
			MimeType:    "image/png",
			Area:        contract.AreaAssets,
			Sensitivity: contract.SensSafeImage,
		}, nil
	})
	if _, _, err := cat.ReadMedia(ctx, tokCaller, "cli", contract.MediaBlob, "abc"); diag.CodeOf(err) != contract.ErrGrantRequired {
		t.Fatalf("expected GRANT_REQUIRED reading SafeImage with ImgMetadataOnly token, got %v", err)
	}
	rc, mime, err := cat.ReadMedia(ctx, auth.OwnerCaller(), "ui", contract.MediaBlob, "abc")
	if err != nil || mime != "image/png" {
		t.Fatalf("owner ReadMedia failed: mime=%s err=%v", mime, err)
	}
	var buf bytes.Buffer
	_, _ = io.Copy(&buf, rc)
	_ = rc.Close()
	if buf.String() != "png-bytes" {
		t.Fatalf("unexpected media content %q", buf.String())
	}
}
