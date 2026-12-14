package external

import (
	"fmt"
	"io"
	"net"
	"os"
	"sync"
	"time"
)

func ListenLoopback(port int) (net.Listener, int, error) {
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, 0, err
	}
	tcpAddr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		_ = ln.Close()
		return nil, 0, fmt.Errorf("unexpected listener addr %T", ln.Addr())
	}
	return ln, tcpAddr.Port, nil
}

type stdioAddr string

func (a stdioAddr) Network() string { return "stdio" }
func (a stdioAddr) String() string  { return string(a) }

type readDeadliner interface {
	SetReadDeadline(time.Time) error
}

type writeDeadliner interface {
	SetWriteDeadline(time.Time) error
}

type stdioConn struct {
	r       io.ReadCloser
	w       io.WriteCloser
	onClose func() error

	mu            sync.Mutex
	readDeadline  time.Time
	writeDeadline time.Time
	closeOnce     sync.Once
	closeErr      error
}

func NewStdioConn(r io.ReadCloser, w io.WriteCloser, onClose func() error) net.Conn {
	return &stdioConn{
		r:       r,
		w:       w,
		onClose: onClose,
	}
}

func (c *stdioConn) Read(b []byte) (int, error) {
	c.mu.Lock()
	dl := c.readDeadline
	c.mu.Unlock()

	if !dl.IsZero() {
		if rd, ok := c.r.(readDeadliner); ok {
			_ = rd.SetReadDeadline(dl)
			return c.r.Read(b)
		}
		rem := time.Until(dl)
		if rem <= 0 {
			return 0, os.ErrDeadlineExceeded
		}
		type res struct {
			n   int
			err error
		}
		ch := make(chan res, 1)
		go func() {
			n, err := c.r.Read(b)
			ch <- res{n: n, err: err}
		}()
		timer := time.NewTimer(rem)
		defer timer.Stop()
		select {
		case out := <-ch:
			return out.n, out.err
		case <-timer.C:
			return 0, os.ErrDeadlineExceeded
		}
	}
	return c.r.Read(b)
}

func (c *stdioConn) Write(b []byte) (int, error) {
	c.mu.Lock()
	dl := c.writeDeadline
	c.mu.Unlock()

	if !dl.IsZero() {
		if wd, ok := c.w.(writeDeadliner); ok {
			_ = wd.SetWriteDeadline(dl)
			return c.w.Write(b)
		}
		rem := time.Until(dl)
		if rem <= 0 {
			return 0, os.ErrDeadlineExceeded
		}
		type res struct {
			n   int
			err error
		}
		ch := make(chan res, 1)
		go func() {
			n, err := c.w.Write(b)
			ch <- res{n: n, err: err}
		}()
		timer := time.NewTimer(rem)
		defer timer.Stop()
		select {
		case out := <-ch:
			return out.n, out.err
		case <-timer.C:
			return 0, os.ErrDeadlineExceeded
		}
	}
	return c.w.Write(b)
}

func (c *stdioConn) Close() error {
	c.closeOnce.Do(func() {
		var firstErr error
		if c.w != nil {
			if err := c.w.Close(); err != nil && firstErr == nil {
				firstErr = err
			}
		}
		if c.r != nil {
			if err := c.r.Close(); err != nil && firstErr == nil {
				firstErr = err
			}
		}
		if c.onClose != nil {
			if err := c.onClose(); err != nil && firstErr == nil {
				firstErr = err
			}
		}
		c.closeErr = firstErr
	})
	return c.closeErr
}

func (c *stdioConn) LocalAddr() net.Addr  { return stdioAddr("stdio:local") }
func (c *stdioConn) RemoteAddr() net.Addr { return stdioAddr("stdio:remote") }

func (c *stdioConn) SetDeadline(t time.Time) error {
	c.mu.Lock()
	c.readDeadline = t
	c.writeDeadline = t
	c.mu.Unlock()
	if rd, ok := c.r.(readDeadliner); ok {
		_ = rd.SetReadDeadline(t)
	}
	if wd, ok := c.w.(writeDeadliner); ok {
		_ = wd.SetWriteDeadline(t)
	}
	return nil
}

func (c *stdioConn) SetReadDeadline(t time.Time) error {
	c.mu.Lock()
	c.readDeadline = t
	c.mu.Unlock()
	if rd, ok := c.r.(readDeadliner); ok {
		_ = rd.SetReadDeadline(t)
	}
	return nil
}

func (c *stdioConn) SetWriteDeadline(t time.Time) error {
	c.mu.Lock()
	c.writeDeadline = t
	c.mu.Unlock()
	if wd, ok := c.w.(writeDeadliner); ok {
		_ = wd.SetWriteDeadline(t)
	}
	return nil
}
