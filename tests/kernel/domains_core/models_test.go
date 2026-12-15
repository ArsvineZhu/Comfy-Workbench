package domains_core_test

import (
	"bytes"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/domain/models"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type hfRewriteTransport struct {
	target *url.URL
	base   http.RoundTripper
}

func (t *hfRewriteTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	cloned := req.Clone(req.Context())
	cloned.URL.Scheme, cloned.URL.Host = t.target.Scheme, t.target.Host
	return t.base.RoundTrip(cloned)
}

func TestModelsProfilesDownloadResumeHFTokenAndSHARejection(t *testing.T) {
	payload := bytes.Repeat([]byte("SAFE_TENSORS_WEIGHT_BLOCK_"), 4096)
	sum := sha256.Sum256(payload)
	goodSHA := hex.EncodeToString(sum[:])
	var sawHFAuth, sawRange atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer hf_unit_test_token" {
			sawHFAuth.Store(true)
		}
		data := payload
		if strings.HasSuffix(r.URL.Path, "/corrupt.safetensors") {
			corrupt := append([]byte(nil), payload...)
			corrupt[len(corrupt)-1] ^= 0xff
			data = corrupt
		}
		if rng := r.Header.Get("Range"); strings.HasPrefix(rng, "bytes=") {
			if off, err := strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(rng, "bytes="), "-")); err == nil && off > 0 && off < len(data) {
				sawRange.Store(true)
				w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", off, len(data)-1, len(data)))
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(data[off:])
				return
			}
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
	}))
	defer srv.Close()
	srvURL, _ := url.Parse(srv.URL)
	env := newTestEnv(t, &http.Client{Transport: &hfRewriteTransport{target: srvURL, base: srv.Client().Transport}, Timeout: 10 * time.Second})
	owner := auth.OwnerCaller()
	profs := callOp[models.StageProfilesOutput](t, env.cat, owner, "models.stageProfiles", nil)
	for _, req := range []string{"minimal", "standard", "full", "noobai-vpred"} {
		if !slices.ContainsFunc(profs.Profiles, func(p contract.StageProfileView) bool { return p.Name == req }) {
			t.Fatalf("missing stage profile %q", req)
		}
	}
	vSpecs := callOp[models.VisionSpecsOutput](t, env.cat, owner, "models.visionSpecs", nil)
	for _, req := range []string{"pixai-tagger", "u2net", "yolo11-watermark"} {
		if !slices.ContainsFunc(vSpecs.Specs, func(s contract.VisionModelSpec) bool { return s.Key == req }) {
			t.Fatalf("missing vision spec %q", req)
		}
	}
	_ = callOp[contract.ModelEntry](t, env.cat, owner, "models.upsert", models.UpsertModelInput{
		Spec: contract.ModelSpec{
			ID: "hf_test_lora", Dest: "models/loras", SaveAs: "hf_test_lora.safetensors", Source: "hf",
			Group: "extra_loras", Tier: contract.TierStyleLora,
			URL: "https://huggingface.co/test-org/model/resolve/main/good.safetensors", Bytes: int64(len(payload)), SHA256: goodSHA,
		},
	})
	resolved, err := env.models.ResolveStageProfile(context.Background(), "noobai-vpred", []string{"required"}, []string{"hf_test_lora"})
	must(t, err)
	failIf(t, !slices.ContainsFunc(resolved.Models, func(m contract.ModelSpec) bool { return m.ID == "hf_test_lora" }), "expected explicit extraIDs to survive tier filtering, got %+v", resolved.Models)
	failIf(t, !slices.ContainsFunc(resolved.Models, func(m contract.ModelSpec) bool { return m.ID == "noobai_vpred_10" }), "expected explicit profile include noobai_vpred_10 to survive tier filtering, got %+v", resolved.Models)

	dstPath := filepath.Join(env.dir, "comfyui", "models", "loras", "hf_test_lora.safetensors")
	must(t, os.MkdirAll(filepath.Dir(dstPath), 0o700))
	must(t, os.WriteFile(dstPath+".part", payload[:1024], 0o600))
	dlJob := callOp[contract.JobView](t, env.cat, owner, "models.download", contract.ModelDownloadPayload{ID: "hf_test_lora"})
	if finalJob := waitForJobTerminal(t, env, dlJob.ID); finalJob.Status != contract.JobSucceeded || !sawHFAuth.Load() || !sawRange.Load() {
		t.Fatalf("download failed: status=%s hfAuth=%v range=%v err=%+v", finalJob.Status, sawHFAuth.Load(), sawRange.Load(), finalJob.Error)
	}
	verified := callOp[contract.ModelEntry](t, env.cat, owner, "models.verify", models.VerifyModelInput{ID: "hf_test_lora"})
	failIf(t, !verified.Spec.Installed || !verified.Spec.Verified || verified.Spec.SHA256 != goodSHA, "expected installed & verified model entry, got %+v", verified)
	_ = callOp[contract.ModelEntry](t, env.cat, owner, "models.upsert", models.UpsertModelInput{
		Spec: contract.ModelSpec{
			ID: "hf_corrupt_lora", Dest: "models/loras", SaveAs: "corrupt.safetensors", Source: "hf",
			Group: "extra_loras", Tier: contract.TierOptionalExtra,
			URL: "https://huggingface.co/test-org/model/resolve/main/corrupt.safetensors", Bytes: int64(len(payload)), SHA256: goodSHA,
		},
	})
	badJob := callOp[contract.JobView](t, env.cat, owner, "models.download", contract.ModelDownloadPayload{ID: "hf_corrupt_lora"})
	if badFinal := waitForJobTerminal(t, env, badJob.ID); badFinal.Status != contract.JobFailed {
		t.Fatalf("expected SHA-256 mismatch job failure, got %s", badFinal.Status)
	}
	badDst := filepath.Join(env.dir, "comfyui", "models", "loras", "corrupt.safetensors")
	if _, err := os.Stat(badDst); !os.IsNotExist(err) {
		t.Fatalf("corrupt destination must not exist: %v", err)
	}
	if _, err := os.Stat(badDst + ".part"); !os.IsNotExist(err) {
		t.Fatalf("corrupt .part must be removed: %v", err)
	}
	badEntry, err := env.models.GetModel(context.Background(), "hf_corrupt_lora")
	must(t, err)
	failIf(t, badEntry.Spec.Installed || badEntry.Spec.Verified, "corrupt model entry must not be marked installed or verified: %+v", badEntry)
}

