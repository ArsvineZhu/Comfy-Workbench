package domains_compute_test

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

type directTCPIPPayload struct {
	DestHost string
	DestPort uint32
	OrigHost string
	OrigPort uint32
}

func startInProcessSSHServer(t *testing.T) (string, func()) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	mustOK(t, err, err)
	hostSigner, err := ssh.NewSignerFromKey(priv)
	mustOK(t, err, err)
	sshCfg := &ssh.ServerConfig{
		NoClientAuth: true,
		PublicKeyCallback: func(_ ssh.ConnMetadata, _ ssh.PublicKey) (*ssh.Permissions, error) {
			return &ssh.Permissions{}, nil
		},
	}
	sshCfg.AddHostKey(hostSigner)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	mustOK(t, err, err)
	var wg sync.WaitGroup
	var connsMu sync.Mutex
	activeConns := make(map[io.Closer]struct{})
	track := func(c io.Closer) {
		connsMu.Lock()
		activeConns[c] = struct{}{}
		connsMu.Unlock()
	}
	untrack := func(c io.Closer) {
		connsMu.Lock()
		delete(activeConns, c)
		connsMu.Unlock()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			tcpConn, aErr := ln.Accept()
			if aErr != nil {
				return
			}
			track(tcpConn)
			wg.Add(1)
			go func(raw net.Conn) {
				defer wg.Done()
				defer untrack(raw)
				defer func() { _ = raw.Close() }()
				sConn, chans, reqs, sErr := ssh.NewServerConn(raw, sshCfg)
				if sErr != nil {
					return
				}
				track(sConn)
				defer untrack(sConn)
				defer func() { _ = sConn.Close() }()
				wg.Add(1)
				go func() {
					defer wg.Done()
					ssh.DiscardRequests(reqs)
				}()
				for newCh := range chans {
					if newCh.ChannelType() != "direct-tcpip" {
						_ = newCh.Reject(ssh.UnknownChannelType, "unsupported channel")
						continue
					}
					var p directTCPIPPayload
					if uErr := ssh.Unmarshal(newCh.ExtraData(), &p); uErr != nil {
						_ = newCh.Reject(ssh.Prohibited, "bad payload")
						continue
					}
					upConn, dErr := net.DialTimeout("tcp", net.JoinHostPort(p.DestHost, strconv.Itoa(int(p.DestPort))), 3*time.Second)
					if dErr != nil {
						_ = newCh.Reject(ssh.ConnectionFailed, dErr.Error())
						continue
					}
					ch, chReqs, cErr := newCh.Accept()
					if cErr != nil {
						_ = upConn.Close()
						continue
					}
					wg.Add(3)
					go func() { defer wg.Done(); ssh.DiscardRequests(chReqs) }()
					go func() {
						defer wg.Done()
						_, _ = io.Copy(upConn, ch)
						_ = upConn.Close()
					}()
					go func() {
						defer wg.Done()
						_, _ = io.Copy(ch, upConn)
						_ = ch.Close()
					}()
				}
			}(tcpConn)
		}
	}()
	stop := func() {
		_ = ln.Close()
		connsMu.Lock()
		for c := range activeConns {
			_ = c.Close()
		}
		connsMu.Unlock()
		wg.Wait()
	}
	return ln.Addr().String(), stop
}

