package colab

import (
	"bytes"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

type KeyPair struct {
	PrivatePEM    []byte
	AuthorizedKey []byte
	Fingerprint   string
}

func GenerateEd25519KeyPair(comment string) (KeyPair, error) {
	if strings.TrimSpace(comment) == "" {
		comment = "comfy-workbench"
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return KeyPair{}, diag.Wrap(err, contract.ErrInternal, "failed to generate ed25519 keypair", nil)
	}
	block, err := ssh.MarshalPrivateKey(priv, comment)
	if err != nil {
		return KeyPair{}, diag.Wrap(err, contract.ErrInternal, "failed to marshal openssh private key", nil)
	}
	sshPub, err := ssh.NewPublicKey(pub)
	if err != nil {
		return KeyPair{}, diag.Wrap(err, contract.ErrInternal, "failed to build ssh public key", nil)
	}
	authLine := append(bytes.TrimRight(ssh.MarshalAuthorizedKey(sshPub), "\r\n"), []byte(" "+strings.TrimSpace(comment)+"\n")...)
	return KeyPair{PrivatePEM: pem.EncodeToMemory(block), AuthorizedKey: authLine, Fingerprint: ssh.FingerprintSHA256(sshPub)}, nil
}

type TunnelConfig struct {
	SessionName      string
	LocalPort        int
	RemoteAddr       string
	SSHUser          string
	PrivateKeyPEM    []byte
	HostKeyCallback  ssh.HostKeyCallback
	ProxyPath        string
	ProxyArgs        []string
	ProxyEnv         []string
	WorkDir          string
	StartupTimeout   time.Duration
	CancelGrace      time.Duration
	StderrLimit      int
	StderrTailLines  int
	Max429Recoveries int
	On429Clear       func(ctx context.Context) (int, error)
}

type Tunnel struct {
	localPort  int
	remoteAddr string
	recoveries int
	cancel     context.CancelFunc
	ln         net.Listener
	sshClient  *ssh.Client
	stdioConn  net.Conn
	proc       *external.Proc
	connsMu    sync.Mutex
	conns      map[io.Closer]struct{}
	wg         sync.WaitGroup
	resOnce    sync.Once
	closeOnce  sync.Once
}

func spawnTask(wg *sync.WaitGroup, fn func()) {
	wg.Add(1)
	time.AfterFunc(0, func() {
		defer wg.Done()
		fn()
	})
}

func tailStderrLines(s string, maxLines int) string {
	if maxLines <= 0 || s == "" {
		return s
	}
	trimmed := strings.TrimRight(strings.ReplaceAll(s, "\r\n", "\n"), "\r\n")
	if trimmed == "" {
		return ""
	}
	lines := strings.Split(trimmed, "\n")
	if len(lines) > maxLines {
		lines = lines[len(lines)-maxLines:]
	}
	return strings.Join(lines, "\n")
}

func OpenTunnel(ctx context.Context, cfg TunnelConfig) (*Tunnel, error) {
	if len(cfg.PrivateKeyPEM) == 0 || strings.TrimSpace(cfg.ProxyPath) == "" || strings.TrimSpace(cfg.RemoteAddr) == "" {
		return nil, diag.NewFault(contract.ErrValidation, "private key, proxyPath, and remoteAddr are required for colab tunnel", nil)
	}
	signer, err := ssh.ParsePrivateKey(cfg.PrivateKeyPEM)
	if err != nil {
		return nil, diag.Wrap(err, contract.ErrValidation, "invalid openssh private key", nil)
	}
	remoteAddr := strings.TrimSpace(cfg.RemoteAddr)
	sshUser := strings.TrimSpace(cfg.SSHUser)
	if sshUser == "" {
		sshUser = "root"
	}
	hostKeyCB := cfg.HostKeyCallback
	if hostKeyCB == nil {
		hostKeyCB = ssh.InsecureIgnoreHostKey()
	}
	maxRecoveries := max(0, cfg.Max429Recoveries)
	var (
		tunCtx     context.Context
		tunCancel  context.CancelFunc
		proc       *external.Proc
		stdioConn  net.Conn
		sshClient  *ssh.Client
		recoveries int
	)
	for attempt := 0; attempt <= maxRecoveries; attempt++ {
		if ctx.Err() != nil {
			return nil, diag.Wrap(ctx.Err(), contract.ErrCancelled, "colab tunnel cancelled", nil)
		}
		tunCtx, tunCancel = context.WithCancel(ctx)
		proc, err = external.StartProc(tunCtx, external.ProcSpec{Path: cfg.ProxyPath, Args: append([]string(nil), cfg.ProxyArgs...), Dir: cfg.WorkDir, Env: append([]string(nil), cfg.ProxyEnv...), Grace: cfg.CancelGrace, StderrLimit: cfg.StderrLimit, StdinPipe: true, StdoutPipe: true})
		if err != nil {
			tunCancel()
			return nil, err
		}
		p := proc
		stdioConn = external.NewStdioConn(p.Stdout(), p.Stdin(), func() error { p.Kill(); return p.Wait() })
		if cfg.StartupTimeout > 0 {
			_ = stdioConn.SetDeadline(time.Now().Add(cfg.StartupTimeout))
		}
		stopHS := context.AfterFunc(tunCtx, func() { _ = stdioConn.Close() })
		clientConn, chans, reqs, hsErr := ssh.NewClientConn(stdioConn, remoteAddr, &ssh.ClientConfig{
			User: sshUser, Auth: []ssh.AuthMethod{ssh.PublicKeys(signer)}, HostKeyCallback: hostKeyCB, Timeout: cfg.StartupTimeout,
		})
		stopHS()
		_ = stdioConn.SetDeadline(time.Time{})
		if hsErr == nil && tunCtx.Err() != nil {
			_ = clientConn.Close()
			hsErr = tunCtx.Err()
		}
		if hsErr == nil {
			sshClient = ssh.NewClient(clientConn, chans, reqs)
			break
		}
		_ = stdioConn.Close()
		tunCancel()
		_ = proc.Wait()
		if ctx.Err() != nil {
			return nil, diag.Wrap(ctx.Err(), contract.ErrCancelled, "colab tunnel cancelled", nil)
		}
		stderrText := proc.Stderr()
		if isHTTP429Error(hsErr, stderrText) && attempt < maxRecoveries && cfg.On429Clear != nil {
			if _, clearErr := cfg.On429Clear(ctx); clearErr != nil {
				return nil, diag.Wrap(clearErr, contract.ErrUpstream, "failed to clear stale colab ssh sessions after HTTP 429", map[string]any{"session": cfg.SessionName})
			}
			recoveries++
			continue
		}
		return nil, diag.Wrap(hsErr, contract.ErrUpstream, fmt.Sprintf("colab ssh handshake failed: %v", hsErr), map[string]any{"session": cfg.SessionName, "stderr": tailStderrLines(stderrText, cfg.StderrTailLines)})
	}
	ln, boundPort, err := external.ListenLoopback(cfg.LocalPort)
	if err != nil {
		_ = sshClient.Close()
		_ = stdioConn.Close()
		tunCancel()
		_ = proc.Wait()
		return nil, diag.Wrap(err, contract.ErrUpstream, "failed to bind 127.0.0.1 loopback tunnel listener", nil)
	}
	t := &Tunnel{
		localPort: boundPort, remoteAddr: remoteAddr, recoveries: recoveries,
		cancel: tunCancel, ln: ln, sshClient: sshClient, stdioConn: stdioConn, proc: proc,
		conns: map[io.Closer]struct{}{},
	}
	spawnTask(&t.wg, func() { <-tunCtx.Done(); t.shutdownResources() })
	spawnTask(&t.wg, func() { t.acceptLoop(tunCtx) })
	return t, nil
}

func (t *Tunnel) LocalPort() int { return t.localPort }

func (t *Tunnel) BaseURL() string { return fmt.Sprintf("http://127.0.0.1:%d", t.localPort) }

func (t *Tunnel) Recoveries() int { return t.recoveries }

func (t *Tunnel) acceptLoop(ctx context.Context) {
	for {
		localConn, err := t.ln.Accept()
		if err != nil {
			return
		}
		if ctx.Err() != nil {
			_ = localConn.Close()
			return
		}
		t.trackConn(localConn, true)
		spawnTask(&t.wg, func() { t.forwardConn(ctx, localConn) })
	}
}

func (t *Tunnel) forwardConn(ctx context.Context, localConn net.Conn) {
	defer func() { t.trackConn(localConn, false); _ = localConn.Close() }()
	remoteConn, err := t.sshClient.Dial("tcp", t.remoteAddr)
	if err != nil {
		return
	}
	t.trackConn(remoteConn, true)
	defer func() { t.trackConn(remoteConn, false); _ = remoteConn.Close() }()
	done := make(chan struct{}, 2)
	var copyWG sync.WaitGroup
	spawnTask(&copyWG, func() { _, _ = io.Copy(remoteConn, localConn); done <- struct{}{} })
	spawnTask(&copyWG, func() { _, _ = io.Copy(localConn, remoteConn); done <- struct{}{} })
	select {
	case <-done:
	case <-ctx.Done():
	}
	_ = localConn.Close()
	_ = remoteConn.Close()
	copyWG.Wait()
}

func (t *Tunnel) trackConn(c io.Closer, add bool) {
	t.connsMu.Lock()
	if add {
		t.conns[c] = struct{}{}
	} else {
		delete(t.conns, c)
	}
	t.connsMu.Unlock()
}

func (t *Tunnel) shutdownResources() {
	t.resOnce.Do(func() {
		if t.ln != nil {
			_ = t.ln.Close()
		}
		t.connsMu.Lock()
		for c := range t.conns {
			_ = c.Close()
		}
		t.connsMu.Unlock()
		if t.sshClient != nil {
			_ = t.sshClient.Close()
		}
		if t.stdioConn != nil {
			_ = t.stdioConn.Close()
		}
		if t.proc != nil {
			_ = t.proc.Wait()
		}
	})
}

func (t *Tunnel) Close() error {
	t.closeOnce.Do(func() {
		t.cancel()
		t.shutdownResources()
		t.wg.Wait()
	})
	return nil
}

func isHTTP429Error(err error, stderrText string) bool {
	combined := stderrText
	if err != nil {
		combined += "\n" + err.Error()
	}
	lower := strings.ToLower(combined)
	return strings.Contains(combined, "429") ||
		strings.Contains(lower, "too many requests") ||
		strings.Contains(combined, "TOO_MANY_SESSIONS") ||
		strings.Contains(lower, "too many ssh") ||
		strings.Contains(lower, "already-active") ||
		strings.Contains(lower, "already active")
}
