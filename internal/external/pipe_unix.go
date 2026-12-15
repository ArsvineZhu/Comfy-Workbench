//go:build !windows

package external

import (
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const maxUnixSocketPathLen = 96

type unixPipeListener struct {
	net.Listener
	path string
	once sync.Once
}

func (l *unixPipeListener) Close() error {
	var err error
	l.once.Do(func() {
		err = l.Listener.Close()
		_ = os.Remove(l.path)
	})
	return err
}

func ensurePrivateDataDir(dataDir string) error {
	if err := cmp.Or(os.MkdirAll(dataDir, 0o700), os.Chmod(dataDir, 0o700)); err != nil {
		return diag.Wrap(err, contract.ErrDataDirUnusable, "cannot secure data directory", nil)
	}
	return nil
}

func resolveUnixSocketPath(dataDir string) string {
	sockPath := filepath.Join(dataDir, ".workbench.sock")
	if len(sockPath) <= maxUnixSocketPathLen {
		return sockPath
	}
	cleanAbs := filepath.Clean(dataDir)
	if abs, err := filepath.Abs(dataDir); err == nil {
		cleanAbs = filepath.Clean(abs)
	}
	sum := sha256.Sum256([]byte(cleanAbs))
	shortName := fmt.Sprintf("cw-%d-%s.sock", os.Getuid(), hex.EncodeToString(sum[:])[:16])
	sockPath = filepath.Join(os.TempDir(), shortName)
	if len(sockPath) > maxUnixSocketPathLen {
		sockPath = filepath.Join("/tmp", shortName)
	}
	return sockPath
}

func ListenPipe(dataDir string) (net.Listener, string, error) {
	if err := ensurePrivateDataDir(dataDir); err != nil {
		return nil, "", err
	}
	sockPath := resolveUnixSocketPath(dataDir)
	if parent := filepath.Dir(sockPath); parent != filepath.Clean(dataDir) {
		if err := os.MkdirAll(parent, 0o700); err != nil {
			return nil, "", diag.Wrap(err, contract.ErrDataDirUnusable, "cannot prepare socket parent directory", map[string]any{"path": parent})
		}
	}
	if _, err := os.Lstat(sockPath); err == nil {
		if testConn, dialErr := net.DialTimeout("unix", sockPath, 300*time.Millisecond); dialErr == nil {
			_ = testConn.Close()
			return nil, "", diag.NewFault(contract.ErrDataDirLocked, "workbench IPC socket is already active", map[string]any{"path": sockPath})
		}
		if rmErr := os.Remove(sockPath); rmErr != nil && !os.IsNotExist(rmErr) {
			return nil, "", diag.Wrap(rmErr, contract.ErrDataDirUnusable, "cannot remove stale socket", map[string]any{"path": sockPath})
		}
	}
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		return nil, "", diag.Wrap(err, contract.ErrDataDirUnusable, "cannot listen on workbench socket", map[string]any{"path": sockPath})
	}
	if err := os.Chmod(sockPath, 0o600); err != nil {
		_ = ln.Close()
		_ = os.Remove(sockPath)
		return nil, "", diag.Wrap(err, contract.ErrDataDirUnusable, "cannot secure socket permissions", map[string]any{"path": sockPath})
	}
	return &unixPipeListener{Listener: ln, path: sockPath}, sockPath, nil
}

func DialPipe(ctx context.Context, dataDir string) (net.Conn, error) {
	var d net.Dialer
	return d.DialContext(ctx, "unix", resolveUnixSocketPath(dataDir))
}

type fileLock struct {
	f    *os.File
	once sync.Once
}

func (l *fileLock) Close() error {
	var err error
	l.once.Do(func() {
		_ = unix.Flock(int(l.f.Fd()), unix.LOCK_UN)
		err = l.f.Close()
	})
	return err
}

func LockDataDir(dataDir string) (io.Closer, error) {
	if err := ensurePrivateDataDir(dataDir); err != nil {
		return nil, err
	}
	lockPath := filepath.Join(dataDir, ".workbench.lock")
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot open lock file", map[string]any{"path": lockPath})
	}
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot secure lock file permissions", map[string]any{"path": lockPath})
	}
	if err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return nil, diag.NewFault(contract.ErrDataDirLocked, "another workbench host already holds this data directory", map[string]any{"dataDir": dataDir})
		}
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot lock data directory", map[string]any{"path": lockPath})
	}
	return &fileLock{f: f}, nil
}
