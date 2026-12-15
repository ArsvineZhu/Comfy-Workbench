//go:build windows

package external

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func windowsPipePath(dataDir string) (string, error) {
	abs, err := filepath.Abs(dataDir)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(strings.ToLower(filepath.Clean(abs))))
	return fmt.Sprintf(`\\.\pipe\comfy-workbench-%x`, sum[:6]), nil
}

func currentUserSDDL() (string, error) {
	var tok windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_QUERY, &tok); err != nil {
		return "", err
	}
	defer func() { _ = tok.Close() }()
	tu, err := tok.GetTokenUser()
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("D:P(A;;GA;;;%s)", tu.User.Sid.String()), nil
}

func ListenPipe(dataDir string) (net.Listener, string, error) {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, "", diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create data directory", nil)
	}
	pipePath, err := windowsPipePath(dataDir)
	if err != nil {
		return nil, "", diag.Wrap(err, contract.ErrDataDirUnusable, "cannot resolve pipe path", nil)
	}
	sddl, err := currentUserSDDL()
	if err != nil {
		return nil, "", diag.Wrap(err, contract.ErrInternal, "cannot resolve windows user SID", nil)
	}
	ln, err := winio.ListenPipe(pipePath, &winio.PipeConfig{
		SecurityDescriptor: sddl,
		InputBufferSize:    65536,
		OutputBufferSize:   65536,
	})
	if err != nil {
		return nil, "", diag.Wrap(err, contract.ErrDataDirLocked, "cannot listen on windows named pipe", map[string]any{"path": pipePath})
	}
	return ln, pipePath, nil
}

func DialPipe(ctx context.Context, dataDir string) (net.Conn, error) {
	pipePath, err := windowsPipePath(dataDir)
	if err != nil {
		return nil, err
	}
	return winio.DialPipeContext(ctx, pipePath)
}

type fileLock struct {
	f    *os.File
	once sync.Once
}

func (l *fileLock) Close() error {
	var err error
	l.once.Do(func() {
		var ol windows.Overlapped
		_ = windows.UnlockFileEx(windows.Handle(l.f.Fd()), 0, 1, 0, &ol)
		err = l.f.Close()
	})
	return err
}

func LockDataDir(dataDir string) (io.Closer, error) {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create data directory", nil)
	}
	lockPath := filepath.Join(dataDir, ".workbench.lock")
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot open lock file", map[string]any{"path": lockPath})
	}
	var ol windows.Overlapped
	if err := windows.LockFileEx(windows.Handle(f.Fd()), windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &ol); err != nil {
		_ = f.Close()
		return nil, diag.NewFault(contract.ErrDataDirLocked, "another workbench host already holds this data directory", map[string]any{"dataDir": dataDir})
	}
	return &fileLock{f: f}, nil
}
