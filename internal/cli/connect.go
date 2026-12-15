package cli

import (
	"cmp"
	"comfy-workbench/internal/config"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
	"comfy-workbench/internal/host"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const keyringTokenKey = "cli_token"

type PipeClient struct {
	conn    net.Conn
	caller  contract.CallerView
	writeMu sync.Mutex
	seq     atomic.Uint64
}

func (c *PipeClient) send(f contract.PipeFrame) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return host.WriteFrame(c.conn, f)
}

func (c *PipeClient) nextID(prefix string) string { return fmt.Sprintf("%s_%d", prefix, c.seq.Add(1)) }

func resolveHostLaunchTimeout(dataDir string) time.Duration {
	if trimmed := strings.TrimSpace(dataDir); trimmed != "" {
		if cfg, err := config.Load(trimmed); err == nil && cfg.Tuning().Cli.HostLaunchTimeout > 0 {
			return cfg.Tuning().Cli.HostLaunchTimeout
		}
	}
	if def := config.DefaultTuning().Cli.HostLaunchTimeout; def > 0 {
		return def
	}
	return 30 * time.Second
}

func resolveStoredToken(dataDir, explicitToken string, ephemeral bool) string {
	if t := cmp.Or(strings.TrimSpace(explicitToken), strings.TrimSpace(os.Getenv("WORKBENCH_TOKEN"))); t != "" {
		return t
	}
	val, _ := external.NewKeyring(dataDir, ephemeral).Get(keyringTokenKey)
	return strings.TrimSpace(val)
}

func siblingAppBinary() string {
	if override := strings.TrimSpace(os.Getenv("WORKBENCH_APP_BINARY")); override != "" {
		if st, err := os.Stat(override); err == nil && !st.IsDir() {
			return override
		}
	}
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	names := []string{"comfy-workbench", "Comfy Workbench"}
	if runtime.GOOS == "windows" {
		names = []string{"comfy-workbench.exe", "Comfy Workbench.exe"}
	}
	dir := filepath.Dir(exe)
	for _, name := range names {
		if p := filepath.Join(dir, name); func() bool { st, e := os.Stat(p); return e == nil && !st.IsDir() }() {
			return p
		}
	}
	return ""
}

func Connect(ctx context.Context, dataDir, token string, ephemeral bool, launchTimeout time.Duration) (*PipeClient, error) {
	return connectWithToken(ctx, dataDir, resolveStoredToken(dataDir, token, ephemeral), launchTimeout)
}

func dialTimeout(ctx context.Context, dataDir string, d time.Duration) (net.Conn, error) {
	dctx, cancel := context.WithTimeout(ctx, d)
	defer cancel()
	return external.DialPipe(dctx, dataDir)
}

func connectWithToken(ctx context.Context, dataDir, resolvedToken string, launchTimeout time.Duration) (*PipeClient, error) {
	if launchTimeout <= 0 {
		launchTimeout = resolveHostLaunchTimeout(dataDir)
	}
	conn, err := dialTimeout(ctx, dataDir, 1500*time.Millisecond)
	if err != nil {
		if appBin := siblingAppBinary(); appBin != "" {
			if _, spawnErr := external.StartProc(context.Background(), external.ProcSpec{Path: appBin, Args: []string{"--background", "--data-dir", dataDir}, Detached: true}); spawnErr == nil {
				for deadline := time.Now().Add(launchTimeout); time.Now().Before(deadline); {
					if ctx.Err() != nil {
						return nil, ctx.Err()
					}
					if conn, err = dialTimeout(ctx, dataDir, 500*time.Millisecond); err == nil {
						break
					}
					time.Sleep(100 * time.Millisecond)
				}
			}
		}
	}
	if err != nil {
		return nil, diag.WithSuggestion(diag.Wrap(err, contract.ErrWorkerUnavailable, "workbench host is not reachable", map[string]any{"dataDir": dataDir}), "", `run "workbench host" or open Comfy Workbench`, true)
	}
	if err := host.WriteFrame(conn, contract.PipeFrame{Type: contract.FrameHello, ID: "hello", Client: "workbench-cli", Build: contract.Build, Token: resolvedToken}); err != nil {
		_ = conn.Close()
		return nil, diag.Wrap(err, contract.ErrWorkerUnavailable, "failed to send hello frame", nil)
	}
	resp, err := host.ReadFrame(conn)
	if err != nil {
		_ = conn.Close()
		return nil, diag.Wrap(err, contract.ErrWorkerUnavailable, "failed to read welcome frame", nil)
	}
	if resp.Type == contract.FrameError && resp.Error != nil {
		_ = conn.Close()
		return nil, *resp.Error
	}
	if resp.Type != contract.FrameWelcome {
		_ = conn.Close()
		return nil, diag.NewFault(contract.ErrInternal, "unexpected handshake response frame", nil)
	}
	var cv contract.CallerView
	if resp.Caller != nil {
		cv = *resp.Caller
	}
	return &PipeClient{conn: conn, caller: cv}, nil
}

