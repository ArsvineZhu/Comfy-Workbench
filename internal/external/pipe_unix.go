//go:build !windows

package external

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/diag"
)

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

func ListenPipe(dataDir string) (net.Listener, string, error) {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, "", diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create data directory", nil)
	}
	_ = os.Chmod(dataDir, 0o700)

	sockPath := filepath.Join(dataDir, ".workbench.sock")
	if _, statErr := os.Lstat(sockPath); statErr == nil {
		testConn, dialErr := net.DialTimeout("unix", sockPath, 300*time.Millisecond)
		if dialErr == nil {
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
		return nil, "", diag.Wrap(err, contract.ErrDataDirUnusable, "cannot secure socket permissions", nil)
	}
	return &unixPipeListener{Listener: ln, path: sockPath}, sockPath, nil
}

func DialPipe(ctx context.Context, dataDir string) (net.Conn, error) {
	sockPath := filepath.Join(dataDir, ".workbench.sock")
	var d net.Dialer
	return d.DialContext(ctx, "unix", sockPath)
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
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot create data directory", nil)
	}
	_ = os.Chmod(dataDir, 0o700)
	lockPath := filepath.Join(dataDir, ".workbench.lock")
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, diag.Wrap(err, contract.ErrDataDirUnusable, "cannot open lock file", map[string]any{"path": lockPath})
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
