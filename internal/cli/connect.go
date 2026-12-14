package cli

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"comfy-workbench/internal/external"
	"comfy-workbench/internal/host"
)

const keyringTokenKey = "cli_token"

type PipeClient struct {
	conn   net.Conn
	caller contract.CallerView
}

func resolveStoredToken(dataDir, explicitToken string, ephemeral bool) string {
	if t := strings.TrimSpace(explicitToken); t != "" {
		return t
	}
	if t := strings.TrimSpace(os.Getenv("WORKBENCH_TOKEN")); t != "" {
		return t
	}
	kr := external.NewKeyring(dataDir, ephemeral)
	if val, err := kr.Get(keyringTokenKey); err == nil {
		return strings.TrimSpace(val)
	}
	return ""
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
	dir := filepath.Dir(exe)
	candidates := []string{"Comfy Workbench"}
	if runtime.GOOS == "windows" {
		candidates = []string{"Comfy Workbench.exe"}
	}
	for _, name := range candidates {
		p := filepath.Join(dir, name)
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	return ""
}

func Connect(ctx context.Context, dataDir, token string, ephemeral bool, launchTimeout time.Duration) (*PipeClient, error) {
	if launchTimeout <= 0 {
		launchTimeout = 10 * time.Second
	}
	dialCtx, dialCancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	conn, err := external.DialPipe(dialCtx, dataDir)
	dialCancel()

	if err != nil {
		appBin := siblingAppBinary()
		if appBin != "" {
			_, spawnErr := external.StartProc(context.Background(), external.ProcSpec{
				Path:     appBin,
				Args:     []string{"--background", "--data-dir", dataDir},
				Detached: true,
			})
			if spawnErr == nil {
				deadline := time.Now().Add(launchTimeout)
				for time.Now().Before(deadline) {
					if ctx.Err() != nil {
						return nil, ctx.Err()
					}
					tryCtx, tryCancel := context.WithTimeout(ctx, 500*time.Millisecond)
					conn, err = external.DialPipe(tryCtx, dataDir)
					tryCancel()
					if err == nil {
						break
					}
					time.Sleep(100 * time.Millisecond)
				}
			}
		}
	}

	if err != nil {
		return nil, diag.WithSuggestion(
			diag.Wrap(err, contract.ErrWorkerUnavailable, "workbench host is not reachable", map[string]any{"dataDir": dataDir}),
			"", `run "workbench host" or open Comfy Workbench`, true,
		)
	}

	resolvedToken := resolveStoredToken(dataDir, token, ephemeral)
	if err := host.WriteFrame(conn, contract.PipeFrame{
		Type:   contract.FrameHello,
		ID:     "hello",
		Client: "workbench-cli",
		Build:  contract.Build,
		Token:  resolvedToken,
	}); err != nil {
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
	return &PipeClient{
		conn:   conn,
		caller: cv,
	}, nil
}

func (c *PipeClient) Close() error {
	if c == nil || c.conn == nil {
		return nil
	}
	return c.conn.Close()
}

func (c *PipeClient) Call(ctx context.Context, op string, input any) (json.RawMessage, error) {
	var rawIn json.RawMessage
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
	} else {
		rawIn = json.RawMessage(`{}`)
	}

	id := "req_" + time.Now().UTC().Format("150405.000000")
	if err := host.WriteFrame(c.conn, contract.PipeFrame{
		Type:  contract.FrameCall,
		ID:    id,
		Op:    op,
		Input: rawIn,
	}); err != nil {
		return nil, diag.Wrap(err, contract.ErrWorkerUnavailable, "pipe write failed", nil)
	}

	stopCancel := context.AfterFunc(ctx, func() {
		_ = host.WriteFrame(c.conn, contract.PipeFrame{
			Type: contract.FrameCancel,
			ID:   id,
		})
	})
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
	id := "sub_1"
	if err := host.WriteFrame(c.conn, contract.PipeFrame{
		Type:    contract.FrameSubscribe,
		ID:      id,
		FromSeq: fromSeq,
	}); err != nil {
		return diag.Wrap(err, contract.ErrWorkerUnavailable, "failed to subscribe on pipe", nil)
	}

	stopCancel := context.AfterFunc(ctx, func() {
		_ = host.WriteFrame(c.conn, contract.PipeFrame{
			Type: contract.FrameCancel,
			ID:   id,
		})
		_ = c.conn.Close()
	})
	defer stopCancel()

	for {
		frame, err := host.ReadFrame(c.conn)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) {
				// Host shut down cleanly while watching stream.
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
	id := "media_1"
	if err := host.WriteFrame(c.conn, contract.PipeFrame{
		Type:    contract.FrameReadMedia,
		ID:      id,
		Variant: variant,
		SHA256:  sha256,
	}); err != nil {
		return "", diag.Wrap(err, contract.ErrWorkerUnavailable, "failed to request media", nil)
	}

	stopCancel := context.AfterFunc(ctx, func() {
		_ = host.WriteFrame(c.conn, contract.PipeFrame{
			Type: contract.FrameCancel,
			ID:   id,
		})
	})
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
			if frame.MimeType != "" {
				mimeType = frame.MimeType
			}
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
