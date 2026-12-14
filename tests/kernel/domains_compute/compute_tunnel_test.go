package domains_compute_test

import (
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
	"strconv"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/contract"
)

type directTCPIPReq struct {
	DestHost string
	DestPort uint32
	OrigHost string
	OrigPort uint32
}

func startInProcessSSHServer(t *testing.T) (string, func()) {
	t.Helper()
	_, hostPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	hostSigner, err := ssh.NewSignerFromKey(hostPriv)
	if err != nil {
		t.Fatal(err)
	}
	sshCfg := &ssh.ServerConfig{
		PublicKeyCallback: func(_ ssh.ConnMetadata, _ ssh.PublicKey) (*ssh.Permissions, error) {
			return &ssh.Permissions{}, nil
		},
	}
	sshCfg.AddHostKey(hostSigner)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	var connsMu sync.Mutex
	activeConns := map[io.Closer]struct{}{}

	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			rawConn, err := ln.Accept()
			if err != nil {
				return
			}
			wg.Add(1)
			go func(c net.Conn) {
				defer wg.Done()
				sConn, chans, reqs, err := ssh.NewServerConn(c, sshCfg)
				if err != nil {
					_ = c.Close()
					return
				}
				connsMu.Lock()
				activeConns[sConn] = struct{}{}
				connsMu.Unlock()
				defer func() {
					connsMu.Lock()
					delete(activeConns, sConn)
					connsMu.Unlock()
					_ = sConn.Close()
				}()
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
					var req directTCPIPReq
					if err := ssh.Unmarshal(newCh.ExtraData(), &req); err != nil {
						_ = newCh.Reject(ssh.ConnectionFailed, err.Error())
						continue
					}
					target, err := net.DialTimeout("tcp", fmt.Sprintf("%s:%d", req.DestHost, req.DestPort), 3*time.Second)
					if err != nil {
						_ = newCh.Reject(ssh.ConnectionFailed, err.Error())
						continue
					}
					ch, chReqs, err := newCh.Accept()
					if err != nil {
						_ = target.Close()
						continue
					}
					wg.Add(1)
					go func() {
						defer wg.Done()
						ssh.DiscardRequests(chReqs)
					}()
					wg.Add(2)
					go func() {
						defer wg.Done()
						_, _ = io.Copy(target, ch)
						_ = target.Close()
					}()
					go func() {
						defer wg.Done()
						_, _ = io.Copy(ch, target)
						_ = ch.Close()
					}()
				}
			}(rawConn)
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
	if err != nil {
		t.Fatal(err)
	}
	_, comfyPortStr, _ := net.SplitHostPort(parsedComfy.Host)
	comfyPort, _ := strconv.Atoi(comfyPortStr)

	sshAddr, stopSSH := startInProcessSSHServer(t)
	defer stopSSH()

	st := newIntegratedStack(t, DefaultVWOpts(), sshAddr)
	defer st.cleanup()
	ctx := context.Background()

	// 1. OAuth flow + Preflight (DriverRelease field, zero version tokens).
	authStart, err := st.computeSvc.ColabAuthStart(ctx, auth.Access{})
	if err != nil || authStart.FlowID == "" {
		t.Fatalf("ColabAuthStart: %+v err=%v", authStart, err)
	}
	sessState, err := st.computeSvc.ColabAuthComplete(ctx, auth.Access{}, contract.ComputeColabAuthCompleteInput{FlowID: authStart.FlowID, Code: "oauth-ok"})
	if err != nil || !sessState.Authenticated {
		t.Fatalf("ColabAuthComplete: %+v err=%v", sessState, err)
	}
	pf, err := st.computeSvc.Preflight(ctx, auth.Access{})
	if err != nil || !pf.PythonReady || !pf.ColabAuthed {
		t.Fatalf("Preflight failed: %+v err=%v", pf, err)
	}

	// 2. compute.colab.up with MountDrive: true triggers $/prompt_request -> JobWaitingInput -> SubmitInput -> JobSucceeded.
	upJob, err := st.computeSvc.ColabUp(ctx, auth.Access{}, contract.ComputeColabUpInput{
		SessionName: "sim-a100", GPU: "A100", StageProfile: "none", MountDrive: true,
	})
	if err != nil {
		t.Fatalf("ColabUp: %v", err)
	}
	waitingView := waitJobStatus(t, st.eng, upJob.ID, contract.JobWaitingInput)
	if waitingView.PendingPrompt == nil || !waitingView.PendingPrompt.Secret {
		t.Fatalf("expected secret PendingPrompt on waitingInput job, got %+v", waitingView)
	}
	if err := st.eng.SubmitInput(ctx, upJob.ID, waitingView.PendingPrompt.PromptID, "4/0AeanS0-drive-verification"); err != nil {
		t.Fatalf("SubmitInput: %v", err)
	}
	waitJobStatus(t, st.eng, upJob.ID, contract.JobSucceeded)

	// 3. Pure-Go Ed25519 SSH keypair generation (0600 permissions) + HTTP 429 automatic recovery + live tunnel HTTP probe.
	keyView, err := st.computeSvc.CreateSSHKey(ctx, auth.Access{}, contract.ComputeSshKeyInput{Overwrite: true})
	if err != nil || keyView.Fingerprint == "" {
		t.Fatalf("CreateSSHKey: %+v err=%v", keyView, err)
	}
	keyInfo, err := os.Stat(keyView.PrivateKeyPath)
	if err != nil || keyInfo.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 ssh private key permissions, got %v err=%v", keyInfo.Mode().Perm(), err)
	}

	marker429 := filepath.Join(st.simDir, "simulate_429_once")
	if err := os.WriteFile(marker429, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	tunView, err := st.computeSvc.ColabTunnel(ctx, auth.Access{}, contract.ComputeColabTunnelInput{
		SessionName: "sim-a100", RemoteAddr: parsedComfy.Host, SshKeyPath: keyView.PrivateKeyPath,
	})
	if err != nil {
		t.Fatalf("ColabTunnel failed: %v", err)
	}
	if tunView.Recoveries != 1 || tunView.LocalPort <= 0 {
		t.Fatalf("expected 1 HTTP 429 recovery and bound loopback port, got %+v", tunView)
	}
	if _, statErr := os.Stat(marker429); !os.IsNotExist(statErr) {
		t.Fatal("expected colab.clear_ssh_sessions to clear simulate_429_once marker")
	}

	compSt, err := st.computeSvc.Status(ctx, auth.Access{})
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	var foundColab bool
	for _, inst := range compSt.Instances {
		if inst.ID == "colab" {
			foundColab = true
			if !inst.Online || inst.GpuName != "NVIDIA A100-SXM4-40GB" || inst.TunnelState != "connected" || inst.VramTotalMiB != 40960 {
				t.Fatalf("unexpected tunneled colab status: %+v", inst)
			}
		}
	}
	if !foundColab {
		t.Fatalf("colab instance missing from status: %+v", compSt)
	}

	// 4. Supervised local ComfyUI start/stop via fake_local_comfy.py and clean Colab stop.
	freeLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	localPort := freeLn.Addr().(*net.TCPAddr).Port
	_ = freeLn.Close()

	fakeComfy := filepath.Join(st.repoRoot, "tests", "sim", "fake_local_comfy.py")
	if _, err := st.computeSvc.LocalStart(ctx, auth.Access{}, contract.ComputeLocalStartInput{
		PythonPath: "python3", MainPath: fakeComfy, Host: "127.0.0.1", Port: localPort,
		Env: append(os.Environ(), fmt.Sprintf("E2E_MOCK_COMFY_PORT=%d", comfyPort)),
	}); err != nil {
		t.Fatalf("LocalStart: %v", err)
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
	if err != nil || !target.Online {
		t.Fatalf("expected local ComfyUI online, got %+v err=%v", target, err)
	}
	if _, err := st.computeSvc.LocalStop(ctx, auth.Access{}); err != nil {
		t.Fatalf("LocalStop: %v", err)
	}
	if _, err := st.computeSvc.ColabStop(ctx, auth.Access{}, contract.ComputeColabStopInput{SessionName: "sim-a100"}); err != nil {
		t.Fatalf("ColabStop: %v", err)
	}
}
