package domains_compute_test

import (
	"archive/tar"
	"comfy-workbench/internal/adapter/colab"
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"compress/gzip"
	"context"
	"errors"
	"image/color"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestColabTunnelContextCancelZeroGoroutineLeaksAndAlreadyActive429Recovery(t *testing.T) {
	func() {
		echoSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "ok")
		}))
		defer echoSrv.Close()
		parsedEcho, _ := url.Parse(echoSrv.URL)
		sshAddr, stopSSH := startInProcessSSHServer(t)
		defer stopSSH()
		kp, err := colab.GenerateEd25519KeyPair("cancel-test")
		mustOK(t, err, err)
		tmpDir := t.TempDir()
		marker := filepath.Join(tmpDir, "fail_already_active")
		mustDo(t, os.WriteFile(marker, []byte("1"), 0o600))
		proxyPy := filepath.Join(tmpDir, "proxy.py")
		script := strings.Join([]string{
			"import os, socket, sys, threading", "marker = sys.argv[1]", "target = sys.argv[2]", "if os.path.exists(marker):", "    sys.stderr.write('colab proxy error: ssh slot already-active (limit reached)\\n')", "    sys.stderr.flush()", "    sys.exit(1)", "host, port = target.split(':')", "sock = socket.create_connection((host, int(port)))", "def c2s():", "    while True:", "        d = sys.stdin.buffer.read1(4096)", "        if not d:",
			"            try: sock.shutdown(socket.SHUT_WR)", "            except OSError: pass", "            return", "        sock.sendall(d)", "t = threading.Thread(target=c2s, daemon=True)", "t.start()", "try:", "    while True:", "        d = sock.recv(4096)", "        if not d: break", "        sys.stdout.buffer.write(d)", "        sys.stdout.buffer.flush()", "except OSError:", "    pass",
		}, "\n")
		mustDo(t, os.WriteFile(proxyPy, []byte(script), 0o600))
		var cleared atomic.Int32
		tunCtx, tunCancel := context.WithCancel(context.Background())
		tun, err := colab.OpenTunnel(tunCtx, colab.TunnelConfig{
			SessionName:      "cancel-leak-test",
			RemoteAddr:       parsedEcho.Host,
			PrivateKeyPEM:    kp.PrivatePEM,
			ProxyPath:        "python3",
			ProxyArgs:        []string{proxyPy, marker, sshAddr},
			StartupTimeout:   5 * time.Second,
			CancelGrace:      time.Second,
			StderrLimit:      16 << 10,
			Max429Recoveries: 1,
			On429Clear: func(_ context.Context) (int, error) {
				cleared.Add(1)
				_ = os.Remove(marker)
				return 1, nil
			},
		})
		if err != nil {
			tunCancel()
			t.Fatalf("OpenTunnel failed: %v", err)
		}
		if tun.Recoveries() != 1 || cleared.Load() != 1 {
			tunCancel()
			_ = tun.Close()
			t.Fatalf("expected 1 already-active recovery, got recoveries=%d cleared=%d", tun.Recoveries(), cleared.Load())
		}
		resp, err := http.Get(tun.BaseURL() + "/health")
		if err != nil {
			tunCancel()
			_ = tun.Close()
			t.Fatalf("HTTP GET through tunnel failed: %v", err)
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		tunCancel()
		for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(25 * time.Millisecond) {
			if _, dialErr := http.Get(tun.BaseURL() + "/health"); dialErr != nil {
				return
			}
		}
		t.Fatal("expected tunnel listener to close automatically upon parent context cancellation")
	}()
	func() {
		st := newIntegratedStack(t, DefaultVWOpts(), "127.0.0.1:9")
		defer st.cleanup()
		ctx := context.Background()
		for _, badName := range []string{"..", "../escape", "foo/bar", "foo\\bar", "a..b"} {
			if _, err := st.trainSvc.CreateProject(ctx, auth.Access{}, contract.LoraCreateProjectInput{
				Name: badName, Preset: "lora", BaseModel: "wai.safetensors", PredictionType: "eps",
			}); diag.CodeOf(err) != contract.ErrValidation {
				t.Fatalf("expected CreateProject(%q) VALIDATION_ERROR, got %v", badName, err)
			}
			if _, err := st.computeSvc.CreateSSHKey(ctx, auth.Access{}, contract.ComputeSshKeyInput{KeyName: badName}); diag.CodeOf(err) != contract.ErrValidation {
				t.Fatalf("expected CreateSSHKey(%q) VALIDATION_ERROR, got %v", badName, err)
			}
		}
		_, err := st.trainSvc.CreateProject(ctx, auth.Access{}, contract.LoraCreateProjectInput{Name: "safe_proj", Preset: "lora", BaseModel: "wai.safetensors", PredictionType: "eps"})
		mustOK(t, err, err)
		imgSHA := putPNGBlob(t, st.blobs, makeSyntheticPNG(t, 512, 512, color.NRGBA{R: 30, G: 60, B: 90, A: 255}, color.NRGBA{R: 70, G: 100, B: 130, A: 255}, ""))
		if _, err := st.trainSvc.BatchUpsertItems(ctx, auth.Access{}, contract.LoraBatchUpsertItemsInput{
			ProjectName: "safe_proj",
			Items:       []contract.LoraItemSeed{{SHA256: imgSHA, GroupFolder: "../bad"}},
		}); diag.CodeOf(err) != contract.ErrValidation {
			t.Fatalf("expected GroupFolder traversal rejection, got %v", err)
		}
		_, err = st.trainSvc.BatchUpsertItems(ctx, auth.Access{}, contract.LoraBatchUpsertItemsInput{ProjectName: "safe_proj", Items: []contract.LoraItemSeed{{SHA256: imgSHA, GroupFolder: "default", CaptionOverride: "1girl"}}})
		mustOK(t, err, err)
		if _, err := st.trainSvc.Prepare(ctx, auth.Access{}, contract.LoraPrepareInput{
			ProjectName: "safe_proj", OutputDir: st.dir + "/../escape_out",
		}); diag.CodeOf(err) != contract.ErrValidation {
			t.Fatalf("expected Prepare '..' OutputDir rejection, got %v", err)
		}
		minted, err := st.authSvc.CreateToken(ctx, auth.CreateTokenReq{Name: "lora-prep-agent", Grant: contract.GrantSpec{Scope: contract.ScopeAll, Permissions: map[contract.PermissionArea]contract.PermissionLevel{contract.AreaLora: contract.PermWrite}, Images: contract.ImgSafeImages}})
		mustOK(t, err, err)
		agentCaller, err := st.authSvc.AuthenticateToken(ctx, minted.Plaintext)
		mustOK(t, err, err)
		outsideOut := t.TempDir()
		_, escapeErr := st.cat.Dispatch(ctx, agentCaller, "cli", "lora.prepare", []byte(`{"projectName":"safe_proj","outputDir":`+`"`+filepath.ToSlash(outsideOut)+`"}`))
		var apiErr contract.APIError
		failIf(t, !errors.As(escapeErr, &apiErr) || apiErr.Code != contract.ErrValidation, "expected non-owner Prepare outside managed training dir to fail with VALIDATION_ERROR, got %v", escapeErr)
		upJob, err := st.computeSvc.ColabUp(ctx, auth.Access{}, contract.ComputeColabUpInput{SessionName: "tar-check", GPU: "A100", StageProfile: "none"})
		mustOK(t, err, err)
		waitJobStatus(t, st.eng, upJob.ID, contract.JobSucceeded)
		for range 2 {
			tj, tErr := st.trainSvc.StartColabTrain(ctx, auth.Access{}, contract.LoraColabTrainInput{ProjectName: "safe_proj", SessionName: "tar-check", VramMiB: 24000})
			failIfMsg(t, tErr != nil, tErr)
			waitJobStatus(t, st.eng, tj.ID, contract.JobSucceeded)
		}
		tarPath := filepath.Join(st.dir, "training", "safe_proj", "dataset_bundle.tar.gz")
		tf, err := os.Open(tarPath)
		mustOK(t, err, err)
		defer func() { _ = tf.Close() }()
		gzr, err := gzip.NewReader(tf)
		mustOK(t, err, err)
		defer func() { _ = gzr.Close() }()
		tr := tar.NewReader(gzr)
		for {
			hdr, err := tr.Next()
			if errors.Is(err, io.EOF) {
				break
			}
			mustOK(t, err, err)
			failIf(t, strings.HasSuffix(hdr.Name, "dataset_bundle.tar.gz"), "dataset_bundle.tar.gz recursively included itself: %s", hdr.Name)
		}
	}()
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

func mustDo(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func mustDoFmt(t testing.TB, err error, format string) {
	t.Helper()
	if err != nil {
		t.Fatalf(format, err)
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