func (c *PipeClient) Close() error {
	if c == nil || c.conn == nil {
		return nil
	}
	return c.conn.Close()
}

func (c *PipeClient) startOp(ctx context.Context, frame contract.PipeFrame, closeOnCancel bool, errMsg string) (func() bool, error) {
	if err := c.send(frame); err != nil {
		return nil, diag.Wrap(err, contract.ErrWorkerUnavailable, errMsg, nil)
	}
	return context.AfterFunc(ctx, func() {
		_ = c.send(contract.PipeFrame{Type: contract.FrameCancel, ID: frame.ID})
		if closeOnCancel {
			_ = c.conn.Close()
		}
	}), nil
}

func (c *PipeClient) Call(ctx context.Context, op string, input any) (json.RawMessage, error) {
	rawIn := json.RawMessage(`{}`)
	if input != nil {
		if rm, ok := input.(json.RawMessage); ok {
			rawIn = rm
		} else {
			b, err := json.Marshal(input)
			if err != nil {
				return nil, err
			}
			rawIn = b
		}
	}
	id := c.nextID("req")
	stopCancel, err := c.startOp(ctx, contract.PipeFrame{Type: contract.FrameCall, ID: id, Op: op, Input: rawIn}, false, "pipe write failed")
	if err != nil {
		return nil, err
	}
	defer stopCancel()
	for {
		frame, err := host.ReadFrame(c.conn)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, diag.Wrap(err, contract.ErrWorkerUnavailable, "pipe read failed", nil)
		}
		if frame.ID != "" && frame.ID != id {
			continue
		}
		if frame.Type == contract.FrameError && frame.Error != nil {
			return nil, *frame.Error
		}
		if frame.Type == contract.FrameResult {
			return frame.Output, nil
		}
	}
}

func (c *PipeClient) Subscribe(ctx context.Context, fromSeq uint64, onEvent func(contract.TaggedEvent) error) error {
	id := c.nextID("sub")
	stopCancel, err := c.startOp(ctx, contract.PipeFrame{Type: contract.FrameSubscribe, ID: id, FromSeq: fromSeq}, true, "failed to subscribe on pipe")
	if err != nil {
		return err
	}
	defer stopCancel()
	for {
		frame, err := host.ReadFrame(c.conn)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) {
				return nil
			}
			return diag.Wrap(err, contract.ErrWorkerUnavailable, "event stream disconnected", nil)
		}
		switch frame.Type {
		case contract.FrameError:
			if frame.Error != nil {
				return *frame.Error
			}
			return diag.NewFault(contract.ErrInternal, "subscription error", nil)
		case contract.FrameResult:
			if frame.EOF {
				return nil
			}
		case contract.FrameEvent:
			if frame.Event != nil {
				if err := onEvent(*frame.Event); err != nil {
					return err
				}
			}
		default:
		}
	}
}

func (c *PipeClient) ReadMedia(ctx context.Context, variant contract.MediaVariant, sha256 string, dst io.Writer) (string, error) {
	id := c.nextID("media")
	stopCancel, err := c.startOp(ctx, contract.PipeFrame{Type: contract.FrameReadMedia, ID: id, Variant: variant, SHA256: sha256}, false, "failed to request media")
	if err != nil {
		return "", err
	}
	defer stopCancel()
	mimeType := ""
	for {
		frame, err := host.ReadFrame(c.conn)
		if err != nil {
			if ctx.Err() != nil {
				return mimeType, ctx.Err()
			}
			return mimeType, diag.Wrap(err, contract.ErrWorkerUnavailable, "media stream broken", nil)
		}
		if frame.Type == contract.FrameError && frame.Error != nil {
			return mimeType, *frame.Error
		}
		if frame.Type == contract.FrameChunk {
			mimeType = cmp.Or(frame.MimeType, mimeType)
			if frame.DataB64 != "" {
				chunk, err := base64.StdEncoding.DecodeString(frame.DataB64)
				if err != nil {
					return mimeType, err
				}
				if _, err := dst.Write(chunk); err != nil {
					return mimeType, err
				}
			}
			if frame.EOF {
				return mimeType, nil
			}
		}
	}
}