func TestColabInteractivePromptNativeSSHTunnel429RecoveryAndLocalComfy(t *testing.T) {
	comfySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/system_stats" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"devices":[{"name":"NVIDIA A100-SXM4-40GB","type":"cuda","vram_total":42949672960,"vram_free":37580963840}]}`)
			return
		}
		http.NotFound(w, r)
	}))
	defer comfySrv.Close()
	parsedComfy, err := url.Parse(comfySrv.URL)
	mustOK(t, err, err)
	_, comfyPortStr, _ := net.SplitHostPort(parsedComfy.Host)
	comfyPort, _ := strconv.Atoi(comfyPortStr)
	sshAddr, stopSSH := startInProcessSSHServer(t)
	defer stopSSH()
	st := newIntegratedStack(t, DefaultVWOpts(), sshAddr)
	defer st.cleanup()
	ctx := context.Background()
	authStart, err := st.computeSvc.ColabAuthStart(ctx, auth.Access{})
	failIf(t, err != nil || authStart.FlowID == "", "ColabAuthStart: %+v err=%v", authStart, err)
	sessState, err := st.computeSvc.ColabAuthComplete(ctx, auth.Access{}, contract.ComputeColabAuthCompleteInput{FlowID: authStart.FlowID, Code: "oauth-ok"})
	failIf(t, err != nil || !sessState.Authenticated, "ColabAuthComplete: %+v err=%v", sessState, err)
	pf, err := st.computeSvc.Preflight(ctx, auth.Access{})
	failIf(t, err != nil || !pf.PythonReady || !pf.ColabAuthed, "Preflight failed: %+v err=%v", pf, err)
	upJob, err := st.computeSvc.ColabUp(ctx, auth.Access{}, contract.ComputeColabUpInput{SessionName: "sim-a100", GPU: "A100", StageProfile: "none", MountDrive: true})
	mustOKf(t, err, "ColabUp: %v", err)
	waitingView := waitJobStatus(t, st.eng, upJob.ID, contract.JobWaitingInput)
	failIf(t, waitingView.PendingPrompt == nil || !waitingView.PendingPrompt.ConfirmOnly || waitingView.PendingPrompt.Secret, "expected ConfirmOnly && !Secret PendingPrompt on waitingInput job, got %+v", waitingView)
	mustDoFmt(t, st.eng.SubmitInput(ctx, upJob.ID, waitingView.PendingPrompt.PromptID, ""), "SubmitInput: %v")
	waitJobStatus(t, st.eng, upJob.ID, contract.JobSucceeded)
	keyView, err := st.computeSvc.CreateSSHKey(ctx, auth.Access{}, contract.ComputeSshKeyInput{Overwrite: true})
	failIf(t, err != nil || keyView.Fingerprint == "", "CreateSSHKey: %+v err=%v", keyView, err)
	keyInfo, err := os.Stat(keyView.PrivateKeyPath)
	failIf(t, err != nil || (runtime.GOOS != "windows" && keyInfo.Mode().Perm() != 0o600), "expected 0600 ssh private key permissions, got %v err=%v", keyInfo.Mode().Perm(), err)
	marker429 := filepath.Join(st.simDir, "simulate_429_once")
	mustDo(t, os.WriteFile(marker429, []byte("1"), 0o600))
	tunView, err := st.computeSvc.ColabTunnel(ctx, auth.Access{}, contract.ComputeColabTunnelInput{SessionName: "sim-a100", RemoteAddr: parsedComfy.Host, SshKeyPath: keyView.PrivateKeyPath})
	mustOKf(t, err, "ColabTunnel failed: %v", err)
	failIf(t, tunView.Recoveries != 1 || tunView.LocalPort <= 0, "expected 1 HTTP 429 recovery and bound loopback port, got %+v", tunView)
	if _, statErr := os.Stat(marker429); !os.IsNotExist(statErr) {
		t.Fatal("expected colab.clear_ssh_sessions to clear simulate_429_once marker")
	}
	compSt, err := st.computeSvc.Status(ctx, auth.Access{})
	mustOKf(t, err, "Status: %v", err)
	var foundColab bool
	for _, inst := range compSt.Instances {
		if inst.ID == "colab" {
			foundColab = true
			failIf(t, !inst.Online || inst.GpuName != "NVIDIA A100-SXM4-40GB" || inst.TunnelState != "connected" || inst.VramTotalMiB != 40960, "unexpected tunneled colab status: %+v", inst)
		}
	}
	failIf(t, !foundColab, "colab instance missing from status: %+v", compSt)
	freeLn, err := net.Listen("tcp", "127.0.0.1:0")
	mustOK(t, err, err)
	localPort := freeLn.Addr().(*net.TCPAddr).Port
	_ = freeLn.Close()
	fakeComfy := filepath.Join(st.repoRoot, "tests", "sim", "fake_local_comfy.py")
	startIn := contract.ComputeLocalStartInput{
		PythonPath: "python3", MainPath: fakeComfy, Host: "127.0.0.1", Port: localPort,
		Env: append(os.Environ(), fmt.Sprintf("E2E_MOCK_COMFY_PORT=%d", comfyPort)),
	}
	firstLocal, err := st.computeSvc.LocalStart(ctx, auth.Access{}, startIn)
	if err != nil {
		t.Fatalf("LocalStart: %v", err)
	}
	dupLocal, dupErr := st.computeSvc.LocalStart(ctx, auth.Access{}, startIn)
	if dupErr != nil || dupLocal.BaseURL != firstLocal.BaseURL {
		t.Fatalf("expected idempotent LocalStart to reuse active child process (%+v), got %+v err=%v", firstLocal, dupLocal, dupErr)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		target, _ := st.computeSvc.ActiveTarget(ctx)
		if target.ID == "local" && target.Online {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	target, err := st.computeSvc.ActiveTarget(ctx)
	failIf(t, err != nil || !target.Online, "expected local ComfyUI online, got %+v err=%v", target, err)
	if _, err := st.computeSvc.LocalStop(ctx, auth.Access{}); err != nil {
		t.Fatalf("LocalStop: %v", err)
	}
	if _, err := st.computeSvc.ColabStop(ctx, auth.Access{}, contract.ComputeColabStopInput{SessionName: "sim-a100"}); err != nil {
		t.Fatalf("ColabStop: %v", err)
	}
}