func TestVisionSpecsDiskSizeBackfillAndDownloadDedup(t *testing.T) {
	gate := make(chan struct{})
	payload := bytes.Repeat([]byte("MODEL_WEIGHTS_"), 64)
	sum := sha256.Sum256(payload)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		<-gate
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payload)
	}))
	defer srv.Close()
	srvURL, _ := url.Parse(srv.URL)
	env := newTestEnv(t, &http.Client{Transport: &hfRewriteTransport{target: srvURL, base: srv.Client().Transport}, Timeout: 10 * time.Second})
	owner := auth.OwnerCaller()

	u2Path := filepath.Join(env.dir, "models", "vision", "u2net", "u2net.onnx")
	must(t, os.MkdirAll(filepath.Dir(u2Path), 0o700))
	must(t, os.WriteFile(u2Path, bytes.Repeat([]byte("u"), 1234), 0o600))
	specs := callOp[models.VisionSpecsOutput](t, env.cat, owner, "models.visionSpecs", nil)
	idx := slices.IndexFunc(specs.Specs, func(s contract.VisionModelSpec) bool { return s.Key == "u2net" })
	failIf(t, idx < 0 || !specs.Specs[idx].Installed || specs.Specs[idx].SizeBytes != 1234, "expected u2net disk size backfill & installed=true, got %+v", specs.Specs)

	_ = callOp[contract.ModelEntry](t, env.cat, owner, "models.upsert", models.UpsertModelInput{
		Spec: contract.ModelSpec{
			ID: "dedup_lora", Dest: "models/loras", SaveAs: "dedup_lora.safetensors", Source: "hf",
			Group: "extra_loras", Tier: contract.TierOptionalExtra,
			URL: "https://huggingface.co/test-org/model/resolve/main/dedup.safetensors", Bytes: int64(len(payload)), SHA256: hex.EncodeToString(sum[:]),
		},
	})
	first := callOp[contract.JobView](t, env.cat, owner, "models.download", contract.ModelDownloadPayload{ID: "dedup_lora"})
	second := callOp[contract.JobView](t, env.cat, owner, "models.download", contract.ModelDownloadPayload{ID: "dedup_lora"})
	close(gate)
	failIf(t, second.ID != first.ID, "expected duplicate active download to return existing job %s, got %s", first.ID, second.ID)
	final := waitForJobTerminal(t, env, first.ID)
	failIf(t, final.Status != contract.JobSucceeded, "expected dedup download to succeed, got %s", final.Status)
}

func waitForJobTerminal(t *testing.T, env *testEnv, id contract.JobID) contract.JobView {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		jv, err := env.work.View(context.Background(), id)
		must(t, err)
		if jv.Status.IsTerminal() {
			return jv
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for job %s", id)
	return contract.JobView{}
}
